"""The filters and sorts of a step's task list, and the tries and runtime of each of its tasks.

The tries of a task are the tries of its step's own job (the exploration, the scene or trajectory
generation, the simulation; a monitor's tries are not counted): try 0 and every new try the engine
started. A task was retried once it has a try after try 0. Its start is the first start of any of
those jobs, its end the last end, and its runtime the seconds between them once the task has ended
(None before, or while no job of it started). The time the worker nodes spent on it, attempt by
attempt, comes from the job events (job_executions).

The filters narrow a step's tasks by their verdict (monitor result: none for a task without one),
the rules it failed (every named rule or any of them, on any relation; a verdict's failed rule reads
"<relation>: <rule>" and the rule is named without its relation, as the findings name it), their run
(simulation), whether the verdict is sensitive and whether the task was retried. The
sorts order them by path (within the FEC), runtime, tries, first failure or monitor result, each
way; tasks without the value come last either way, and ties keep the path order.
"""

from dataclasses import dataclass
from typing import Collection, List, Literal, Optional, Union

from sqlalchemy import Select, and_, case, exists, extract, func, or_, select

from scenegems_tool.persistence.schema import CampaignTaskRow, JobRow, PipelineJobRow, PipelineStage, TaskState, TaskStep, VerdictRow, VerdictState

# The stage of a step's own job, whose tries are the task's
MAIN_STAGE_OF_STEP = {
    TaskStep.DESIGN_SPACE_EXPLORATION: PipelineStage.EXPLORE_DESIGN_SPACE,
    TaskStep.SCENE_GENERATION: PipelineStage.GENERATE_SCENE,
    TaskStep.TRAJECTORY_GENERATION: PipelineStage.GENERATE_TRAJECTORIES,
    TaskStep.SIMULATION: PipelineStage.SIMULATE,
}
NO_VERDICT = "none"  # the monitor result filter value of a task without a verdict
FAILED_RULE_SEPARATOR = ": "  # a verdict's failed rule reads "<relation>: <rule>"
FINAL_STATES = (TaskState.COMPLETE, TaskState.DROPPED, TaskState.FAILED, TaskState.CANCELLED)

TaskSort = Literal["path", "runtime", "tries", "first_failure", "monitor_result"]
TASK_SORTS = ("path", "runtime", "tries", "first_failure", "monitor_result")
VerdictFilter = Union[VerdictState, Literal["none"]]
RuleMatch = Literal["all", "any"]  # a task failed every named rule, or at least one of them


@dataclass(frozen=True)
class TaskOutputFilter:
    """What a step's task list is narrowed to beyond its FEC, states and parent; None leaves a filter out."""

    verdicts: Optional[Collection[VerdictFilter]] = None  # monitor results; "none" for tasks without a verdict
    run_index: Optional[int] = None
    sensitive: Optional[bool] = None
    retried: Optional[bool] = None
    failed_rules: Optional[Collection[str]] = None  # rule names without their relation; none or empty leaves the filter out
    rule_match: RuleMatch = "all"

    @property
    def is_empty(self) -> bool:
        return self.verdicts is None and self.run_index is None and self.sensitive is None and self.retried is None and not self.failed_rules


NO_FILTER = TaskOutputFilter()


def tries_subquery(step: TaskStep):
    """Per task of the step: its tries (distinct try indexes of its own job), last try, first start and last end."""
    return (
        select(
            PipelineJobRow.task_id.label("task_id"),
            func.count(func.distinct(PipelineJobRow.try_index)).label("tries"),
            func.max(PipelineJobRow.try_index).label("last_try"),
            func.min(JobRow.started_at).label("started_at"),
            func.max(JobRow.finished_at).label("finished_at"),
        )
        .select_from(PipelineJobRow)
        .outerjoin(JobRow, JobRow.id == PipelineJobRow.job_id)
        .where(PipelineJobRow.stage == MAIN_STAGE_OF_STEP[step])
        .group_by(PipelineJobRow.task_id)
        .subquery("task_tries")
    )


def runtime_column(tries):
    """The task's runtime in seconds once it has ended: its last job end minus its first job start."""
    return case((CampaignTaskRow.state.in_(FINAL_STATES), extract("epoch", tries.c.finished_at - tries.c.started_at)), else_=None)


def try_columns(tries) -> list:
    return [
        func.coalesce(tries.c.tries, 0).label("tries"),
        func.coalesce(tries.c.last_try, 0).label("last_try"),
        tries.c.started_at.label("started_at"),
        tries.c.finished_at.label("finished_at"),
        runtime_column(tries).label("runtime_s"),
    ]


def failed_rule_condition(rules: Collection[str]):
    """The verdict failed one of the rules on some relation: an entry of its failed rules whose part after the first separator (all of it without one) is named."""
    entries = func.jsonb_array_elements_text(VerdictRow.failed_rules).table_valued("value").alias("failed_rule")
    at = func.strpos(entries.c.value, FAILED_RULE_SEPARATOR)
    rule = case((at > 0, func.substr(entries.c.value, at + len(FAILED_RULE_SEPARATOR))), else_=entries.c.value)
    return exists(select(1).select_from(entries).where(rule.in_(sorted(set(rules)))))


def apply_filter(query: Select, tries, narrowed: TaskOutputFilter) -> Select:
    """The query (joined with the task's verdict and its tries) narrowed by monitor result, failed rules, run, sensitivity and retries."""
    if narrowed.verdicts is not None:
        states = [value for value in narrowed.verdicts if value != NO_VERDICT]
        conditions = [VerdictRow.state.in_(states)] if states else []
        if NO_VERDICT in narrowed.verdicts:
            conditions.append(VerdictRow.id.is_(None))
        query = query.where(or_(*conditions)) if conditions else query.where(False)
    if narrowed.failed_rules:
        if narrowed.rule_match == "any":
            query = query.where(failed_rule_condition(narrowed.failed_rules))
        else:
            query = query.where(and_(*(failed_rule_condition([rule]) for rule in sorted(set(narrowed.failed_rules)))))
    if narrowed.run_index is not None:
        query = query.where(CampaignTaskRow.run_index == narrowed.run_index)
    if narrowed.sensitive is not None:
        query = query.where(and_(VerdictRow.id.is_not(None), VerdictRow.sensitive.is_(narrowed.sensitive)))
    if narrowed.retried is not None:
        retried = func.coalesce(tries.c.last_try, 0) > 0
        query = query.where(retried if narrowed.retried else ~retried)
    return query


# Monitor results in sort order: failed first ascending, so the failures of a step come up first
_VERDICT_RANK = case({VerdictState.FAILED: 0, VerdictState.PASSED: 1, VerdictState.UNMONITORED: 2}, value=VerdictRow.state, else_=None)


def sort_columns(sort: TaskSort, descending: bool, tries) -> List:
    """The ORDER BY of a step's task list: the sort's value (nulls last either way), then FEC and path."""
    path_order = [CampaignTaskRow.class_id, CampaignTaskRow.path_key]
    if sort == "path":
        return [column.desc() for column in path_order] if descending else path_order
    value = {
        "runtime": runtime_column(tries),
        "tries": func.coalesce(tries.c.tries, 0),
        "first_failure": VerdictRow.first_failure_time_s,
        "monitor_result": _VERDICT_RANK,
    }[sort]
    ordered = value.desc() if descending else value.asc()
    return [ordered.nulls_last(), *path_order]

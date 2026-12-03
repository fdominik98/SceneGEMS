"""The filters and sorts of a step's task list, and the tries and runtime of each of its tasks.

The tries of a task are the tries of its step's own job (the edge case generation, the scene or trajectory
generation, the simulation; a monitor's tries are not counted): try 0 and every new try the engine
started. A task was retried once it has a try after try 0. Its start is the first start of any of
those jobs, its end the last end, and its runtime the seconds between them once the task has ended
(None before, or while no job of it started). The time the worker nodes spent on it, attempt by
attempt, comes from the job events (job_executions).

The filters narrow a step's tasks by their verdict (monitor result: none for a task without one),
the rules it failed (every named rule or any of them, on any relation; a verdict's failed rule reads
"<relation>: <rule>" and the rule is named without its relation, as the findings name it), the
outcome of rules by vessel and scope (the rule filter, below), their run (simulation), whether the
verdict is sensitive and whether the task was retried. The sorts order them by path (within the
FEC), runtime, tries, first failure or monitor result, each way; tasks without the value come last
either way, and ties keep the path order.

The rule filter is a list of conditions a task meets all of, or any of. A condition names the
vessel ("own_ship", "target_ship", "any" or a vessel's name), the outcome ("failed": a rule it
names failed, "not_failed": none of them failed, "passed": the monitor judged one of them and none
failed), the scope of the rule ("pair": a rule of an encounter of two vessels, "maneuver": a rule of a
vessel's own manoeuvre, stored under its self relation such as "os - os", or "any") and the rules
(names without the vessel in brackets, "Rule 16: Give-Way Vessel Takes Early and Substantial
Action"; none for every rule). A rule's text ends in the vessel it constrains, "(ts1)", or in its
relation, "(os - ts1)", for a rule of the encounter as a whole, which then counts for both
vessels. The own ship is "os" ("OS_0" in verdicts before 2026-11-09), a target ship "ts<n>"
("TS_<n>"). Only tasks whose verdict passed or failed meet a rule condition.
"""

import json
from dataclasses import dataclass
from typing import Any, Collection, List, Literal, Optional, Tuple, Union, get_args

from sqlalchemy import Select, and_, case, cast, exists, extract, func, literal, not_, or_, select, true
from sqlalchemy.dialects.postgresql import JSONB

from scenegems_tool.persistence.schema import CampaignTaskRow, JobRow, PipelineJobRow, PipelineStage, TaskState, TaskStep, VerdictRow, VerdictState

# The stage of a step's own job, whose tries are the task's
MAIN_STAGE_OF_STEP = {
    TaskStep.EDGE_CASE_GENERATION: PipelineStage.GENERATE_EDGE_CASES,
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

# The rule filter
RuleOutcome = Literal["failed", "not_failed", "passed"]
RuleScope = Literal["any", "pair", "maneuver"]
RULE_OUTCOMES: Tuple[str, ...] = get_args(RuleOutcome)
RULE_SCOPES: Tuple[str, ...] = get_args(RuleScope)
OWN_SHIP = "own_ship"
TARGET_SHIP = "target_ship"
ANY_VESSEL = "any"
RELATION_SEPARATOR = " - "  # a relation reads "<vessel> - <vessel>", a vessel's own "os - os"
OWN_SHIP_NAME = r"^(os|OS_[0-9]+)$"
TARGET_SHIP_NAME = r"^(ts[0-9]+|TS_[0-9]+)$"
RULE_SUBJECT = r" \(([^()]*)\)$"  # the end of a rule's text: the vessel it constrains, or its relation
MAX_RULE_CONDITIONS = 20
MAX_CONDITION_RULES = 100


@dataclass(frozen=True)
class RuleCondition:
    """One condition of the rule filter: the vessel, the outcome, the scope of the rule and the rules (none for every rule)."""

    vessel: str = ANY_VESSEL  # OWN_SHIP, TARGET_SHIP, ANY_VESSEL or a vessel's name
    outcome: RuleOutcome = "failed"
    scope: RuleScope = "any"
    rules: Tuple[str, ...] = ()


@dataclass(frozen=True)
class RuleFilter:
    """Conditions a task meets every one of ("all") or one of ("any")."""

    conditions: Tuple[RuleCondition, ...]
    match: RuleMatch = "all"


@dataclass(frozen=True)
class TaskOutputFilter:
    """What a step's task list is narrowed to beyond its FEC, states and parent; None leaves a filter out."""

    verdicts: Optional[Collection[VerdictFilter]] = None  # monitor results; "none" for tasks without a verdict
    run_index: Optional[int] = None
    sensitive: Optional[bool] = None
    retried: Optional[bool] = None
    failed_rules: Optional[Collection[str]] = None  # rule names without their relation; none or empty leaves the filter out
    rule_match: RuleMatch = "all"
    rule_filter: Optional[RuleFilter] = None

    @property
    def is_empty(self) -> bool:
        return self.verdicts is None and self.run_index is None and self.sensitive is None and self.retried is None and not self.failed_rules and self.rule_filter is None


def relation_scope(relation: str) -> Optional[str]:
    """ "maneuver" for a vessel's self relation ("os - os"), "pair" for two vessels ("os - ts1"), None for anything else."""
    first, separator, second = relation.partition(RELATION_SEPARATOR)
    if not separator or not first or not second or RELATION_SEPARATOR in second:
        return None
    return "maneuver" if first == second else "pair"


def _text(value: Any, what: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{what} is a non-empty text")
    return value


def _condition(value: Any, position: int) -> RuleCondition:
    where = f"condition {position + 1}"
    if not isinstance(value, dict):
        raise ValueError(f"{where} is an object")
    unknown = sorted(set(value) - {"vessel", "outcome", "scope", "rules"})
    if unknown:
        raise ValueError(f"{where} has unknown keys {unknown}")
    outcome = value.get("outcome", "failed")
    if outcome not in RULE_OUTCOMES:
        raise ValueError(f"{where}: outcome is one of {list(RULE_OUTCOMES)}")
    scope = value.get("scope", "any")
    if scope not in RULE_SCOPES:
        raise ValueError(f"{where}: scope is one of {list(RULE_SCOPES)}")
    rules = value.get("rules", [])
    if not isinstance(rules, list) or len(rules) > MAX_CONDITION_RULES:
        raise ValueError(f"{where}: rules is a list of at most {MAX_CONDITION_RULES} rule names")
    names = tuple(dict.fromkeys(_text(rule, f"{where}: a rule") for rule in rules))
    return RuleCondition(vessel=_text(value.get("vessel", ANY_VESSEL), f"{where}: vessel"), outcome=outcome, scope=scope, rules=names)


def parse_rule_filter(text: str) -> RuleFilter:
    """The rule filter of its JSON text, {"match": "all" | "any", "conditions": [{vessel, outcome, scope, rules}]}; ValueError names what is wrong."""
    try:
        value = json.loads(text)
    except json.JSONDecodeError as error:
        raise ValueError(f"not JSON: {error.msg}") from error
    if not isinstance(value, dict):
        raise ValueError("an object with match and conditions")
    unknown = sorted(set(value) - {"match", "conditions"})
    if unknown:
        raise ValueError(f"unknown keys {unknown}")
    match = value.get("match", "all")
    if match not in get_args(RuleMatch):
        raise ValueError("match is all or any")
    conditions = value.get("conditions")
    if not isinstance(conditions, list) or not 1 <= len(conditions) <= MAX_RULE_CONDITIONS:
        raise ValueError(f"conditions is a list of 1 to {MAX_RULE_CONDITIONS} conditions")
    return RuleFilter(conditions=tuple(_condition(condition, position) for position, condition in enumerate(conditions)), match=match)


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


def _is_vessel(name, vessel: str):
    if vessel == OWN_SHIP:
        return name.regexp_match(OWN_SHIP_NAME)
    if vessel == TARGET_SHIP:
        return name.regexp_match(TARGET_SHIP_NAME)
    return name == vessel


def _entry_clauses(relation, rule, condition: RuleCondition) -> list:
    """What an entry of a verdict (its relation, NULL when it names none, and its rule's text) has to be to count for the condition."""
    first = func.split_part(relation, RELATION_SEPARATOR, 1)
    second = func.split_part(relation, RELATION_SEPARATOR, 2)
    clauses = []
    if condition.scope == "maneuver":
        clauses.append(and_(second != "", first == second))
    elif condition.scope == "pair":
        clauses.append(and_(second != "", first != second))
    if condition.rules:
        clauses.append(func.regexp_replace(rule, RULE_SUBJECT, "").in_(sorted(condition.rules)))
    if condition.vessel != ANY_VESSEL:
        subject = func.substring(rule, RULE_SUBJECT)  # NULL when the text does not end in brackets
        one_vessel = and_(subject.is_not(None), func.strpos(subject, RELATION_SEPARATOR) == 0)
        clauses.append(or_(and_(one_vessel, _is_vessel(subject, condition.vessel)), and_(not_(one_vessel), or_(_is_vessel(first, condition.vessel), _is_vessel(second, condition.vessel)))))
    return clauses


def _failed_entry(condition: RuleCondition):
    """The verdict has a failed rule that counts for the condition."""
    entries = func.jsonb_array_elements_text(VerdictRow.failed_rules).table_valued("value").alias("failed_rule")
    at = func.strpos(entries.c.value, FAILED_RULE_SEPARATOR)
    relation = case((at > 0, func.substr(entries.c.value, 1, at - 1)), else_=None)
    rule = case((at > 0, func.substr(entries.c.value, at + len(FAILED_RULE_SEPARATOR))), else_=entries.c.value)
    return exists(select(1).select_from(entries).where(*_entry_clauses(relation, rule, condition)))


def _object_or_empty(value):
    """The JSONB value when it is an object, else {}: jsonb_each refuses anything else."""
    return case((func.jsonb_typeof(value) == "object", value), else_=cast(literal("{}"), JSONB))


def _judged_entry(condition: RuleCondition):
    """The verdict's rule outcomes hold a rule that counts for the condition: the monitor judged it."""
    relations = func.jsonb_each(_object_or_empty(VerdictRow.rule_outcomes)).table_valued("key", "value").alias("outcome_relation")
    rules = func.jsonb_each(_object_or_empty(relations.c.value)).table_valued("key", "value").lateral("outcome_rule")
    return exists(select(1).select_from(relations).join(rules, true()).where(*_entry_clauses(relations.c.key, rules.c.key, condition)))


def rule_filter_condition(rule_filter: RuleFilter):
    """The verdict passed or failed and meets every condition of the filter, or one of them."""
    met = []
    for condition in rule_filter.conditions:
        if condition.outcome == "failed":
            met.append(_failed_entry(condition))
        elif condition.outcome == "not_failed":
            met.append(not_(_failed_entry(condition)))
        else:
            met.append(and_(_judged_entry(condition), not_(_failed_entry(condition))))
    combined = or_(*met) if rule_filter.match == "any" else and_(*met)
    return and_(VerdictRow.state.in_([VerdictState.PASSED, VerdictState.FAILED]), combined)


def apply_filter(query: Select, tries, narrowed: TaskOutputFilter) -> Select:
    """The query (joined with the task's verdict and its tries) narrowed by monitor result, failed rules, the rule filter, run, sensitivity and retries."""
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
    if narrowed.rule_filter is not None:
        query = query.where(rule_filter_condition(narrowed.rule_filter))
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

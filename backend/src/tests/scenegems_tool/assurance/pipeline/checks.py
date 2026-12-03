"""Checks every campaign test ends with: the books agree with the tasks, the trees are what the config plans, tries are within their budgets, nothing is left running.

counts      each class's stored counts are the counts of its tasks (of every step)
trees       a root starts in plan order (its class's roots, a prefix of them), a child only under a
            parent whose output was usable (its step's job succeeded and it did not drop), with as
            many children as the next step's replicas (per run config); no step of a FEC has more
            tasks than it plans, and a complete FEC has every planned task complete
seeds       siblings of the same step (and scope or run) have different seeds; a root has its case
            seed, replica 0 its parent's seed, replica j its parent's counted up by replica_seed
verdicts    exactly the complete tasks whose step is judged have a verdict, one each
tries       each job's tries are numbered 0, 1, ... under keys of their own, within its step's failure
            budget; every try but the last failed, and a job has the config's attempts
finished    no job unfinished, no intent left, no task active, no FEC open
"""

from collections import Counter
from typing import Dict, List

from scenegems_tool.assurance.campaign.campaign_config import CampaignStep, campaign_config_from_dict, replica_seed
from scenegems_tool.assurance.pipeline.pipeline_queries import UNFINISHED_JOB_STATES
from scenegems_tool.assurance.pipeline.stage_graph import FIRST_STAGE_OF_STEP, STEP_OF_STAGE, StageGraph, Step, campaign_step
from scenegems_tool.persistence.schema import CampaignClassState, TaskState, TryOutcome
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID, AssuranceStores, TaskRecord

MAIN_STAGE_NAMES = {step: stage.value for step, stage in FIRST_STAGE_OF_STEP.items() if step != CampaignStep.SIMULATION}


def assert_consistent(stores: AssuranceStores, campaign_id: str, finished: bool = True) -> Dict[str, int]:
    """The campaign's books agree; returns the task count per state."""
    config = campaign_config_from_dict(stores.campaigns.config_version(campaign_id).config)
    graph = StageGraph(config)
    counted = stores.tasks.class_counts_from_tasks(campaign_id)
    classes = stores.tasks.list_classes(campaign_id)
    for record in classes:
        counts = counted[record.class_id]
        assert (record.complete_count, record.dropped_count, record.in_flight_count) == (counts.complete, counts.dropped, counts.in_flight), record.class_id
    tasks = stores.tasks.list_tasks(campaign_id)
    by_id = {task.task_id: task for task in tasks}
    for record in classes:
        _assert_tree(graph, record, [task for task in tasks if task.class_id == record.class_id], by_id)
    _assert_seeds(config, tasks, by_id)
    _assert_verdicts(stores, graph, campaign_id, tasks)
    _assert_tries(stores, config, tasks)
    if finished:
        assert stores.pipeline.job_ids_of_campaign(campaign_id, UNFINISHED_JOB_STATES) == []
        assert stores.pipeline.intents_without_job(campaign_id) == []
        assert all(task.state.is_final for task in tasks)
        campaign = stores.campaigns.get_campaign(campaign_id)
        if campaign.actual_state.value == "completed":
            assert all(record.state != CampaignClassState.OPEN for record in classes)
    return dict(Counter(task.state.value for task in tasks))


def _assert_tree(graph: StageGraph, record, tasks: List[TaskRecord], by_id) -> None:
    roots = sorted((task for task in tasks if task.is_root), key=lambda task: task.task_id)
    planned_roots = graph.roots(record.class_id, record.replicas)
    expected = [(spec.step.value, spec.replica_index, spec.scope_index, spec.run_index) for spec in planned_roots[: len(roots)]]
    assert sorted((task.step.value, task.replica_index, task.scope_index, task.run_index) for task in roots) == sorted(expected), f"{record.class_id}: the roots are not a prefix of its plan"
    planned = graph.planned(record.class_id, record.replicas)
    per_step = Counter(campaign_step(task.step) for task in tasks)
    for step, count in per_step.items():
        assert count <= planned.get(step, 0), f"{record.class_id} has {count} {step.value} tasks, more than the {planned.get(step, 0)} it plans"
    children: Dict[int, List[TaskRecord]] = {}
    for task in tasks:
        if task.parent_id is not None:
            children.setdefault(task.parent_id, []).append(task)
    for parent_id, spawned in children.items():
        parent = by_id[parent_id]
        name = MAIN_STAGE_NAMES[campaign_step(parent.step)]
        assert (parent.progress.get("steps") or {}).get(name) == "succeeded" and parent.state != TaskState.DROPPED, f"task {parent.task_id} has children, but its {name} gave nothing usable"
        expected_children = graph.children(campaign_step(parent.step))
        assert sorted((task.replica_index, task.run_index) for task in spawned) == sorted((spec.replica_index, spec.run_index) for spec in expected_children), f"the children of task {parent_id}"
        assert all(task.path.startswith(parent.path + "/") for task in spawned)
    if record.state == CampaignClassState.COMPLETE and planned:
        assert all(task.state == TaskState.COMPLETE for task in tasks) and per_step == Counter(planned), f"{record.class_id} is complete with tasks missing or lost"
    if record.state == CampaignClassState.PARTIAL:
        assert all(task.state.is_final for task in tasks), f"{record.class_id} is partial while a task is active"


def _assert_seeds(config, tasks: List[TaskRecord], by_id) -> None:
    siblings: Dict[tuple, List[TaskRecord]] = {}
    for task in tasks:
        siblings.setdefault((task.class_id, task.parent_id, task.step, task.scope_index, task.run_index), []).append(task)
        if task.is_root:
            assert task.seed == config.case_seed(task.class_id, task.replica_index), f"root task {task.task_id} has no case seed"
        else:
            assert task.seed == replica_seed(by_id[task.parent_id].seed, campaign_step(task.step), task.replica_index), f"task {task.task_id} has no replica seed"
    for key, group in siblings.items():
        seeds = [task.seed for task in group]
        assert len(set(seeds)) == len(seeds), f"siblings {key} share a seed: {seeds}"


def _assert_verdicts(stores: AssuranceStores, graph: StageGraph, campaign_id: str, tasks: List[TaskRecord]) -> None:
    judged = Counter(verdict.task_id for verdict in stores.results.list_verdicts(campaign_id, limit=None))
    expected = {task.task_id for task in tasks if task.state == TaskState.COMPLETE and task.class_id != EDGE_CASE_GENERATION_CLASS_ID and graph.needs_verdict(campaign_step(task.step))}
    assert set(judged) == expected, "verdicts belong to the complete tasks of judged steps, and every one of them has one"
    assert all(count == 1 for count in judged.values())


def _assert_tries(stores: AssuranceStores, config, tasks: List[TaskRecord]) -> None:
    """Each job's tries are numbered 0, 1, ... under keys of their own, within its step's failure budget; every try but the last failed, and a job has the config's attempts."""
    for task in tasks:
        jobs: Dict[str, list] = {}
        for pipeline_job in stores.pipeline.pipeline_jobs_of_task(task.task_id):
            jobs.setdefault(Step.of(pipeline_job.stage, pipeline_job.run_index, pipeline_job.repeat_index).name, []).append(pipeline_job)
        for name, tries in jobs.items():
            tries.sort(key=lambda pipeline_job: pipeline_job.try_index)
            assert [pipeline_job.try_index for pipeline_job in tries] == list(range(len(tries))), (task.task_id, name)
            assert len(tries) <= config.failure_budget_of(STEP_OF_STAGE[tries[0].stage]) + 1, f"task {task.task_id} ran {len(tries)} tries of {name}, beyond its step's budget"
            base = tries[0].idempotency_key
            assert ":try:" not in base and all(pipeline_job.idempotency_key == f"{base}:try:{pipeline_job.try_index}" for pipeline_job in tries[1:]), (task.task_id, name)
            for earlier in tries[:-1]:
                assert (
                    earlier.outcome in (TryOutcome.FAILED, TryOutcome.NO_USABLE_RESULT) and earlier.outcome_reason
                ), f"try {earlier.try_index} of {name} was followed by another but did not fail: {earlier.outcome}"
            for pipeline_job in tries:
                if pipeline_job.job_id is not None:
                    assert stores_job_attempts(stores, pipeline_job.job_id) == config.max_attempts, (task.task_id, name)


def stores_job_attempts(stores: AssuranceStores, job_id: str) -> int:
    """The max_attempts of a job, read beside the stores (the pipeline tables do not hold it)."""
    from sqlalchemy import select

    from scenegems_tool.persistence.schema import JobRow

    with stores.session_factory() as session:
        return session.execute(select(JobRow.max_attempts).where(JobRow.id == job_id)).scalar_one()

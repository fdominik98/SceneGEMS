"""Partial campaigns on Postgres with a fake fleet: each first step and its input, the scene and trajectory monitors, a last trajectory step, item classes, wake, and the entries of recorded live sessions that earlier releases left."""

import asyncio
import json
from collections import Counter

import pytest

from scenegems_tool.assurance.campaign import ClassCatalog, campaign_config_from_dict, validate_campaign_config
from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.persistence.schema import (
    ArtifactHolderKind,
    CampaignActualState,
    CampaignClassState,
    CampaignDesiredState,
    CampaignEventKind,
    CampaignKind,
    CampaignOrigin,
    PipelineStage,
    RunSource,
    StepKind,
    TaskState,
    TaskStep,
    VerdictState,
)
from tests.scenegems_tool.assurance.pipeline.checks import assert_consistent
from tests.scenegems_tool.assurance.pipeline.conftest import CLASS_A, config_dict, format2_dict, input_ref
from tests.scenegems_tool.assurance.pipeline.fake_executor import ALL_SLOTS, TaskScript
from tests.scenegems_tool.cluster.payloads import trajectories_data

pytestmark = pytest.mark.postgres

SCENE, MONITOR_SCENE, TRAJECTORIES, MONITOR_TRAJECTORIES, SIMULATE, MONITOR = (
    PipelineStage.GENERATE_SCENE,
    PipelineStage.MONITOR_SCENE,
    PipelineStage.GENERATE_TRAJECTORIES,
    PipelineStage.MONITOR_TRAJECTORIES,
    PipelineStage.SIMULATE,
    PipelineStage.MONITOR,
)
STRAIGHT = {"generator": "straight", "timespan_s": 10}
MONITORED_STRAIGHT = {**STRAIGHT, "monitor": "post_hoc"}
POST_HOC = {"monitor": "post_hoc"}


def _store(harness, document, kind: str, pointer=None, media_type: str = "application/json") -> dict:
    """Puts a document in the fake fleet's artifact store, as an upload or an earlier campaign's output would be, and returns its input reference."""
    data = document.encode("utf-8") if isinstance(document, str) else json.dumps(document, sort_keys=True).encode("utf-8")
    ref = input_ref(data, kind, pointer, media_type)
    harness.executor.artifacts.documents[ref["sha256"]] = data
    return ref


def _create(harness, config, kind: CampaignKind = CampaignKind.CAMPAIGN, origin=None, desired: CampaignDesiredState = CampaignDesiredState.RUNNING):
    documents = harness.executor.artifacts.documents
    validated = validate_campaign_config(campaign_config_from_dict(config), artifact_exists=lambda sha: sha in documents, read_artifact=lambda sha: documents[sha])
    return harness.stores.campaigns.create_campaign(validated.config.name, validated.config_json, validated.config_hash, validated.classes, desired_state=desired, kind=kind, origin=origin)


def _tasks(harness, campaign, **filters):
    return harness.stores.tasks.list_tasks(campaign.campaign_id, **filters)


def _roots(harness, campaign, **filters):
    return harness.stores.tasks.list_tasks(campaign.campaign_id, parent_id=None, **filters)


def _children(harness, task):
    return [child for child in harness.stores.tasks.list_tasks(task.campaign_id, task.class_id) if child.parent_id == task.task_id]


def _jobs_of(harness, *tasks):
    return [(pipeline_job, harness.job_store.get(pipeline_job.job_id)) for task in tasks for pipeline_job in harness.stores.pipeline.pipeline_jobs_of_task(task.task_id)]


def _stages(harness, *tasks):
    return Counter(pipeline_job.stage for pipeline_job, _ in _jobs_of(harness, *tasks))


def _references(harness, kind, holder_id):
    return sorted(reference.role for reference in harness.stores.artifacts.references_of(kind, str(holder_id)))


def _verdicts(harness, campaign, step=None):
    return harness.stores.results.list_verdicts(campaign.campaign_id, step=step)


def _scene_item(harness, name: str, source: dict) -> dict:
    scene = trajectories_data()["scene_list"][0]
    return {"name": name, "ref": _store(harness, {"best_scene": scene, "random_seed": len(name)}, "scene"), "source": source}


# Scene generation first


def test_a_scene_campaign_over_catalog_classes_and_a_scenario_with_its_monitor(make_harness):
    harness = make_harness(references=True)
    text = ClassCatalog.default().get(CLASS_A).read_content()
    scenario = _store(harness, text, "functional_scenario", media_type="text/plain; charset=utf-8")
    config = format2_dict(
        ["scene_generation"],
        quota=1,
        failure_budget=0,
        scene_generation=POST_HOC,
        input={"functional_scenarios": [{"name": "mine", "ref": scenario, "quota": 1}]},
        policy={"seed": 7, "keep_frames": True},
        resources={"priority": 10},
    )
    campaign = _create(harness, config)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 2}
    tasks = {task.class_id: task for task in _tasks(harness, campaign)}
    assert set(tasks) == {CLASS_A, "scenario/mine"}
    assert (tasks["scenario/mine"].input_artifact, tasks["scenario/mine"].input_source, tasks[CLASS_A].input_artifact) == (scenario["sha256"], None, None)
    for task in tasks.values():
        assert (task.step, task.path, task.parent_id) == (TaskStep.SCENE_GENERATION, "0", None)
        assert _stages(harness, task) == {SCENE: 1, MONITOR_SCENE: 1}
        assert task.output_artifact and task.stage == PipelineStage.VERDICT
        assert _references(harness, ArtifactHolderKind.TASK, task.task_id) == ["scene", "scene_frames"]
        jobs = {pipeline_job.stage: job for pipeline_job, job in _jobs_of(harness, task)}
        assert (jobs[SCENE].priority, jobs[MONITOR_SCENE].priority) == (10, 11)
        assert jobs[MONITOR_SCENE].payload["scene"]["sha256"] == task.output_artifact and jobs[MONITOR_SCENE].payload["include_frames"] is True
        assert jobs[MONITOR_SCENE].payload["scenario_id"] == f"{task.class_id}#{task.path}"
    scenario_job = next(job for pipeline_job, job in _jobs_of(harness, tasks["scenario/mine"]) if pipeline_job.stage == SCENE)
    assert scenario_job.payload["functional_scenario_content"]["sha256"] == scenario["sha256"]  # the worker node resolves it
    assert harness.executor.payloads[scenario_job.job_id]["functional_scenario_content"] == text
    verdicts = _verdicts(harness, campaign)
    assert {(verdict.step, verdict.run_index, verdict.run_record_id, verdict.state) for verdict in verdicts} == {(StepKind.SCENE, 0, None, VerdictState.PASSED)}
    assert len(verdicts) == 2 and harness.stores.results.list_run_records(campaign.campaign_id) == []


def test_an_invalid_scene_drops_without_its_monitor(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(scene_valid=False)})
    campaign = _create(harness, format2_dict(["scene_generation"], quota=2, failure_budget=1, scene_generation=POST_HOC))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 1, "dropped": 1}
    dropped, complete = sorted(_tasks(harness, campaign), key=lambda task: task.path_key)
    assert dropped.state == TaskState.DROPPED and _stages(harness, dropped) == {SCENE: 1}
    assert complete.state == TaskState.COMPLETE and _stages(harness, complete) == {SCENE: 1, MONITOR_SCENE: 1}


def test_an_unmonitored_scene_campaign_completes_without_verdicts(harness):
    campaign = _create(harness, format2_dict(["scene_generation"], quota=2, failure_budget=0))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 2}
    assert all(_stages(harness, task) == {SCENE: 1} for task in _tasks(harness, campaign))
    assert _verdicts(harness, campaign) == []


def test_scene_and_trajectory_steps_with_both_monitors(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(monitor_passed={MONITOR_SCENE: False})})
    config = format2_dict(["scene_generation", "trajectory_generation"], quota=2, failure_budget=0, scene_generation=POST_HOC, trajectories=MONITORED_STRAIGHT, resources={"priority": 10})
    campaign = _create(harness, config)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 4}, "two scene tasks, each with its trajectory task"
    for root in _roots(harness, campaign):
        (child,) = _children(harness, root)
        assert (child.step, child.path, child.seed) == (TaskStep.TRAJECTORY_GENERATION, f"{root.path}/0", root.seed), "replica 0 keeps its parent's seed"
        assert _stages(harness, root) == {SCENE: 1, MONITOR_SCENE: 1} and _stages(harness, child) == {TRAJECTORIES: 1, MONITOR_TRAJECTORIES: 1}
        assert child.output_complete is True
        jobs = {pipeline_job.stage: job for pipeline_job, job in _jobs_of(harness, root, child)}
        assert [jobs[stage].priority for stage in (SCENE, MONITOR_SCENE, TRAJECTORIES, MONITOR_TRAJECTORIES)] == [10, 11, 12, 13]
        assert harness.executor.payloads[jobs[MONITOR_TRAJECTORIES].job_id]["trajectories"] == json.loads(json.dumps(trajectories_data()))  # the planned trajectories, as stored
    states = {(verdict.path, verdict.step): verdict.state for verdict in _verdicts(harness, campaign)}
    assert states == {
        ("0", StepKind.SCENE): VerdictState.FAILED,
        ("0/0", StepKind.TRAJECTORIES): VerdictState.PASSED,
        ("1", StepKind.SCENE): VerdictState.PASSED,
        ("1/0", StepKind.TRAJECTORIES): VerdictState.PASSED,
    }, "a failed scene monitor keeps its children going"
    assert [verdict.state for verdict in _verdicts(harness, campaign, StepKind.SCENE)] == [VerdictState.FAILED, VerdictState.PASSED]
    assert harness.stores.results.list_run_records(campaign.campaign_id) == []


def test_a_last_trajectory_step_keeps_a_partial_path_and_drops_no_path(make_harness):
    scripts = {(CLASS_A, 0): TaskScript(trajectories="partial"), (CLASS_A, 1): TaskScript(trajectories="none")}
    harness = make_harness(references=True, scripts=scripts)
    config = format2_dict(["scene_generation", "trajectory_generation"], quota=3, failure_budget=1, trajectories=STRAIGHT, policy={"seed": 7, "retention": "verdicts_only"})
    campaign = _create(harness, config)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 5, "dropped": 1}, "three scene tasks and their trajectory tasks"
    by_path = {task.path: task for task in _tasks(harness, campaign, steps=[TaskStep.TRAJECTORY_GENERATION])}
    partial, none, complete = by_path["0/0"], by_path["1/0"], by_path["2/0"]
    assert (partial.state, partial.output_complete, partial.reason) == (TaskState.COMPLETE, False, None)
    assert (none.state, none.output_complete) == (TaskState.DROPPED, False) and "no trajectories" in none.reason
    assert (complete.state, complete.output_complete) == (TaskState.COMPLETE, True)
    # the trajectories are the campaign's output: verdicts_only keeps them, and the scene stays with its task
    assert _references(harness, ArtifactHolderKind.TASK, partial.task_id) == ["trajectory_data"]
    assert _references(harness, ArtifactHolderKind.TASK, partial.parent_id) == ["scene"]


def test_the_full_chain_still_drops_a_partial_path(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(trajectories="partial")})
    config = format2_dict(["scene_generation", "trajectory_generation", "simulation"], quota=1, failure_budget=1, trajectories=STRAIGHT)
    campaign = _create(harness, config)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    (first,) = _tasks(harness, campaign, steps=[TaskStep.TRAJECTORY_GENERATION])
    assert first.state == TaskState.DROPPED and "ends early or still fails a COLREGS rule" in first.reason
    assert _tasks(harness, campaign, steps=[TaskStep.SIMULATION]) == [], "a dropped trajectory task starts no simulation"


# Later starts: item classes


def test_a_trajectory_campaign_over_scene_items(make_harness):
    harness = make_harness(references=True)
    source = {"campaign_id": "earlier", "case_id": 12, "step": "scene_generation"}  # format 2 names an earlier case
    items = [_scene_item(harness, "case 12 scene", source), _scene_item(harness, "uploaded", {"file": "head_on.json"})]
    campaign = _create(harness, format2_dict(["trajectory_generation"], trajectories=MONITORED_STRAIGHT, input={"items": items}), CampaignKind.WORKBENCH, CampaignOrigin.TRAJECTORY_GENERATION)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 2}
    tasks = {task.class_id: task for task in _tasks(harness, campaign)}
    assert set(tasks) == {"item/0", "item/1"} and all(task.path == "0" for task in tasks.values())  # one task per item, no spare
    assert (tasks["item/0"].input_artifact, tasks["item/0"].input_source) == (items[0]["ref"]["sha256"], source)
    assert tasks["item/1"].input_source == {"file": "head_on.json"}
    for class_id, task in tasks.items():
        assert task.step == TaskStep.TRAJECTORY_GENERATION and _stages(harness, task) == {TRAJECTORIES: 1, MONITOR_TRAJECTORIES: 1}
        job = next(job for pipeline_job, job in _jobs_of(harness, task) if pipeline_job.stage == TRAJECTORIES)
        assert job.payload["scenario_content"]["sha256"] == task.input_artifact
        assert _references(harness, ArtifactHolderKind.TASK, task.task_id) == ["trajectory_data"]
    assert {verdict.step for verdict in _verdicts(harness, campaign)} == {StepKind.TRAJECTORIES}


def test_a_simulation_campaign_over_trajectory_items(make_harness):
    harness = make_harness(references=True, scripts={("item/2", 0): TaskScript(fail=SIMULATE)})
    trajectory_data = _store(harness, {"trajectories": trajectories_data(), "algorithm_desc": "straight"}, "trajectory_data")
    items = [
        {"name": "planned", "ref": trajectory_data, "source": {"campaign_id": "earlier", "case_id": 3, "step": "trajectory_generation"}},
        {"name": "uploaded", "ref": _store(harness, trajectories_data(), "trajectories"), "source": {"file": "log.json"}},
        {"name": "failing", "ref": _store(harness, {"trajectories": trajectories_data(), "n": 2}, "trajectory_data", "/trajectories"), "source": {"file": "x.json"}},
    ]
    config = format2_dict(["simulation"], failure_budget=0, runs=[{"monitor": "post_hoc"}], input={"items": items})
    campaign = _create(harness, config)
    finished = harness.drive(campaign.campaign_id)
    assert finished.actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 2, "failed": 1}
    classes = {record.class_id: record.state for record in harness.stores.tasks.list_classes(campaign.campaign_id)}
    assert classes == {"item/0": CampaignClassState.COMPLETE, "item/1": CampaignClassState.COMPLETE, "item/2": CampaignClassState.PARTIAL}
    assert len(_tasks(harness, campaign)) == 3  # the failed item runs no spare
    tasks = {task.class_id: task for task in _tasks(harness, campaign)}
    assert all(task.step == TaskStep.SIMULATION and task.path == "0.0" for task in tasks.values()), "run 0, replica 0"
    first_job = next(job for pipeline_job, job in _jobs_of(harness, tasks["item/0"]) if pipeline_job.stage == SIMULATE)
    assert first_job.payload["trajectories"]["pointer"] == "/trajectories" and first_job.payload["trajectories"]["sha256"] == trajectory_data["sha256"]
    for class_id in ("item/0", "item/1"):
        task = tasks[class_id]
        assert task.stage == PipelineStage.VERDICT and _stages(harness, task) == {SIMULATE: 1, MONITOR: 1}
    records = harness.stores.results.list_run_records(campaign.campaign_id)
    assert len(records) == 2
    for record in records:
        task = next(task for task in tasks.values() if task.task_id == record.task_id)
        assert (record.source, record.trajectory_generator, record.trajectories_complete) == (RunSource.JOB, None, True)
        assert record.artifacts["trajectories"] == task.input_artifact
    verdicts = _verdicts(harness, campaign)
    assert {(verdict.step, verdict.state) for verdict in verdicts} == {(StepKind.SIMULATION, VerdictState.PASSED)} and len(verdicts) == 2


# Format 1 and the stop conditions


def test_a_format_1_campaign_keeps_its_chain_and_shapes(harness):
    campaign = _create(harness, config_dict(quota=1, failure_budget=0))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    scene, trajectories, simulation = sorted(_tasks(harness, campaign), key=lambda task: task.path_key)
    assert [(task.step, task.path) for task in (scene, trajectories, simulation)] == [
        (TaskStep.SCENE_GENERATION, "0"),
        (TaskStep.TRAJECTORY_GENERATION, "0/0"),
        (TaskStep.SIMULATION, "0/0/0.0"),
    ], "a format 1 FEC runs as a chain of one task per step"
    assert {task.seed for task in (scene, trajectories, simulation)} == {scene.seed}, "every replica 0 keeps its parent's seed"
    assert _stages(harness, scene) == {SCENE: 1} and _stages(harness, trajectories) == {TRAJECTORIES: 1} and _stages(harness, simulation) == {SIMULATE: 1, MONITOR: 1}
    assert (scene.input_artifact, scene.input_source) == (None, None)
    (record,) = harness.stores.results.list_run_records(campaign.campaign_id)
    assert (record.source, record.trajectory_generator.value) == (RunSource.JOB, "straight")
    (verdict,) = _verdicts(harness, campaign)
    assert (verdict.step, verdict.run_record_id) == (StepKind.SIMULATION, record.run_record_id)
    assert harness.campaign(campaign.campaign_id).kind == CampaignKind.CAMPAIGN


def test_failed_scene_verdicts_count_toward_max_failed_verdicts(make_harness):
    # One slot per job type and caps of one: one task at a time, so the stop comes before the replicas
    slots = {**ALL_SLOTS, JobType.SCENE_GENERATION: 1, JobType.MONITORING_POST_HOC: 1}
    harness = make_harness(scripts={(CLASS_A, index): TaskScript(passed=False) for index in range(6)}, slots=slots)
    queue = {"queue_depth": {"generate_scene": 1, "monitor": 1}}
    config = format2_dict(["scene_generation"], quota=6, failure_budget=0, scene_generation=POST_HOC, resources=queue, policy={"seed": 7, "stop": {"max_failed_verdicts": 1}})
    campaign = _create(harness, config)
    finished = harness.drive(campaign.campaign_id)
    assert finished.desired_state == CampaignDesiredState.DRAINING and finished.actual_state == CampaignActualState.PAUSED
    events = harness.stores.campaigns.list_events(campaign.campaign_id, limit=None)
    assert any(event.kind == CampaignEventKind.NOTE and "max_failed_verdicts" in event.detail.get("stop_condition", "") for event in events)
    assert {verdict.state for verdict in _verdicts(harness, campaign, StepKind.SCENE)} == {VerdictState.FAILED}


# wake


def test_wake_runs_a_tick_at_once(harness):
    engine = harness.engine
    ticks = []
    tick = engine.tick

    async def counted():
        report = await tick()
        ticks.append(report)
        return report

    engine.tick = counted
    harness.plane.wake_pipeline()  # no engine attached: nothing to wake

    async def until(condition, timeout_s: float = 30.0):
        for _ in range(int(timeout_s / 0.05)):
            if condition():
                return
            await asyncio.sleep(0.05)
        raise AssertionError("the engine did not tick")

    async def scenario():
        runner = asyncio.create_task(engine.run(3600.0))  # without a wake, only the first tick runs within the test
        try:
            await until(lambda: len(ticks) >= 1)
            first = _create(harness, config_dict(quota=1, failure_budget=0))
            harness.plane.pipeline = engine
            harness.plane.wake_pipeline()
            await until(lambda: harness.campaign(first.campaign_id).actual_state == CampaignActualState.RUNNING)
            second = _create(harness, config_dict(quota=1, failure_budget=0))
            await asyncio.to_thread(engine.wake)  # from another thread, as a route in a worker thread would
            await until(lambda: harness.campaign(second.campaign_id).actual_state == CampaignActualState.RUNNING)
            return first, second
        finally:
            runner.cancel()
            await asyncio.gather(runner, return_exceptions=True)

    first, second = harness.run(scenario())
    assert len(ticks) >= 2  # the first tick and the first wake; the runner may be cancelled before the last one reports
    assert all(len(_tasks(harness, campaign)) >= 1 for campaign in (first, second))


# Entries of recorded live sessions


def test_the_engine_starts_no_task_of_a_live_session_entry_and_stops_it_when_asked(harness):
    """Earlier releases recorded the workbench's live sessions as entries of origin live_session. Nothing records them any more:
    an entry that is still open runs nothing, and a Stop (the operator's, or migration 0017's) ends it."""
    item = {"name": "loaded trajectories", "ref": _store(harness, trajectories_data(), "trajectories"), "source": {"file": "live_session"}}
    config = format2_dict(["simulation"], runs=[{"monitor": "post_hoc"}], input={"items": [item]}, policy={"seed": 11})
    campaign = _create(harness, config, CampaignKind.WORKBENCH, CampaignOrigin.LIVE_SESSION)
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.RUNNING
    assert _tasks(harness, campaign) == [], "no simulation job is submitted for it"
    assert not hasattr(harness.engine, "record_external_run"), "and no run from outside the cluster is taken"
    harness.stores.campaigns.set_desired_state(campaign.campaign_id, CampaignDesiredState.STOPPED)
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.STOPPED

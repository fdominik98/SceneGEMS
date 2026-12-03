"""The pipeline engine on Postgres with a fake fleet: task trees, verdicts, controls, failures, tries, coverage, retention."""

import random
from collections import Counter

import pytest

from scenegems_tool.assurance.campaign import campaign_config_from_dict, validate_campaign_config
from scenegems_tool.assurance.campaign.campaign_config import try_seed
from scenegems_tool.assurance.pipeline.pipeline_engine import WorkerNodeAvailability
from scenegems_tool.assurance.pipeline.task_machine import TaskMachine
from scenegems_tool.cluster.fingerprints.comparison import by_repository
from scenegems_tool.cluster.fingerprints.components import SCENE_GENERATION_IMAGE, SIMULATION_IMAGE
from scenegems_tool.cluster.protocol.jobs import JobState, JobType
from scenegems_tool.persistence.schema import (
    HELD_UNTIL,
    ArtifactHolderKind,
    CampaignActualState,
    CampaignClassState,
    CampaignDesiredState,
    CampaignEventKind,
    MonitorImplementation,
    PipelineStage,
    TaskState,
    TaskStep,
    TryOutcome,
    VerdictState,
)
from tests.scenegems_tool.assurance.pipeline.checks import assert_consistent
from tests.scenegems_tool.assurance.pipeline.conftest import CLASS_A, CLASS_B, config_dict, create_campaign, format4_dict
from tests.scenegems_tool.assurance.pipeline.fake_executor import ALL_SLOTS, EXPECTED, TaskScript
from tests.scenegems_tool.persistence.stores.builders import make_hello

pytestmark = pytest.mark.postgres

SCENE, TRAJECTORIES, SIMULATE, MONITOR, CALIBRATE = (
    PipelineStage.GENERATE_SCENE,
    PipelineStage.GENERATE_TRAJECTORIES,
    PipelineStage.SIMULATE,
    PipelineStage.MONITOR,
    PipelineStage.CALIBRATE,
)


def _tasks(harness, campaign, **filters):
    return harness.stores.tasks.list_tasks(campaign.campaign_id, **filters)


def _roots(harness, campaign, **filters):
    """The campaign's root tasks in class and path order."""
    return harness.stores.tasks.list_tasks(campaign.campaign_id, parent_id=None, **filters)


def _chain(harness, root):
    """A root task and every task below it, in tree order."""
    return [task for task in harness.stores.tasks.list_tasks(root.campaign_id, root.class_id) if task.path == root.path or task.path.startswith(root.path + "/")]


def _of_step(tasks, step):
    return [task for task in tasks if task.step == step]


def _jobs_of(harness, *tasks):
    """The pipeline jobs of the tasks (every try) with their jobs."""
    return [(pipeline_job, harness.job_store.get(pipeline_job.job_id)) for task in tasks for pipeline_job in harness.stores.pipeline.pipeline_jobs_of_task(task.task_id)]


def _event_kinds(harness, campaign):
    return [event.kind for event in harness.stores.campaigns.list_events(campaign.campaign_id, limit=None)]


def _set_desired(harness, campaign, state):
    harness.stores.campaigns.set_desired_state(campaign.campaign_id, state)


def _references(harness, kind, holder_id):
    return sorted(reference.role for reference in harness.stores.artifacts.references_of(kind, str(holder_id)))


def _job_references(harness, campaign):
    """References the artifact store recorded for uploads that the engine has not taken over."""
    return [reference for job_id in harness.stores.pipeline.job_ids_of_campaign(campaign.campaign_id) for reference in harness.stores.artifacts.references_of(ArtifactHolderKind.JOB, job_id)]


# The stage graph


def test_a_post_hoc_campaign_completes_its_chains(harness):
    campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A, CLASS_B), quota=2))
    finished = harness.drive(campaign.campaign_id)
    assert finished.actual_state == CampaignActualState.COMPLETED and finished.finished_at is not None
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 12}  # a chain per quota: scene, trajectories, run; no root beyond it starts
    assert [(task.class_id, task.path) for task in _roots(harness, campaign, states=[TaskState.COMPLETE])] == [(CLASS_A, "0"), (CLASS_A, "1"), (CLASS_B, "0"), (CLASS_B, "1")]
    assert [task.path for task in _tasks(harness, campaign, class_id=CLASS_A)] == ["0", "1", "0/0", "1/0", "0/0/0.0", "1/0/0.0"]  # class, step, path
    assert {verdict.state for verdict in harness.stores.results.list_verdicts(campaign.campaign_id)} == {VerdictState.PASSED}
    assert all(record.state == CampaignClassState.COMPLETE for record in harness.stores.tasks.list_classes(campaign.campaign_id))
    kinds = _event_kinds(harness, campaign)
    assert kinds[:2] == [CampaignEventKind.CREATED, CampaignEventKind.ENGINE_STARTED] and CampaignEventKind.STARTED in kinds
    assert kinds.count(CampaignEventKind.CLASS_COMPLETE) == 2 and kinds[-1] == CampaignEventKind.COMPLETED


@pytest.mark.parametrize(
    "monitor, generator, references",
    [
        ("post_hoc", "straight", False),
        ("post_hoc", "monitor_driven_rrt", True),
        ("live", "straight", True),
        ("live", "monitor_driven_rrt", False),
        ("empty", "straight", False),
        ("empty", "monitor_driven_rrt", True),
    ],
)
def test_every_monitor_with_either_generator(make_harness, monitor, generator, references):
    harness = make_harness(references=references)
    trajectories = {"generator": "straight", "timespan_s": 10} if generator == "straight" else {"generator": "monitor_driven_rrt", "params": {"maxIterations": 20}}
    campaign = create_campaign(harness.stores, config_dict(quota=1, failure_budget=0, runs=[{"monitor": monitor}], trajectories=trajectories))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 3}
    scene, trajectories, run = _tasks(harness, campaign)
    assert [task.step for task in (scene, trajectories, run)] == [TaskStep.SCENE_GENERATION, TaskStep.TRAJECTORY_GENERATION, TaskStep.SIMULATION]
    assert (trajectories.parent_id, run.parent_id, run.path) == (scene.task_id, trajectories.task_id, "0/0/0.0")
    jobs = _jobs_of(harness, scene, trajectories, run)
    expected_stages = {SCENE: 1, TRAJECTORIES: 1, SIMULATE: 1, **({MONITOR: 1} if monitor == "post_hoc" else {})}
    assert Counter(pipeline_job.stage for pipeline_job, _ in jobs) == expected_stages
    assert all(job.state == JobState.SUCCEEDED for _, job in jobs)
    payloads = {pipeline_job.stage: harness.executor.payloads[job.job_id] for pipeline_job, job in jobs}
    assert payloads[TRAJECTORIES]["params"]["generator"] == generator
    assert (payloads[SIMULATE].get("monitor") == "live") == (monitor == "live")
    (verdict,) = harness.stores.results.list_verdicts(campaign.campaign_id)
    assert verdict.monitor == MonitorImplementation(monitor)
    assert verdict.state == (VerdictState.UNMONITORED if monitor == "empty" else VerdictState.PASSED)
    (record,) = harness.stores.results.list_run_records(campaign.campaign_id)
    assert verdict.run_record_id == record.run_record_id and record.trajectory_generator.value == generator and record.trajectories_complete
    assert verdict.task_id == run.task_id and record.task_id == run.task_id
    if references:
        assert scene.output_artifact and trajectories.output_artifact and trajectories.output_complete
        assert _references(harness, ArtifactHolderKind.TASK, scene.task_id) == ["scene"]
        assert _references(harness, ArtifactHolderKind.TASK, trajectories.task_id) == ["trajectory_data"]
        assert _references(harness, ArtifactHolderKind.RUN, record.run_record_id) == ["state_log"]
        assert set(record.artifacts) == {"trajectories", "state_log"} and record.artifacts["trajectories"] == trajectories.output_artifact
        sim_job = next(job for pipeline_job, job in jobs if pipeline_job.stage == SIMULATE)
        assert sim_job.payload["trajectories"]["pointer"] == "/trajectories"
        assert _job_references(harness, campaign) == []  # the tasks and the run hold the uploads now
    else:
        assert (scene.output_artifact, trajectories.output_artifact, record.artifacts) == (None, None, {})
        assert all(harness.stores.artifacts.references_of(ArtifactHolderKind.TASK, str(task.task_id)) == [] for task in (scene, trajectories, run))


def test_jobs_carry_the_pinned_fingerprints_labels_seeds_and_stage_priorities(make_harness):
    harness = make_harness(labels={"site": "lab"})
    config = config_dict(quota=1, failure_budget=0, resources={"required_labels": {"site": "lab"}, "priority": 10})
    campaign = create_campaign(harness.stores, config)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert harness.campaign(campaign.campaign_id).pinned_fingerprints == by_repository(EXPECTED)
    scene, trajectories, run = _tasks(harness, campaign)
    jobs = {pipeline_job.stage: job for pipeline_job, job in _jobs_of(harness, scene, trajectories, run)}
    assert jobs[SCENE].requirements.fingerprints == by_repository({SCENE_GENERATION_IMAGE: EXPECTED[SCENE_GENERATION_IMAGE]})
    assert jobs[SIMULATE].requirements.fingerprints == by_repository({SIMULATION_IMAGE: EXPECTED[SIMULATION_IMAGE]})
    assert all(job.requirements.labels == {"site": "lab"} for job in jobs.values())
    assert [jobs[stage].priority for stage in (SCENE, TRAJECTORIES, SIMULATE, MONITOR)] == [10, 11, 12, 13]
    assert jobs[SCENE].payload["seed"] == scene.seed == trajectories.seed == run.seed == campaign_config_from_dict(config).case_seed(CLASS_A, 0)  # replica 0 keeps its parent's seed
    assert jobs[SIMULATE].idempotency_key == f"campaign:{campaign.campaign_id}:task:{run.task_id}:simulate:0:0"
    (record,) = harness.stores.results.list_run_records(campaign.campaign_id)
    assert record.seed == jobs[SIMULATE].payload["seed"]


def test_repeats_get_a_run_record_each_and_one_calibration(harness):
    campaign = create_campaign(harness.stores, config_dict(quota=1, failure_budget=0, runs=[{"monitor": "post_hoc", "repeats": 3}]))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert_consistent(harness.stores, campaign.campaign_id)
    scene, trajectories, run = _tasks(harness, campaign)
    jobs = _jobs_of(harness, run)
    assert Counter(pipeline_job.stage for pipeline_job, _ in jobs) == {SIMULATE: 3, MONITOR: 1, CALIBRATE: 1}  # the repeats, their monitor and calibration are jobs of the one simulation task
    records = harness.stores.results.list_run_records(campaign.campaign_id)
    assert [record.repeat_index for record in records] == [0, 1, 2]
    (verdict,) = harness.stores.results.list_verdicts(campaign.campaign_id)
    assert verdict.run_record_id == records[0].run_record_id
    calibrate_job = next(job for pipeline_job, job in jobs if pipeline_job.stage == CALIBRATE)
    assert len(calibrate_job.payload["trajectories"]) == 3 and calibrate_job.payload["reference"] == f"{CLASS_A}#0/0/0.0"
    (calibration,) = harness.stores.calibrations.list_results()
    assert (calibration.reference_scenario, calibration.repeats, calibration.exact, calibration.campaign_id) == (f"{CLASS_A}#0/0/0.0", 3, True, campaign.campaign_id)
    assert calibration.fingerprints == by_repository({SIMULATION_IMAGE: EXPECTED[SIMULATION_IMAGE]})
    assert run.progress["runs"]["0"]["calibrated"] is True and {record.seed for record in records} == {run.seed}  # repeats keep the seed


def test_a_bounded_stack_is_sensitive_until_it_is_calibrated(make_harness):
    scripts = {(CLASS_A, 0): TaskScript(tier="bounded"), (CLASS_B, 0): TaskScript(tier="exact")}
    harness = make_harness(scripts=scripts)
    runs = [{"monitor": "post_hoc"}, {"monitor": "empty", "stack": {"mode": "usv_navigation"}, "repeats": 2}]
    campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A, CLASS_B), quota=1, failure_budget=0, runs=runs))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    sensitive = {(verdict.class_id, verdict.run_index): verdict.sensitive for verdict in harness.stores.results.list_verdicts(campaign.campaign_id)}
    # run 0 (replay) has no calibration; run 1 (USV Navigation) calibrated itself with its repeats; exact stacks never are sensitive
    assert sensitive == {(CLASS_A, 0): True, (CLASS_A, 1): False, (CLASS_B, 0): False, (CLASS_B, 1): False}


def test_verdicts_and_run_records_carry_what_the_runs_reported(make_harness):
    scripts = {(CLASS_A, 0): TaskScript(passed=False), (CLASS_B, 0): TaskScript(passed=False, stopped_early_at=6)}
    harness = make_harness(scripts=scripts)
    campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A,), quota=1, failure_budget=0))
    live = create_campaign(harness.stores, config_dict(classes=(CLASS_B,), quota=1, failure_budget=0, runs=[{"monitor": "live", "early_stop": True}]))
    harness.drive(campaign.campaign_id)
    harness.drive(live.campaign_id)
    (verdict,) = harness.stores.results.list_verdicts(campaign.campaign_id)
    assert (verdict.state, verdict.failed_rules, verdict.first_failure_time_s, verdict.early_stop_time_s) == (VerdictState.FAILED, ("OS_0 - TS_1: Rule 14",), 4.0, None)
    assert verdict.rule_outcomes == {"OS_0 - TS_1": {"Rule 14": {"failed": 4}}}
    (live_verdict,) = harness.stores.results.list_verdicts(live.campaign_id)
    assert (live_verdict.monitor, live_verdict.state, live_verdict.early_stop_time_s) == (MonitorImplementation.LIVE, VerdictState.FAILED, 6.0)
    run = _tasks(harness, campaign, steps=[TaskStep.SIMULATION])[0]
    (record,) = harness.stores.results.list_run_records(campaign.campaign_id)
    sim_job = next(job for pipeline_job, job in _jobs_of(harness, run) if pipeline_job.stage == SIMULATE)
    assert (record.job_id, record.worker_node_id, record.steps, record.dt) == (sim_job.job_id, "fake-worker-node", 10, 1.0)
    assert record.state_digest == sim_job.result["state_digest"] and record.repeatability_tier == "exact"
    assert record.fingerprints == by_repository({SIMULATION_IMAGE: EXPECTED[SIMULATION_IMAGE]})
    assert set(record.durations_s) == {"queued_s", "running_s", "total_s"}
    assert record.stack["config"]["mode"] == "replay" and record.stack["run_record"]["run_seed"] == record.seed
    assert record.environment == {"wind_vector": [0.0, 0.0, 0.0]}


# Backpressure


def test_new_root_tasks_wait_for_their_own_stage_and_not_for_later_ones(make_harness):
    # The cluster has as many slots as the caps: a cap is never below the slots of its stage
    harness = make_harness(slots={**ALL_SLOTS, JobType.SCENE_GENERATION: 2, JobType.TRAJECTORY_GENERATION: 1})
    caps = {"generate_scene": 2, "generate_trajectories": 1}
    campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A, CLASS_B), quota=3, failure_budget=0, resources={"queue_depth": caps}))
    harness.settle()
    assert len(_roots(harness, campaign)) == 2
    assert harness.stores.pipeline.queued_jobs_by_stage(campaign.campaign_id) == {SCENE: 2}
    harness.executor.run(job_types=[JobType.SCENE_GENERATION])
    harness.settle()
    # two trajectory jobs wait against a cap of one, and the next root tasks fill the scene queue all the same
    assert harness.stores.pipeline.queued_jobs_by_stage(campaign.campaign_id) == {TRAJECTORIES: 2, SCENE: 2}
    assert len(_roots(harness, campaign)) == 4
    for _ in range(200):
        harness.settle()
        queued = harness.stores.pipeline.queued_jobs_by_stage(campaign.campaign_id)
        assert queued.get(SCENE, 0) <= 2
        if harness.campaign(campaign.campaign_id).actual_state.is_final:
            break
        harness.executor.run(limit=1)
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 18}


def test_a_cap_below_the_slots_of_the_cluster_is_raised_to_them(make_harness):
    harness = make_harness(slots={**ALL_SLOTS, JobType.SCENE_GENERATION: 5})
    resources = {"queue_depth": {"generate_scene": 2}, "worker_nodes": ["fake-worker-node", "joined"]}
    campaign = create_campaign(harness.stores, config_dict(quota=12, failure_budget=0, resources=resources))
    harness.tick()
    # one tick starts a root task for every scene slot, though the config was written for two
    assert len(_roots(harness, campaign)) == 5
    assert harness.stores.pipeline.queued_jobs_by_stage(campaign.campaign_id) == {SCENE: 5}
    # a worker node the campaign may not use adds nothing
    outsider = harness.worker_node_store.register(make_hello("outsider", slots={JobType.SCENE_GENERATION: 4}, fingerprints=EXPECTED))
    harness.worker_nodes.append(WorkerNodeAvailability(outsider))
    harness.settle()
    assert len(_roots(harness, campaign)) == 5
    # one that joins the campaign's worker nodes raises the cap by its slots at the next tick
    joined = harness.worker_node_store.register(make_hello("joined", slots={JobType.SCENE_GENERATION: 3}, fingerprints=EXPECTED))
    harness.worker_nodes.append(WorkerNodeAvailability(joined))
    harness.settle()
    assert len(_roots(harness, campaign)) == 8
    assert harness.stores.pipeline.queued_jobs_by_stage(campaign.campaign_id) == {SCENE: 8}
    # and the cap falls back when it leaves: no root task starts until the queue is below the slots that are left
    harness.worker_nodes.pop()
    harness.executor.run(limit=2, job_types=[JobType.SCENE_GENERATION])
    harness.settle()
    assert len(_roots(harness, campaign)) == 8
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 36}


# Controls


def test_pause_holds_every_job_and_resume_releases_them(harness):
    campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A, CLASS_B), quota=2, failure_budget=0))
    harness.settle()
    running = harness.executor.claim_all(limit=2)  # two scene jobs run while the campaign pauses
    _set_desired(harness, campaign, CampaignDesiredState.PAUSED)
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.PAUSED
    unfinished = harness.stores.pipeline.job_ids_of_campaign(campaign.campaign_id, [JobState.QUEUED, JobState.LEASED, JobState.RUNNING])
    assert len(unfinished) == 4 and all(harness.job_store.get(job_id).available_at == HELD_UNTIL for job_id in unfinished)
    assert harness.executor.run() == 0
    for lease in running:
        harness.executor.report(lease)
    harness.settle()
    trajectory_jobs = [job for pipeline_job, job in _jobs_of(harness, *_tasks(harness, campaign)) if pipeline_job.stage == TRAJECTORIES]
    assert len(trajectory_jobs) == 2 and all(job.available_at == HELD_UNTIL for job in trajectory_jobs)  # the children spawned while paused are held at once
    assert harness.executor.run() == 0 and len(_roots(harness, campaign)) == 4
    _set_desired(harness, campaign, CampaignDesiredState.RUNNING)
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.RUNNING
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 12}
    kinds = _event_kinds(harness, campaign)
    assert kinds.index(CampaignEventKind.PAUSED) < kinds.index(CampaignEventKind.RESUMED) < kinds.index(CampaignEventKind.COMPLETED)


def test_a_job_submitted_while_paused_is_never_claimable(harness):
    campaign = create_campaign(harness.stores, config_dict(quota=2, failure_budget=0))
    harness.settle()
    running = harness.executor.claim_all(limit=2)  # the scene jobs run while the campaign pauses
    _set_desired(harness, campaign, CampaignDesiredState.PAUSED)
    harness.settle()
    for lease in running:
        harness.executor.report(lease)
    link = harness.engine._link
    claimed_between = []

    def claim_then_link(links, refused):
        # Between the submission of the trajectory jobs and their link: nothing may be claimed
        claimed_between.extend(harness.executor.claim_all())
        return link(links, refused)

    harness.engine._link = claim_then_link
    harness.settle()
    trajectory_jobs = [job for pipeline_job, job in _jobs_of(harness, *_tasks(harness, campaign)) if pipeline_job.stage == TRAJECTORIES]
    assert len(trajectory_jobs) == 2 and all(job.available_at == HELD_UNTIL for job in trajectory_jobs)
    assert claimed_between == []


def test_drain_finishes_started_root_tasks_with_their_subtrees_and_pauses_until_resumed(make_harness):
    harness = make_harness(slots={**ALL_SLOTS, JobType.SCENE_GENERATION: 2})  # two scene slots, so the cap of two holds
    campaign = create_campaign(harness.stores, config_dict(quota=3, failure_budget=0, resources={"queue_depth": {"generate_scene": 2}}))
    harness.settle()
    assert len(_roots(harness, campaign)) == 2
    _set_desired(harness, campaign, CampaignDesiredState.DRAINING)
    paused = harness.drive(campaign.campaign_id)
    assert (paused.actual_state, paused.state_reason) == (CampaignActualState.PAUSED, "drained")
    # the started roots' children still spawned and ran: their subtrees are complete, no new root started
    assert len(_roots(harness, campaign)) == 2 and assert_consistent(harness.stores, campaign.campaign_id, finished=False) == {"complete": 6}
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.PAUSED
    _set_desired(harness, campaign, CampaignDesiredState.RUNNING)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 9}
    assert CampaignEventKind.DRAINING in _event_kinds(harness, campaign)


def test_stop_cancels_active_tasks_and_unfinished_jobs(harness):
    campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A, CLASS_B), quota=3, failure_budget=1))
    harness.settle()
    harness.executor.run()
    harness.settle()
    leased = harness.executor.claim_all(limit=2)
    _set_desired(harness, campaign, CampaignDesiredState.STOPPED)
    stopped = harness.drive(campaign.campaign_id)
    assert stopped.actual_state == CampaignActualState.STOPPED
    states = assert_consistent(harness.stores, campaign.campaign_id)
    assert states == {"complete": 6, "cancelled": 6}  # the scenes were complete (unmonitored), their trajectory tasks running; no root beyond the replicas
    assert all(task.reason == "the campaign was stopped" for task in _tasks(harness, campaign, states=[TaskState.CANCELLED]))
    assert {task.step for task in _tasks(harness, campaign, states=[TaskState.CANCELLED])} == {TaskStep.TRAJECTORY_GENERATION}
    assert {harness.job_store.get(lease.job.job_id).state for lease in leased} == {JobState.CANCELLED}
    assert all(record.state == CampaignClassState.ABANDONED for record in harness.stores.tasks.list_classes(campaign.campaign_id))
    assert _event_kinds(harness, campaign)[-1] == CampaignEventKind.STOPPED


# Failures


def test_a_retryable_failure_comes_back_after_its_backoff(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(retryable_failures={SIMULATE: 2})})
    campaign = create_campaign(harness.stores, config_dict(quota=1, failure_budget=0))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.RUNNING  # the simulation waits out its backoff
    sim_job = next(job for pipeline_job, job in _jobs_of(harness, *_tasks(harness, campaign)) if pipeline_job.stage == SIMULATE)
    assert (sim_job.state, sim_job.failed_attempts) == (JobState.QUEUED, 1)
    assert (sim_job.available_at - harness.clock.now).total_seconds() == 5.0
    harness.clock.advance(5)
    assert harness.executor.run() == 1
    assert harness.executor.run() == 0  # the second backoff is 10 s
    harness.clock.advance(10)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 3}
    assert harness.job_store.get(sim_job.job_id).attempt == 3


def test_a_failed_job_quarantines_its_task_which_is_not_replaced(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(fail=SIMULATE)})
    campaign = create_campaign(harness.stores, config_dict(quota=2, failure_budget=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"failed": 1, "complete": 5}
    (failed,) = _tasks(harness, campaign, states=[TaskState.FAILED])
    assert (failed.step, failed.path) == (TaskStep.SIMULATION, "0/0/0.0") and "simulate:0:0 job" in failed.reason and "scripted failure of simulate" in failed.reason
    assert not failed.reason.startswith("on try"), "a format 1 task has no tries"
    assert all(task.state == TaskState.COMPLETE for task in _chain(harness, _roots(harness, campaign)[1]))
    (record,) = harness.stores.tasks.list_classes(campaign.campaign_id)
    assert (record.state, record.dropped_count, record.complete_count) == (CampaignClassState.PARTIAL, 1, 5)
    assert record.state_reason == "5 of 6 planned tasks complete: scene generation 2 of 2; trajectory generation 2 of 2; simulation 1 of 2, 1 lost"


def test_dropped_tasks_keep_their_reasons(make_harness):
    scripts = {(CLASS_A, 0): TaskScript(scene_valid=False), (CLASS_A, 1): TaskScript(trajectories="partial"), (CLASS_A, 2): TaskScript(trajectories="none")}
    harness = make_harness(scripts=scripts)
    campaign = create_campaign(harness.stores, config_dict(quota=4, failure_budget=3))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"dropped": 3, "complete": 5}  # scenes 1 to 3, trajectories 3/0 and its run
    invalid = harness.stores.tasks.find_task(campaign.campaign_id, CLASS_A, "0")
    partial, none, complete = (harness.stores.tasks.find_task(campaign.campaign_id, CLASS_A, path) for path in ("1/0", "2/0", "3/0"))
    assert (invalid.state, invalid.reason) == (TaskState.DROPPED, "the scene generation found no valid scene") and harness.stores.tasks.children_of(invalid.task_id) == []
    assert partial.state == TaskState.DROPPED and "no complete trajectories" in partial.reason and partial.output_complete is False
    assert none.reason == "the trajectory generator found no trajectories: no path" and none.output_complete is False
    assert complete.state == TaskState.COMPLETE and complete.output_complete is True
    assert [task.path for task in _tasks(harness, campaign, steps=[TaskStep.SIMULATION])] == ["3/0/0.0"]  # a dropped task spawns nothing


def test_a_fec_whose_tasks_did_not_all_complete_ends_partial(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(scene_valid=False), (CLASS_A, 1): TaskScript(fail=TRAJECTORIES)})
    campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A, CLASS_B), quota=2, failure_budget=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert_consistent(harness.stores, campaign.campaign_id)
    states = {record.class_id: (record.state, record.dropped_count) for record in harness.stores.tasks.list_classes(campaign.campaign_id)}
    assert states == {CLASS_A: (CampaignClassState.PARTIAL, 2), CLASS_B: (CampaignClassState.COMPLETE, 0)}
    partial = [event for event in harness.stores.campaigns.list_events(campaign.campaign_id) if event.kind == CampaignEventKind.CLASS_PARTIAL]
    reason = "1 of 6 planned tasks complete: scene generation 1 of 2, 1 lost; trajectory generation 0 of 2, 1 lost, 1 not reached; simulation 0 of 2, 2 not reached"
    assert [event.class_id for event in partial] == [CLASS_A] and partial[0].detail["reason"] == reason
    assert CampaignEventKind.CLASS_ABANDONED not in _event_kinds(harness, campaign), "abandoned is left for a FEC the campaign stopped"


def test_a_failure_budget_of_a_format_1_fec_replaces_no_task(make_harness):
    harness = make_harness(scripts={(CLASS_A, index): TaskScript(scene_valid=False) for index in range(6)})
    campaign = create_campaign(harness.stores, config_dict(quota=2, failure_budget="unlimited"))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"dropped": 2}
    (record,) = harness.stores.tasks.list_classes(campaign.campaign_id)
    assert (record.state, record.dropped_count, record.complete_count) == (CampaignClassState.PARTIAL, 2, 0)


def test_a_job_cancelled_by_someone_else_fails_its_task(harness):
    campaign = create_campaign(harness.stores, config_dict(quota=1, failure_budget=1))
    harness.settle()
    first = _tasks(harness, campaign)[0]
    ((_, scene_job),) = _jobs_of(harness, first)
    harness.run(harness.plane.cancel(scene_job.job_id, "operator"))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    failed = harness.stores.tasks.get_task(first.task_id)
    assert failed.state == TaskState.FAILED and "was cancelled: operator" in failed.reason


def test_an_event_the_engine_cannot_process_quarantines_its_task(harness, monkeypatch):
    original = TaskMachine._trajectories_generated

    def broken(self, context, task, *arguments):
        if task.root_replica == 0:
            raise RuntimeError("broken result handling")
        return original(self, context, task, *arguments)

    monkeypatch.setattr(TaskMachine, "_trajectories_generated", broken)
    campaign = create_campaign(harness.stores, config_dict(quota=2, failure_budget=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    failed = harness.stores.tasks.find_task(campaign.campaign_id, CLASS_A, "0/0")
    assert failed.state == TaskState.FAILED and "could not process event" in failed.reason and "broken result handling" in failed.reason
    assert harness.stores.tasks.children_of(failed.task_id) == []  # the savepoint took back what the broken handler did
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"failed": 1, "complete": 4}


def test_a_task_whose_verdict_cannot_be_written_is_quarantined(harness, monkeypatch):
    original = TaskMachine.complete

    def broken(self, context, task):
        if task.step == TaskStep.SIMULATION and task.root_replica == 0:
            raise ValueError("no verdict store")
        return original(self, context, task)

    monkeypatch.setattr(TaskMachine, "complete", broken)
    campaign = create_campaign(harness.stores, config_dict(quota=2, failure_budget=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    first = harness.stores.tasks.find_task(campaign.campaign_id, CLASS_A, "0/0/0.0")
    assert first.state == TaskState.FAILED and "its monitor result summary could not be written: ValueError: no verdict store" in first.reason
    assert harness.stores.tasks.find_task(campaign.campaign_id, CLASS_A, "1/0/0.0").state == TaskState.COMPLETE
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"failed": 1, "complete": 5}


# Coverage


def test_the_outcome_does_not_depend_on_the_completion_order(make_harness):
    scripts = {(CLASS_A, 1): TaskScript(scene_valid=False), (CLASS_A, 3): TaskScript(trajectories="partial"), (CLASS_B, 0): TaskScript(fail=MONITOR)}
    harness = make_harness(scripts=scripts)
    outcomes = set()
    for seed in range(4):
        campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A, CLASS_B), quota=4, failure_budget=3))
        assert harness.drive(campaign.campaign_id, rng=random.Random(seed), per_round=1 + seed % 3, rounds=400).actual_state == CampaignActualState.COMPLETED
        assert_consistent(harness.stores, campaign.campaign_id)
        outcomes.add(tuple((task.class_id, task.path, task.state.value, task.seed) for task in _tasks(harness, campaign)))
    (outcome,) = outcomes
    lost = [(class_id, path) for class_id, path, state, _ in outcome if state != "complete"]
    assert lost == [(CLASS_A, "1"), (CLASS_A, "3/0"), (CLASS_B, "0/0/0.0")]


def test_the_campaign_completes_when_every_class_is_closed(make_harness):
    harness = make_harness(scripts={(CLASS_B, 0): TaskScript(scene_valid=False)})
    campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A, CLASS_B), quota=1, failure_budget=0))
    finished = harness.drive(campaign.campaign_id)
    assert finished.actual_state == CampaignActualState.COMPLETED
    assert harness.stores.campaigns.list_events(campaign.campaign_id, kinds=[CampaignEventKind.COMPLETED])[0].detail["classes"] == {"open": 0, "complete": 1, "partial": 1, "abandoned": 0}


# Retention


@pytest.mark.parametrize("policy", ["all", "failures", "verdicts_only"])
def test_retention_keeps_what_its_policy_says(make_harness, policy):
    harness = make_harness(references=True, scripts={(CLASS_A, 1): TaskScript(passed=False)})
    campaign = create_campaign(harness.stores, config_dict(quota=2, failure_budget=0, policy={"retention": policy, "keep_frames": True}))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    records = {record.path: record for record in harness.stores.results.list_run_records(campaign.campaign_id)}

    def held(root):
        scene, trajectories, run = _chain(harness, root)
        by_tasks = sorted(_references(harness, ArtifactHolderKind.TASK, scene.task_id) + _references(harness, ArtifactHolderKind.TASK, trajectories.task_id))
        return by_tasks, _references(harness, ArtifactHolderKind.RUN, records[run.path].run_record_id)

    passed, failed = _roots(harness, campaign)
    kept = {"passed": held(passed), "failed": held(failed)}
    everything = (["scene", "trajectory_data"], ["frames", "state_log"])
    expected = {
        "all": {"passed": everything, "failed": everything},
        "failures": {"passed": (["scene"], []), "failed": everything},
        "verdicts_only": {"passed": (["scene"], []), "failed": (["scene"], [])},
    }[policy]
    assert kept == expected
    assert _job_references(harness, campaign) == []
    assert all(set(record.artifacts) == {"trajectories", "state_log"} for record in records.values())  # the records keep their hashes


def test_a_task_the_stop_cancelled_keeps_no_trajectories_under_the_failures_policy(make_harness):
    harness = make_harness(references=True)
    campaign = create_campaign(harness.stores, config_dict(quota=1, failure_budget=0, policy={"retention": "failures"}))
    harness.settle()
    for stage in (JobType.SCENE_GENERATION, JobType.TRAJECTORY_GENERATION):
        assert harness.executor.run(job_types=[stage]) == 1
        harness.settle()
    _set_desired(harness, campaign, CampaignDesiredState.STOPPED)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.STOPPED
    scene, trajectories, run = _tasks(harness, campaign)
    assert (scene.state, trajectories.state) == (TaskState.COMPLETE, TaskState.COMPLETE)
    assert (run.state, run.reason) == (TaskState.CANCELLED, "the campaign was stopped")
    assert _references(harness, ArtifactHolderKind.TASK, scene.task_id) == ["scene"]
    assert _references(harness, ArtifactHolderKind.TASK, trajectories.task_id) == []  # its subtree ended with nothing failed or lost
    assert _job_references(harness, campaign) == []
    (record,) = harness.stores.tasks.list_classes(campaign.campaign_id)
    assert record.state == CampaignClassState.ABANDONED


# Tries (config format 4)


def _tries(harness, task, stage):
    """The tries of a task's job at a stage, in try order, with their jobs."""
    tries = sorted((pipeline_job for pipeline_job in harness.stores.pipeline.pipeline_jobs_of_task(task.task_id) if pipeline_job.stage == stage), key=lambda pipeline_job: pipeline_job.try_index)
    return [(pipeline_job, harness.job_store.get(pipeline_job.job_id)) for pipeline_job in tries]


def _task(harness, campaign, path, class_id=CLASS_A):
    return harness.stores.tasks.find_task(campaign.campaign_id, class_id, path)


def test_a_scene_that_is_not_valid_starts_over_and_is_valid_on_try_1_with_the_strided_seed(make_harness):
    harness = make_harness(references=True, scripts={(CLASS_A, 0): TaskScript(scene_valid=False, tries={1: TaskScript()})})
    campaign = create_campaign(harness.stores, format4_dict(replicas=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 3}
    scene, trajectories_task = _task(harness, campaign, "0"), _task(harness, campaign, "0/0")
    tries = _tries(harness, scene, SCENE)
    assert [job.payload["seed"] for _, job in tries] == [scene.seed, try_seed(scene.seed, 1)]
    assert [(pipeline_job.outcome, pipeline_job.outcome_reason) for pipeline_job, _ in tries] == [
        (TryOutcome.NO_USABLE_RESULT, "the scene generation found no valid scene"),
        (TryOutcome.SUCCEEDED, None),
    ]
    assert [job.max_attempts for _, job in tries] == [1, 1], "from format 4 on each try is a job with one attempt"
    assert tries[1][0].idempotency_key == tries[0][0].idempotency_key + ":try:1"
    assert scene.progress["tries"] == {"generate_scene": 1}
    ((_, trajectories),) = _tries(harness, trajectories_task, TRAJECTORIES)
    assert trajectories.payload["seed"] == trajectories_task.seed == scene.seed, "a new try changes the seed of its own try only"
    assert "try:0:scene" in _references(harness, ArtifactHolderKind.TASK, scene.task_id), "retention all keeps the earlier try's scene"
    assert _job_references(harness, campaign) == []


def test_an_earlier_try_s_output_is_released_unless_the_campaign_keeps_everything(make_harness):
    harness = make_harness(references=True, scripts={(CLASS_A, 0): TaskScript(scene_valid=False, tries={1: TaskScript()})})
    campaign = create_campaign(harness.stores, format4_dict(replicas=1, policy={"seed": 7, "retention": "failures"}))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert _references(harness, ArtifactHolderKind.TASK, _task(harness, campaign, "0").task_id) == ["scene"]
    assert _job_references(harness, campaign) == []


def test_a_task_whose_every_try_fails_ends_failed_and_is_not_replaced(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(retryable_failures={TRAJECTORIES: 3})})
    campaign = create_campaign(harness.stores, format4_dict(replicas=2, budget=2))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"failed": 1, "complete": 4}, "two scenes, the trajectories and run of replica 1"
    failed = _task(harness, campaign, "0/0")
    assert failed.state == TaskState.FAILED and failed.reason.startswith("on try 3 of 3: generate_trajectories job ")
    assert "scripted retryable failure 3 of generate_trajectories" in failed.reason
    tries = _tries(harness, failed, TRAJECTORIES)
    assert [pipeline_job.try_index for pipeline_job, _ in tries] == [0, 1, 2]
    assert [job.payload["seed"] for _, job in tries] == [try_seed(failed.seed, index) for index in range(3)]
    assert [pipeline_job.outcome for pipeline_job, _ in tries] == [TryOutcome.FAILED] * 3
    assert [job.state for _, job in tries] == [JobState.FAILED] * 3
    assert [task.path for task in _roots(harness, campaign)] == ["0", "1"], "the lost task is not replaced"
    assert harness.stores.tasks.children_of(failed.task_id) == []
    (record,) = harness.stores.tasks.list_classes(campaign.campaign_id)
    reason = "4 of 6 planned tasks complete: scene generation 2 of 2; trajectory generation 1 of 2, 1 lost; simulation 1 of 2, 1 not reached"
    assert (record.state, record.state_reason) == (CampaignClassState.PARTIAL, reason)
    assert CampaignEventKind.CLASS_PARTIAL in _event_kinds(harness, campaign)


def test_a_scene_that_is_not_valid_on_its_last_try_drops_its_task(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(scene_valid=False)})
    campaign = create_campaign(harness.stores, format4_dict(replicas=1, budget=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"dropped": 1}
    (scene,) = _tasks(harness, campaign)
    assert scene.reason == "on try 2 of 2: the scene generation found no valid scene"
    assert [pipeline_job.outcome for pipeline_job, _ in _tries(harness, scene, SCENE)] == [TryOutcome.NO_USABLE_RESULT] * 2
    assert harness.stores.tasks.list_classes(campaign.campaign_id)[0].state == CampaignClassState.PARTIAL


def test_simulation_and_monitor_tries_keep_their_payload_and_seed(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(retryable_failures={SIMULATE: 1, MONITOR: 2})})
    campaign = create_campaign(harness.stores, format4_dict(replicas=1, budget=2))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 3}
    simulation = _task(harness, campaign, "0/0/0.0")
    for stage, count in ((SIMULATE, 2), (MONITOR, 3)):
        tries = _tries(harness, simulation, stage)
        assert len(tries) == count, stage
        assert all(job.payload == tries[0][1].payload for _, job in tries), f"every {stage.value} try runs the same payload"
        assert [pipeline_job.outcome for pipeline_job, _ in tries] == [TryOutcome.FAILED] * (count - 1) + [TryOutcome.SUCCEEDED]
    assert {job.payload["seed"] for _, job in _tries(harness, simulation, SIMULATE)} == {simulation.seed}, "a run keeps its task's seed on every try"
    (record,) = harness.stores.results.list_run_records(campaign.campaign_id)
    assert record.job_id == _tries(harness, simulation, SIMULATE)[-1][1].job_id, "the run record is the successful try's"


def test_a_try_whose_worker_node_was_lost_starts_over(make_harness):
    harness = make_harness()
    campaign = create_campaign(harness.stores, format4_dict(["scene_generation"], replicas=1, budget=1))
    harness.settle()
    assert len(harness.executor.claim_all()) == 1  # leased and accepted, never reported: the worker node is gone
    harness.clock.advance(31)
    assert len(harness.job_store.expire_leases()) == 1
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    (scene,) = _tasks(harness, campaign)
    first, second = _tries(harness, scene, SCENE)
    assert (first[1].state, first[0].outcome, second[0].outcome) == (JobState.FAILED, TryOutcome.FAILED, TryOutcome.SUCCEEDED)
    assert scene.state == TaskState.COMPLETE


def test_a_failure_a_new_try_cannot_change_starts_none(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(fail=SCENE)})
    campaign = create_campaign(harness.stores, format4_dict(replicas=1, budget=2))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    (scene,) = _tasks(harness, campaign)
    ((pipeline_job, _),) = _tries(harness, scene, SCENE)
    assert scene.state == TaskState.FAILED and scene.reason.startswith("on try 1 of 3: generate_scene job ") and "scripted failure of generate_scene" in scene.reason
    assert pipeline_job.outcome == TryOutcome.FAILED


def test_a_cancelled_try_starts_none(harness):
    campaign = create_campaign(harness.stores, format4_dict(replicas=1, budget=2))
    harness.settle()
    ((_, scene_job),) = _tries(harness, _tasks(harness, campaign)[0], SCENE)
    harness.run(harness.plane.cancel(scene_job.job_id, "operator"))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    (scene,) = _tasks(harness, campaign)
    assert scene.state == TaskState.FAILED and "was cancelled: operator" in scene.reason
    assert [pipeline_job.outcome for pipeline_job, _ in _tries(harness, scene, SCENE)] == [TryOutcome.CANCELLED]


def test_an_incomplete_trajectory_set_starts_over_and_is_kept_on_the_last_try_of_the_last_step(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(trajectories="partial")})
    campaign = create_campaign(harness.stores, format4_dict(["scene_generation", "trajectory_generation"], replicas=1, budget=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 2}
    trajectories = _task(harness, campaign, "0/0")
    assert trajectories.output_complete is False and trajectories.reason is None
    first, last = _tries(harness, trajectories, TRAJECTORIES)
    assert (first[0].outcome, last[0].outcome) == (TryOutcome.NO_USABLE_RESULT, TryOutcome.SUCCEEDED)
    assert "no complete trajectories" in last[0].outcome_reason, "the kept set says why it is not complete"


def test_an_incomplete_trajectory_set_on_the_last_try_drops_its_task_when_a_simulation_follows(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(trajectories="partial")})
    campaign = create_campaign(harness.stores, format4_dict(replicas=1, budget=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    trajectories = _task(harness, campaign, "0/0")
    assert trajectories.state == TaskState.DROPPED and trajectories.reason.startswith("on try 2 of 2: the trajectory generator found no complete trajectories")
    assert _tasks(harness, campaign, steps=[TaskStep.SIMULATION]) == []


def test_a_format_3_campaign_retries_a_job_with_its_three_attempts_and_starts_no_try(make_harness):
    harness = make_harness(scripts={(CLASS_A, 0): TaskScript(retryable_failures={SCENE: 2})})
    config = format4_dict(replicas=1)
    config.update(format=3, scene_generation={}, trajectories={"generator": "straight", "timespan_s": 10}, execution={"runs": [{"monitor": "post_hoc"}]})
    config["scope"][0].update(quota=1, failure_budget=2)  # format 3 names the quota and the FEC budget format 4 replaces
    campaign = create_campaign(harness.stores, config)
    harness.drive(campaign.campaign_id)
    harness.clock.advance(5)
    harness.drive(campaign.campaign_id)
    harness.clock.advance(10)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 3}
    scene = _task(harness, campaign, "0")
    ((pipeline_job, job),) = _tries(harness, scene, SCENE)
    assert (pipeline_job.try_index, job.max_attempts, job.attempt, job.failed_attempts) == (0, 3, 3, 2), "one job, its three attempts with the same seed"
    assert job.payload["seed"] == scene.seed and "tries" not in scene.progress


# Starting and stalling


def test_a_campaign_waits_until_it_is_started_and_pins_the_expected_fingerprints(harness, monkeypatch):
    campaign = create_campaign(harness.stores, config_dict(quota=1, failure_budget=0), desired=CampaignDesiredState.PAUSED)
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.CREATED and _tasks(harness, campaign) == []
    _set_desired(harness, campaign, CampaignDesiredState.RUNNING)
    monkeypatch.setattr(harness.engine, "_expected", lambda: None)
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.CREATED  # the expected fingerprints are not loaded yet
    monkeypatch.setattr(harness.engine, "_expected", harness.plane.expected.current)
    harness.settle()
    started = harness.campaign(campaign.campaign_id)
    assert (started.actual_state, started.pinned_fingerprints) == (CampaignActualState.RUNNING, by_repository(EXPECTED)) and started.started_at is not None


def test_a_campaign_keeps_the_fingerprints_it_was_created_with(harness):
    validated_pins = {image: "fp-old" for image in EXPECTED}
    validated = validate_campaign_config(campaign_config_from_dict(config_dict(quota=1, failure_budget=0)))
    campaign = harness.stores.campaigns.create_campaign("old release", validated.config_json, validated.config_hash, validated.classes, validated_pins, CampaignDesiredState.RUNNING)
    harness.settle()
    assert harness.campaign(campaign.campaign_id).pinned_fingerprints == validated_pins
    (scene,) = _tasks(harness, campaign)
    ((_, scene_job),) = _jobs_of(harness, scene)
    assert scene_job.requirements.fingerprints == by_repository({SCENE_GENERATION_IMAGE: "fp-old"}), "a pin by full name holds by repository"
    assert harness.executor.run() == 0  # the worker node runs the current release


def test_a_campaign_without_a_worker_node_for_a_needed_job_type_is_stalled(harness):
    campaign = create_campaign(harness.stores, config_dict(quota=1, failure_budget=0))
    worker_node = harness.worker_nodes[0]
    harness.worker_nodes[:] = []
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.RUNNING
    harness.clock.advance(31)
    harness.settle()
    stalled = harness.campaign(campaign.campaign_id)
    assert stalled.actual_state == CampaignActualState.STALLED and "scene_generation" in stalled.state_reason
    other_release = WorkerNodeAvailability(record=type(worker_node.record)(**{**worker_node.record.__dict__, "fingerprints": {image: "fp-other" for image in EXPECTED}}))
    harness.worker_nodes[:] = [other_release]
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.STALLED
    harness.worker_nodes[:] = [worker_node]
    harness.settle()
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.RUNNING
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    kinds = _event_kinds(harness, campaign)
    assert kinds.index(CampaignEventKind.STALLED) < kinds.index(CampaignEventKind.RESUMED)


def test_a_campaign_runs_only_on_its_selected_worker_nodes(harness):
    elsewhere = create_campaign(harness.stores, config_dict(quota=1, failure_budget=0, resources={"worker_nodes": ["another-worker-node"]}))
    harness.settle()
    assert harness.executor.run() == 0  # the only worker node is not selected
    harness.clock.advance(31)
    harness.settle()
    stalled = harness.campaign(elsewhere.campaign_id)
    assert stalled.actual_state == CampaignActualState.STALLED and stalled.state_reason.endswith("among its selected worker nodes")
    worker_nodes = [harness.executor.worker_node_id, "another-worker-node"]
    selected = create_campaign(harness.stores, config_dict(quota=1, failure_budget=0, resources={"worker_nodes": worker_nodes}))
    assert harness.drive(selected.campaign_id).actual_state == CampaignActualState.COMPLETED
    jobs = _jobs_of(harness, *_tasks(harness, selected))
    assert len(jobs) == 4 and all(job.allowed_worker_nodes == tuple(worker_nodes) for _, job in jobs)
    assert harness.campaign(elsewhere.campaign_id).actual_state == CampaignActualState.STALLED


def test_worker_node_availability_honours_the_selected_worker_nodes(harness):
    (worker_node,) = harness.worker_nodes
    scene = ("scene_generation",)
    assert worker_node.runs(JobType.SCENE_GENERATION, scene, {}, {}) and worker_node.runs(JobType.SCENE_GENERATION, scene, {}, {}, {harness.executor.worker_node_id})
    assert not worker_node.runs(JobType.SCENE_GENERATION, scene, {}, {}, {"another-worker-node"})


def test_worker_node_availability_needs_the_components_up_to_date(harness):
    from dataclasses import replace

    (worker_node,) = harness.worker_nodes
    gazebo = ("asv_system/replay", "control_layer/ardupilot", "simulation_layer/gazebo")
    assert worker_node.runs(JobType.SIMULATION, gazebo, {}, {})
    assert not replace(worker_node, stale_components=frozenset({"simulation_layer/gazebo"})).runs(JobType.SIMULATION, gazebo, {}, {})
    assert replace(worker_node, stale_components=frozenset({"simulation_layer/gazebo"})).runs(JobType.SCENE_GENERATION, ("scene_generation",), {}, {}), "the other components still work"
    assert not replace(worker_node, record=replace(worker_node.record, components=("scene_generation",))).runs(JobType.SIMULATION, gazebo, {}, {})


def test_a_stop_condition_drains_the_campaign(harness):
    campaign = create_campaign(harness.stores, config_dict(quota=3, failure_budget=0, policy={"stop": {"max_cases": 2}}))
    paused = harness.drive(campaign.campaign_id)
    assert (paused.desired_state, paused.actual_state, paused.state_reason) == (CampaignDesiredState.DRAINING, CampaignActualState.PAUSED, "drained")
    assert len(_roots(harness, campaign)) == 2, "a format 1 FEC's cases are its root tasks"
    (note,) = harness.stores.campaigns.list_events(campaign.campaign_id, kinds=[CampaignEventKind.NOTE])
    assert "max_cases" in note.detail["stop_condition"]


def test_the_engine_tells_which_campaigns_each_committed_transaction_changed(harness):
    heard = []
    harness.engine.on_change = heard.append
    running = create_campaign(harness.stores, config_dict(classes=(CLASS_A,), quota=1))
    waiting = create_campaign(harness.stores, config_dict(classes=(CLASS_B,), quota=1), CampaignDesiredState.PAUSED)
    harness.tick()
    # The start appends engine_started to both; the tick then starts the running one and its first task
    assert heard == [{running.campaign_id, waiting.campaign_id}, {running.campaign_id}]

    heard.clear()
    harness.settle()
    assert heard == []  # nothing happened, nothing to tell
    harness.executor.run()
    harness.tick()
    assert heard and all(changed == {running.campaign_id} for changed in heard)


def test_a_failing_change_listener_does_not_stop_the_engine(harness):
    def broken(_campaign_ids):
        raise RuntimeError("the listener is broken")

    harness.engine.on_change = broken
    campaign = create_campaign(harness.stores, config_dict(classes=(CLASS_A,), quota=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED


def test_from_format_4_on_max_tasks_drains_the_campaign_after_that_many_tasks_of_the_first_step(harness):
    campaign = create_campaign(harness.stores, format4_dict(replicas=3, budget=0, policy={"seed": 7, "stop": {"max_tasks": 2}}))
    paused = harness.drive(campaign.campaign_id)
    assert (paused.desired_state, paused.actual_state, paused.state_reason) == (CampaignDesiredState.DRAINING, CampaignActualState.PAUSED, "drained")
    roots = _roots(harness, campaign)
    assert len(roots) == 2, "max_tasks counts the root tasks"
    assert all(len(_chain(harness, root)) == 3 for root in roots), "their later tasks still run"
    (note,) = harness.stores.campaigns.list_events(campaign.campaign_id, kinds=[CampaignEventKind.NOTE])
    assert note.detail["stop_condition"] == "2 tasks of the first step started (max_tasks)"

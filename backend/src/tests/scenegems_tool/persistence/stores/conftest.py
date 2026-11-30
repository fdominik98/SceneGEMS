from dataclasses import dataclass
from typing import Dict, Optional, Tuple

import pytest

from scenegems_tool.persistence.schema import MonitorImplementation, PipelineStage, StepKind, TaskState, TaskStep, TrajectoryGeneratorImplementation, VerdictState
from scenegems_tool.persistence.stores import AssuranceStores, JobStore, NewRunRecord, NewTask, NewVerdict, RunRecord, TaskRecord, WorkerNodeStore
from tests.scenegems_tool.persistence.stores.builders import CONFIG_HASH, ManualClock, make_class_spec, sha256_of


@pytest.fixture
def clock() -> ManualClock:
    return ManualClock()


@pytest.fixture
def worker_node_store(session_factory, clock) -> WorkerNodeStore:
    return WorkerNodeStore(session_factory, clock)


@pytest.fixture
def job_store(session_factory, clock) -> JobStore:
    return JobStore(session_factory, clock)


@pytest.fixture
def stores(session_factory, clock) -> AssuranceStores:
    return AssuranceStores.create(session_factory, clock)


CLASS_A = "2vessel_0obstacle_scenarios/fec0"
CLASS_B = "3vessel_1obstacle_scenarios/fec5"


@pytest.fixture
def campaign(stores):
    """A campaign of two classes: A with 3 replicas, B with 2."""
    return stores.campaigns.create_campaign(
        "lab campaign",
        {"name": "lab campaign"},
        CONFIG_HASH,
        [make_class_spec(CLASS_A, replicas=3), make_class_spec(CLASS_B, replicas=2, vessels=3, obstacles=1)],
        pinned_fingerprints={"scenegems-simulation": "fp-execution"},
    )


SCENE_0, SCENE_1, TRAJECTORY_DATA_0, TRAJECTORY_DATA_1 = sha256_of("scene 0"), sha256_of("scene 1"), sha256_of("trajectory data 0"), sha256_of("trajectory data 1")
STATE_LOG_0, STATE_LOG_1 = sha256_of("state log 0"), sha256_of("state log 1")
TRAJECTORY_FAILURES = ("OS_0 - TS_1: rule_13", "OS_0 - TS_2: rule_13", "OS_0 - TS_1: rule_16")
TRAJECTORY_OUTCOMES = {"OS_0 - TS_1": {"rule_13": {"failed": 40.0}, "rule_16": {"failed": 12.0}}, "OS_0 - TS_2": {"rule_13": {"failed": 30.0}}}
SCENE, TRAJECTORIES, SIMULATION = TaskStep.SCENE_GENERATION, TaskStep.TRAJECTORY_GENERATION, TaskStep.SIMULATION
FIRST_STAGES = {
    TaskStep.DESIGN_SPACE_EXPLORATION: PipelineStage.EXPLORE_DESIGN_SPACE,
    SCENE: PipelineStage.GENERATE_SCENE,
    TRAJECTORIES: PipelineStage.GENERATE_TRAJECTORIES,
    SIMULATION: PipelineStage.SIMULATE,
}


def new_root(class_id: str = CLASS_A, replica: int = 0, seed: int = 0, step: TaskStep = SCENE, **fields) -> NewTask:
    """A root task of a class (scene generation by default); a simulation has run 0 and an exploration scope 0 unless given."""
    if step == SIMULATION:
        fields.setdefault("run_index", 0)
    if step == TaskStep.DESIGN_SPACE_EXPLORATION:
        fields.setdefault("scope_index", 0)
    fields.setdefault("stage", FIRST_STAGES[step])
    return NewTask(class_id=class_id, step=step, replica_index=replica, seed=seed, **fields)


def new_child(parent: TaskRecord, step: TaskStep, replica: int = 0, run_index: Optional[int] = None, seed: Optional[int] = None) -> NewTask:
    """A child of the parent: a replica of the next step (and run, for the simulation)."""
    return NewTask(
        class_id=parent.class_id,
        step=step,
        replica_index=replica,
        seed=parent.seed if seed is None else seed,
        parent_id=parent.task_id,
        parent_path=parent.path,
        run_index=(run_index or 0) if step == SIMULATION else None,
        stage=FIRST_STAGES[step],
    )


@dataclass(frozen=True)
class StepOutputs:
    """A campaign with tasks of every step (see the step_outputs fixture)."""

    campaign_id: str
    a0: TaskRecord  # scene tasks
    a1: TaskRecord
    a2: TaskRecord
    b0: TaskRecord
    a0_trajectories: TaskRecord
    b0_trajectories: TaskRecord
    a0_run0: TaskRecord
    a0_run1: TaskRecord
    runs: Dict[Tuple[int, int], RunRecord]


def _run_record(task_id: int, run_index: int, repeat_index: int, state_log: Optional[str], complete: bool) -> NewRunRecord:
    return NewRunRecord(
        task_id=task_id,
        run_index=run_index,
        repeat_index=repeat_index,
        trajectory_generator=TrajectoryGeneratorImplementation.STRAIGHT,
        trajectories_complete=complete,
        stack={},
        environment={},
        seed=5,
        artifacts={} if state_log is None else {"state_log": state_log, "trajectories": TRAJECTORY_DATA_0},
    )


@pytest.fixture
def step_outputs(stores, campaign) -> StepOutputs:
    """Tasks of the campaign at every step, with outputs, verdicts and run records.

    Class A: scene task a0 (path 0) complete with scene SCENE_0 (verdict passed); its trajectory
    task (0/0) complete with TRAJECTORY_DATA_0, complete (verdict failed on rule_13 and rule_16);
    its simulation tasks of run 0 (0/0/0.0: run records of repeats 0 and 1 with state logs
    STATE_LOG_0 and STATE_LOG_1, the repeat incomplete; verdict failed) and run 1 (0/0/1.0: a run
    record without a state log; verdict passed). Scene task a1 (path 1) dropped with an invalid
    scene SCENE_1; a2 (path 2) is still generating its scene. Class B: scene task b0 complete with
    SCENE_0 (no verdict), its trajectory task dropped with incomplete trajectories
    TRAJECTORY_DATA_1. SCENE_0, TRAJECTORY_DATA_0 and STATE_LOG_0 have artifact records.
    """
    tasks = stores.tasks
    campaign_id = campaign.campaign_id
    a0, a1, a2 = tasks.create_tasks(campaign_id, [new_root(CLASS_A, index, seed=index) for index in range(3)])
    (b0,) = tasks.create_tasks(campaign_id, [new_root(CLASS_B, 0, seed=9)])
    a0 = tasks.move_task(a0.task_id, a0.version, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE, output_artifact=SCENE_0)
    a1 = tasks.move_task(a1.task_id, a1.version, state=TaskState.DROPPED, output_artifact=SCENE_1, reason="the scene generation found no valid scene")
    b0 = tasks.move_task(b0.task_id, b0.version, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE, output_artifact=SCENE_0)
    (a0t,) = tasks.create_tasks(campaign_id, [new_child(a0, TRAJECTORIES)])
    a0t = tasks.move_task(a0t.task_id, a0t.version, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE, output_artifact=TRAJECTORY_DATA_0, output_complete=True)
    (b0t,) = tasks.create_tasks(campaign_id, [new_child(b0, TRAJECTORIES)])
    b0t = tasks.move_task(b0t.task_id, b0t.version, state=TaskState.DROPPED, output_artifact=TRAJECTORY_DATA_1, output_complete=False, reason="the trajectory generator found no complete trajectories")
    run0, run1 = tasks.create_tasks(campaign_id, [new_child(a0t, SIMULATION, run_index=0), new_child(a0t, SIMULATION, run_index=1)])
    run0 = tasks.move_task(run0.task_id, run0.version, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE)
    run1 = tasks.move_task(run1.task_id, run1.version, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE)
    for artifact_hash, kind in ((SCENE_0, "scene"), (TRAJECTORY_DATA_0, "trajectory_data"), (STATE_LOG_0, "trajectories")):
        stores.artifacts.insert_if_absent(artifact_hash, kind, 100, "application/json")
    runs = {
        (0, 0): stores.results.add_run_record(_run_record(run0.task_id, 0, 0, STATE_LOG_0, True)),
        (0, 1): stores.results.add_run_record(_run_record(run0.task_id, 0, 1, STATE_LOG_1, False)),
        (1, 0): stores.results.add_run_record(_run_record(run1.task_id, 1, 0, None, True)),
    }
    post_hoc = MonitorImplementation.POST_HOC
    stores.results.add_verdict(NewVerdict(task_id=a0.task_id, run_index=0, state=VerdictState.PASSED, monitor=post_hoc, step=StepKind.SCENE))
    stores.results.add_verdict(
        NewVerdict(
            task_id=a0t.task_id,
            run_index=0,
            state=VerdictState.FAILED,
            monitor=post_hoc,
            rule_outcomes=TRAJECTORY_OUTCOMES,
            failed_rules=TRAJECTORY_FAILURES,
            first_failure_time_s=12.0,
            step=StepKind.TRAJECTORIES,
        )
    )
    stores.results.add_verdict(
        NewVerdict(task_id=run0.task_id, run_index=0, state=VerdictState.FAILED, monitor=post_hoc, failed_rules=("OS_0 - TS_1: rule_8",), run_record_id=runs[(0, 0)].run_record_id)
    )
    stores.results.add_verdict(NewVerdict(task_id=run1.task_id, run_index=1, state=VerdictState.PASSED, monitor=post_hoc, run_record_id=runs[(1, 0)].run_record_id))
    return StepOutputs(campaign_id, a0, a1, a2, b0, a0t, b0t, run0, run1, runs)

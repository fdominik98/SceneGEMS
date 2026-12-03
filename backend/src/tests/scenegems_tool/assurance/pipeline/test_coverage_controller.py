"""The coverage controller's rules, and a FEC's outcome under any completion order."""

import random
from dataclasses import replace
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

import pytest

from scenegems_tool.assurance.campaign.campaign_config import CampaignStep, QueueDepthCaps
from scenegems_tool.assurance.pipeline.coverage_controller import Backpressure, ClusterCaps, decide_fec, is_ready, plan_root_tasks
from scenegems_tool.assurance.pipeline.stage_graph import TaskSpec, task_step
from scenegems_tool.persistence.schema import CampaignClassState, PipelineStage, TaskState, TaskStep
from scenegems_tool.persistence.stores import ClassRecord, TaskRecord
from scenegems_tool.persistence.stores.campaign_records import task_path

NOW = datetime(2026, 10, 25, tzinfo=timezone.utc)
SCENE, TRAJECTORIES = CampaignStep.SCENE_GENERATION, CampaignStep.TRAJECTORY_GENERATION
STAGE_OF_STEP = {TaskStep.SCENE_GENERATION: PipelineStage.GENERATE_SCENE, TaskStep.TRAJECTORY_GENERATION: PipelineStage.GENERATE_TRAJECTORIES, TaskStep.SIMULATION: PipelineStage.SIMULATE}


def make_task(task_id: int, path: str, step: TaskStep = TaskStep.SCENE_GENERATION, state: TaskState = TaskState.ACTIVE, ready: bool = False, parent_id: Optional[int] = None) -> TaskRecord:
    stage = PipelineStage.VERDICT if ready or state == TaskState.COMPLETE else STAGE_OF_STEP[step]
    replica = int(path.split("/")[-1].split(".")[-1])
    return TaskRecord(task_id, "campaign", "class", step, parent_id, path, replica, None, None, task_id, 1, stage, state, 1, None, None, {}, None, NOW, NOW, None if state == TaskState.ACTIVE else NOW)


def make_class(replicas: int = 3, state: CampaignClassState = CampaignClassState.OPEN, class_id: str = "class") -> ClassRecord:
    return ClassRecord("campaign", class_id, "0" * 64, 2, 0, replicas, 0, 0, 0, state, None, NOW, NOW, None)


def counts_of(tasks) -> Dict[TaskStep, Dict[TaskState, int]]:
    counts: Dict[TaskStep, Dict[TaskState, int]] = {}
    for task in tasks:
        counts.setdefault(task.step, {})
        counts[task.step][task.state] = counts[task.step].get(task.state, 0) + 1
    return counts


def decide(tasks, planned, roots_planned: int, roots_started: Optional[int] = None):
    ready = [task for task in tasks if is_ready(task)]
    started = roots_planned if roots_started is None else roots_started
    return decide_fec(ready, counts_of(tasks), planned, roots_planned, started)


# Decisions


def test_a_task_is_ready_while_active_at_the_verdict_stage():
    assert is_ready(make_task(1, "0", ready=True))
    assert not is_ready(make_task(1, "0")) and not is_ready(make_task(1, "0", state=TaskState.COMPLETE))


def test_ready_tasks_complete_at_once_a_parent_before_its_children():
    tasks = [make_task(1, "1", ready=True), make_task(2, "0/0", TaskStep.TRAJECTORY_GENERATION, ready=True, parent_id=3), make_task(3, "0", ready=True), make_task(4, "2")]
    decision = decide(tasks, {SCENE: 3, TRAJECTORIES: 3}, roots_planned=3)
    assert decision.complete == (3, 2, 1), "in path order, whatever the order they became ready in"
    assert decision.close is None and decision.reason is None, "a task is still active"


def test_a_fec_stays_open_while_a_root_has_not_started():
    tasks = [make_task(1, "0", state=TaskState.COMPLETE), make_task(2, "1", ready=True)]
    decision = decide(tasks, {SCENE: 3}, roots_planned=3, roots_started=2)
    assert decision.complete == (2,) and decision.close is None
    assert decide(tasks, {SCENE: 3}, roots_planned=3, roots_started=3).close is None, "the third root's task is planned but missing"


def test_a_fec_stays_open_while_a_task_is_active():
    tasks = [make_task(1, "0", state=TaskState.DROPPED), make_task(2, "1")]
    assert decide(tasks, {SCENE: 2}, roots_planned=2).close is None
    tasks = [make_task(1, "0", state=TaskState.COMPLETE), make_task(2, "0/0", TaskStep.TRAJECTORY_GENERATION, parent_id=1)]
    assert decide(tasks, {SCENE: 1, TRAJECTORIES: 1}, roots_planned=1).close is None, "a child still runs"


def test_a_fec_closes_complete_when_every_planned_task_of_every_step_completes():
    tasks = [make_task(1, "0", state=TaskState.COMPLETE), make_task(2, "1", state=TaskState.COMPLETE), make_task(3, "0/0", TaskStep.TRAJECTORY_GENERATION, ready=True, parent_id=1)]
    tasks.append(make_task(4, "1/0", TaskStep.TRAJECTORY_GENERATION, ready=True, parent_id=2))
    decision = decide(tasks, {SCENE: 2, TRAJECTORIES: 2}, roots_planned=2)
    assert decision.complete == (3, 4), "the ready tasks it completes now count as complete"
    assert (decision.close, decision.reason) == (CampaignClassState.COMPLETE, "all 4 planned tasks complete")


def test_a_fec_with_a_lost_task_closes_partial_and_names_what_was_not_reached():
    tasks = [make_task(1, "0", state=TaskState.COMPLETE), make_task(2, "1", state=TaskState.DROPPED), make_task(3, "0/0", TaskStep.TRAJECTORY_GENERATION, ready=True, parent_id=1)]
    decision = decide(tasks, {SCENE: 2, TRAJECTORIES: 2}, roots_planned=2)
    assert decision.complete == (3,) and decision.close == CampaignClassState.PARTIAL
    assert decision.reason == "2 of 4 planned tasks complete: scene generation 1 of 2, 1 lost; trajectory generation 1 of 2, 1 not reached"


def test_failed_and_cancelled_tasks_are_named_in_the_reason():
    tasks = [
        make_task(1, "0", state=TaskState.COMPLETE),
        make_task(2, "1", state=TaskState.FAILED),
        make_task(3, "0/0", TaskStep.TRAJECTORY_GENERATION, TaskState.CANCELLED, parent_id=1),
        make_task(4, "0/1", TaskStep.TRAJECTORY_GENERATION, TaskState.COMPLETE, parent_id=1),
    ]
    decision = decide(tasks, {SCENE: 2, TRAJECTORIES: 4}, roots_planned=2)
    assert decision.complete == () and decision.close == CampaignClassState.PARTIAL
    assert decision.reason == "2 of 6 planned tasks complete: scene generation 1 of 2, 1 lost; trajectory generation 1 of 4, 1 cancelled, 2 not reached"


def test_a_fec_whose_every_root_dropped_is_partial_with_none_complete():
    decision = decide([make_task(1, "0", state=TaskState.DROPPED)], {SCENE: 1, TRAJECTORIES: 1}, roots_planned=1)
    assert (decision.close, decision.reason) == (CampaignClassState.PARTIAL, "0 of 2 planned tasks complete: scene generation 0 of 1, 1 lost; trajectory generation 0 of 1, 1 not reached")


# Starting root tasks


def _roots(record: ClassRecord) -> List[TaskSpec]:
    return [TaskSpec(SCENE, replica) for replica in range(record.replicas)]


def test_root_tasks_go_round_robin_in_plan_order():
    classes = [make_class(replicas=1, class_id="a"), make_class(replicas=8, class_id="b")]
    assert plan_root_tasks(classes, _roots, {"b": 5}, room=3) == [("a", TaskSpec(SCENE, 0)), ("b", TaskSpec(SCENE, 5)), ("b", TaskSpec(SCENE, 6))]
    assert plan_root_tasks(classes, _roots, {"b": 5}, room=10) == [
        ("a", TaskSpec(SCENE, 0)),
        ("b", TaskSpec(SCENE, 5)),
        ("b", TaskSpec(SCENE, 6)),
        ("b", TaskSpec(SCENE, 7)),
    ], "no root beyond the plan"
    assert plan_root_tasks(classes[1:], _roots, {"b": 8}, room=10) == []
    assert plan_root_tasks(classes, _roots, {}, room=0) == []


def test_a_fec_starts_its_planned_roots_and_replaces_none():
    record = make_class(replicas=3)
    assert len(plan_root_tasks([record], _roots, {}, room=10)) == 3
    assert plan_root_tasks([replace(record, dropped_count=1, in_flight_count=2)], _roots, {"class": 3}, room=10) == [], "a lost task is not replaced"
    assert plan_root_tasks([record], _roots, {"class": 1}, room=10) == [("class", TaskSpec(SCENE, 1)), ("class", TaskSpec(SCENE, 2))]
    for state in (CampaignClassState.COMPLETE, CampaignClassState.PARTIAL):
        assert plan_root_tasks([make_class(state=state)], _roots, {}, room=10) == [], state


def test_an_item_class_runs_its_one_root_once():
    item = make_class(replicas=1, class_id="item/0")
    assert plan_root_tasks([item], _roots, {}, room=5) == [("item/0", TaskSpec(SCENE, 0))]
    assert plan_root_tasks([replace(item, dropped_count=1)], _roots, {"item/0": 1}, room=5) == []  # never a second run of the same item


def test_the_edge_case_generation_starts_a_root_per_scope_and_replica_in_its_order():
    edge_case_generation = make_class(replicas=2, class_id="edge_case_generation")

    def roots(record: ClassRecord) -> List[TaskSpec]:
        return [TaskSpec(CampaignStep.EDGE_CASE_GENERATION, replica, scope_index=scope) for scope in range(2) for replica in range(record.replicas)]

    planned = plan_root_tasks([edge_case_generation], roots, {"edge_case_generation": 1}, room=10)
    assert [(spec.scope_index, spec.replica_index) for _, spec in planned] == [(0, 1), (1, 0), (1, 1)]


def test_backpressure_holds_new_tasks_by_the_cap_of_their_first_stage_alone():
    caps = QueueDepthCaps(generate_scene=4, simulate=2)
    assert Backpressure(caps, {PipelineStage.GENERATE_SCENE: 1}).room_for_new_tasks() == 3
    assert Backpressure(caps, {PipelineStage.GENERATE_SCENE: 4}).room_for_new_tasks() == 0
    assert Backpressure(caps, {PipelineStage.GENERATE_SCENE: 6}).room_for_new_tasks() == 0, "never below zero, also when the cap fell below the queue"
    queued = {PipelineStage.GENERATE_TRAJECTORIES: 40, PipelineStage.SIMULATE: 69, PipelineStage.MONITOR: 50, PipelineStage.CALIBRATE: 9}
    assert Backpressure(caps, queued).room_for_new_tasks() == 4, "later stages with full queues leave no scene slot idle"


def test_a_cap_follows_the_slots_of_the_cluster_and_never_goes_below_the_configs():
    caps = QueueDepthCaps(generate_scene=16, generate_trajectories=16, simulate=32, monitor=32)
    cluster = ClusterCaps(caps, {PipelineStage.GENERATE_SCENE: 64, PipelineStage.GENERATE_TRAJECTORIES: 4, PipelineStage.MONITOR_SCENE: 48})
    assert cluster.cap(PipelineStage.GENERATE_SCENE) == 64, "more slots than the config's cap: a job for every slot"
    assert cluster.cap(PipelineStage.GENERATE_TRAJECTORIES) == 16, "fewer slots: the config's cap stays"
    assert cluster.cap(PipelineStage.SIMULATE) == 32, "no worker node offers the stage: the config's cap"
    assert (cluster.cap(PipelineStage.MONITOR_SCENE), cluster.cap(PipelineStage.MONITOR)) == (48, 32), "each monitor stage by its own slots"
    assert ClusterCaps(caps).cap(PipelineStage.GENERATE_SCENE) == 16


def test_the_edge_case_generation_cap_is_raised_to_the_slots_of_the_cluster_too():
    cluster = ClusterCaps(QueueDepthCaps(), {PipelineStage.GENERATE_EDGE_CASES: 8})
    assert cluster.cap(PipelineStage.GENERATE_EDGE_CASES) == 8, "edge case generations of several scopes run on several machines at once"
    assert Backpressure(cluster, {}, PipelineStage.GENERATE_EDGE_CASES).room_for_new_tasks() == 8
    assert Backpressure(cluster, {PipelineStage.GENERATE_EDGE_CASES: 6}, PipelineStage.GENERATE_EDGE_CASES).room_for_new_tasks() == 2
    alone = ClusterCaps(QueueDepthCaps())
    assert alone.cap(PipelineStage.GENERATE_EDGE_CASES) == 1, "without slots the config's cap of one"
    assert Backpressure(alone, {}, PipelineStage.GENERATE_EDGE_CASES).room_for_new_tasks() == 1


def test_backpressure_starts_a_task_for_every_free_slot_of_the_first_stage():
    caps = QueueDepthCaps(generate_scene=16, generate_trajectories=16)
    # A cluster with 64 scene slots: under the config's cap a tick started 16 tasks and left 48 slots without work
    assert Backpressure(caps, {}).room_for_new_tasks() == 16
    cluster = ClusterCaps(caps, {PipelineStage.GENERATE_SCENE: 64, PipelineStage.GENERATE_TRAJECTORIES: 64})
    assert Backpressure(cluster, {}).room_for_new_tasks() == 64
    assert Backpressure(cluster, {PipelineStage.GENERATE_SCENE: 60}).room_for_new_tasks() == 4
    # A later stage does not hold new tasks back, also with a job queued for each of its slots
    assert Backpressure(cluster, {PipelineStage.GENERATE_TRAJECTORIES: 64}).room_for_new_tasks() == 64


def test_the_edge_case_generation_and_the_other_stages_do_not_hold_each_other_back():
    caps = QueueDepthCaps(generate_scene=4, simulate=2)
    queued = {PipelineStage.GENERATE_EDGE_CASES: 1, PipelineStage.SIMULATE: 2}
    assert Backpressure(caps, queued, PipelineStage.GENERATE_EDGE_CASES).room_for_new_tasks() == 0, "an edge case generation task waits for the edge case generations alone"
    assert Backpressure(caps, queued).room_for_new_tasks() == 4, "a scene task waits for the scenes alone"
    assert Backpressure(caps, {PipelineStage.SIMULATE: 2}, PipelineStage.GENERATE_EDGE_CASES).room_for_new_tasks() == 1
    assert Backpressure(caps, {PipelineStage.GENERATE_EDGE_CASES: 1}).room_for_new_tasks() == 4


def test_backpressure_counts_new_tasks_at_the_first_stage():
    caps = QueueDepthCaps(generate_scene=16, simulate=3, monitor=2)
    assert Backpressure(caps, {PipelineStage.SIMULATE: 1}, PipelineStage.SIMULATE).room_for_new_tasks() == 2
    assert Backpressure(caps, {PipelineStage.GENERATE_TRAJECTORIES: 4}, PipelineStage.GENERATE_TRAJECTORIES).room_for_new_tasks() == 12
    assert Backpressure(caps, {PipelineStage.MONITOR_SCENE: 2}).room_for_new_tasks() == 16, "a monitor's queue holds no scene back"


# A FEC's outcome does not depend on the order its tasks finish in


def _run_fec(lost: Tuple[str, ...], replicas: int, children: int, rng: random.Random, room: int) -> tuple:
    """Plays a FEC of scene tasks (replicas roots) with children trajectory tasks each; the paths in lost drop, the others become ready, in a random order.

    A scene task spawns its children once its output exists (it is ready), as the task machine does.
    """
    record = make_class(replicas)
    planned = {SCENE: replicas, TRAJECTORIES: replicas * children}
    tasks: Dict[int, TaskRecord] = {}
    started = 0
    state = CampaignClassState.OPEN
    while state == CampaignClassState.OPEN:
        for _, spec in plan_root_tasks([record], _roots, {record.class_id: started}, room):
            tasks[len(tasks) + 1] = make_task(len(tasks) + 1, task_path(None, spec.replica_index))
            started += 1
        running = [task for task in tasks.values() if task.state == TaskState.ACTIVE and task.stage != PipelineStage.VERDICT]
        if running:
            task = rng.choice(running)
            if task.path in lost:
                tasks[task.task_id] = replace(task, state=TaskState.DROPPED)
            else:
                tasks[task.task_id] = replace(task, stage=PipelineStage.VERDICT)
                if task.step == TaskStep.SCENE_GENERATION:
                    for child in range(children):
                        tasks[len(tasks) + 1] = make_task(len(tasks) + 1, task_path(task.path, child), TaskStep.TRAJECTORY_GENERATION, parent_id=task.task_id)
        decision = decide(list(tasks.values()), planned, replicas, started)
        for task_id in decision.complete:
            tasks[task_id] = replace(tasks[task_id], state=TaskState.COMPLETE)
        if decision.close is not None:
            state = decision.close
        assert running or decision.close is not None or started < replicas, "the FEC stopped moving"
    assert started == replicas, "a FEC starts exactly its planned roots"
    assert not any(task.state == TaskState.ACTIVE for task in tasks.values()), "a FEC closes with no task active"
    return state, tuple(sorted(task.path for task in tasks.values() if task.state == TaskState.COMPLETE))


def _expected(lost: Tuple[str, ...], replicas: int, children: int) -> tuple:
    complete = [str(root) for root in range(replicas) if str(root) not in lost]
    complete += [task_path(root, child) for root in complete for child in range(children) if task_path(root, child) not in lost]
    total = replicas * (1 + children)
    return (CampaignClassState.COMPLETE if len(complete) == total else CampaignClassState.PARTIAL), tuple(sorted(complete))


@pytest.mark.parametrize(
    "lost, replicas, children",
    [
        ((), 3, 2),
        (("1",), 3, 2),
        (("0/1", "2/0"), 3, 2),
        (("0", "1", "2"), 3, 2),
        (("0",), 1, 1),
        (("4",), 2, 1),  # a loss beyond the plan never runs
        (("1", "0/0"), 2, 3),
    ],
)
def test_the_complete_tasks_do_not_depend_on_the_completion_order(lost, replicas, children):
    expected = _expected(lost, replicas, children)
    for seed in range(30):
        for room in (1, 2, 100):
            assert _run_fec(lost, replicas, children, random.Random(seed), room) == expected, (seed, room)


def test_the_task_step_of_each_planned_step_counts_it():
    assert [task_step(step) for step in (SCENE, TRAJECTORIES)] == [TaskStep.SCENE_GENERATION, TaskStep.TRAJECTORY_GENERATION]

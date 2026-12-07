"""The task store on Postgres: a tree of tasks per FEC, their counts, moves, filters, subtrees, the outputs of a step and the generated FECs."""

import pytest
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError

from scenegems_tool.persistence.database import transaction
from scenegems_tool.persistence.schema import CampaignClassRow, CampaignClassState, MonitorImplementation, PipelineStage, StepKind, TaskState, TaskStep, VerdictState
from scenegems_tool.persistence.stores import ClassCounts, ClassStateConflict, NewVerdict, TaskConflict, UnknownClass, UnknownTask
from scenegems_tool.persistence.stores.campaign_records import path_key, task_path
from scenegems_tool.persistence.stores.task_output_query import NO_VERDICT, RuleCondition, RuleFilter, TaskOutputFilter
from tests.scenegems_tool.persistence.stores.builders import make_class_spec, make_submission, sha256_of
from tests.scenegems_tool.persistence.stores.conftest import CLASS_A, CLASS_B, SCENE, SCENE_0, SIMULATION, STATE_LOG_0, TRAJECTORIES, TRAJECTORY_DATA_0, new_child, new_root

pytestmark = pytest.mark.postgres


def _counts(stores, campaign_id, class_id):
    found = stores.tasks.get_class(campaign_id, class_id)
    return ClassCounts(complete=found.complete_count, dropped=found.dropped_count, in_flight=found.in_flight_count)


def _roots(stores, campaign, class_id=CLASS_A, replicas=(0,)):
    return stores.tasks.create_tasks(campaign.campaign_id, [new_root(class_id, replica, seed=1000 + replica) for replica in replicas])


def _chain(stores, campaign):
    """A scene task, its trajectory task and the simulation task of its run 0, all active."""
    (scene,) = _roots(stores, campaign)
    (trajectories,) = stores.tasks.create_tasks(campaign.campaign_id, [new_child(scene, TRAJECTORIES)])
    (simulation,) = stores.tasks.create_tasks(campaign.campaign_id, [new_child(trajectories, SIMULATION)])
    return scene, trajectories, simulation


# Paths


def test_a_path_names_each_step_by_its_replica_and_its_run_or_scope():
    assert task_path(None, 2) == "2" and task_path("2", 1) == "2/1" and task_path("2/1", 3, 0) == "2/1/0.3"
    assert task_path(None, 1, 4) == "4.1", "an edge case generation task: scope 4, replica 1"
    assert path_key("2/1/0.3") == (2, 1, 0, 3) and path_key("10") > path_key("9"), "paths sort by number, not by text"


# Creating


def test_created_roots_are_active_and_counted_in_flight(stores, campaign):
    tasks = _roots(stores, campaign, replicas=(0, 1, 2))
    assert [(task.path, task.step, task.parent_id, task.seed, task.stage, task.state, task.version) for task in tasks] == [
        ("0", SCENE, None, 1000, PipelineStage.GENERATE_SCENE, TaskState.ACTIVE, 1),
        ("1", SCENE, None, 1001, PipelineStage.GENERATE_SCENE, TaskState.ACTIVE, 1),
        ("2", SCENE, None, 1002, PipelineStage.GENERATE_SCENE, TaskState.ACTIVE, 1),
    ]
    assert all(task.is_root and task.root_replica == index for index, task in enumerate(tasks))
    assert _counts(stores, campaign.campaign_id, CLASS_A) == ClassCounts(in_flight=3)
    assert _counts(stores, campaign.campaign_id, CLASS_B) == ClassCounts()
    assert stores.tasks.get_task(tasks[1].task_id) == tasks[1]
    assert stores.tasks.find_task(campaign.campaign_id, CLASS_A, "2") == tasks[2]
    assert stores.tasks.find_task(campaign.campaign_id, CLASS_A, "3") is None
    assert stores.tasks.started_roots(campaign.campaign_id) == {CLASS_A: 3}


def test_a_child_extends_its_parents_path_and_counts_in_its_fec(stores, campaign):
    scene, trajectories, simulation = _chain(stores, campaign)
    (replica,) = stores.tasks.create_tasks(campaign.campaign_id, [new_child(scene, TRAJECTORIES, replica=1, seed=scene.seed + 100)])
    assert (trajectories.path, replica.path, simulation.path) == ("0/0", "0/1", "0/0/0.0")
    assert (trajectories.parent_id, simulation.parent_id, simulation.run_index) == (scene.task_id, trajectories.task_id, 0)
    assert (simulation.root_replica, replica.replica_index, replica.seed) == (0, 1, scene.seed + 100)
    assert _counts(stores, campaign.campaign_id, CLASS_A) == ClassCounts(in_flight=4), "a FEC counts the tasks of every step"
    assert stores.tasks.started_roots(campaign.campaign_id) == {CLASS_A: 1}, "only roots are started roots"


def test_tasks_created_together_count_in_each_of_their_fecs(stores, campaign):
    campaign_id = campaign.campaign_id
    created = stores.tasks.create_tasks(campaign_id, [new_root(CLASS_A, 0, seed=1), new_root(CLASS_B, 0, seed=2), new_root(CLASS_A, 1, seed=3)])
    assert [(task.class_id, task.path) for task in created] == [(CLASS_A, "0"), (CLASS_B, "0"), (CLASS_A, "1")], "in the order they were given"
    assert _counts(stores, campaign_id, CLASS_A) == ClassCounts(in_flight=2)
    assert _counts(stores, campaign_id, CLASS_B) == ClassCounts(in_flight=1)
    assert stores.tasks.recount_classes(campaign_id) == [], "the counts are those of the tasks"


def test_a_path_is_taken_once_per_fec(stores, campaign):
    _roots(stores, campaign)
    _roots(stores, campaign, CLASS_B)
    with pytest.raises(IntegrityError):
        _roots(stores, campaign)
    assert _counts(stores, campaign.campaign_id, CLASS_A) == ClassCounts(in_flight=1)


def test_tasks_only_in_open_classes_of_the_campaign(stores, campaign):
    with pytest.raises(UnknownClass):
        _roots(stores, campaign, "6vessel_0obstacle_scenarios/fec1")
    stores.tasks.set_class_state(campaign.campaign_id, CLASS_B, CampaignClassState.ABANDONED, reason="the campaign was stopped")
    with pytest.raises(ClassStateConflict):
        _roots(stores, campaign, CLASS_B)


def test_a_root_keeps_the_input_of_its_step(stores, campaign):
    source = {"campaign_id": "c-0", "task_id": 4, "step": "scene_generation"}
    (task,) = stores.tasks.create_tasks(campaign.campaign_id, [new_root(CLASS_A, 0, seed=1, step=TRAJECTORIES, input_artifact=sha256_of("scene"), input_source=source)])
    assert (task.stage, task.input_artifact, task.input_source) == (PipelineStage.GENERATE_TRAJECTORIES, sha256_of("scene"), source)
    assert stores.tasks.get_task(task.task_id) == task
    (plain,) = _roots(stores, campaign, CLASS_B)
    assert (plain.input_artifact, plain.input_source) == (None, None)
    with pytest.raises(ValueError):
        stores.tasks.create_tasks(campaign.campaign_id, [new_root(CLASS_A, 1, input_artifact="not a hash")])


# Moving


def test_moving_a_task_through_its_stages(stores, campaign, clock):
    (task,) = _roots(stores, campaign)
    clock.advance(3)
    moved = stores.tasks.move_task(task.task_id, task.version, stage=PipelineStage.MONITOR_SCENE, output_artifact=SCENE_0, progress={"steps": {"generate_scene": "ok"}})
    assert (moved.stage, moved.state, moved.version, moved.output_artifact, moved.progress, moved.updated_at) == (
        PipelineStage.MONITOR_SCENE,
        TaskState.ACTIVE,
        2,
        SCENE_0,
        {"steps": {"generate_scene": "ok"}},
        clock.now,
    )
    done = stores.tasks.move_task(task.task_id, moved.version, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE)
    assert (done.state, done.finished_at, done.output_artifact) == (TaskState.COMPLETE, clock.now, SCENE_0), "fields left out keep their value"
    assert _counts(stores, campaign.campaign_id, CLASS_A) == ClassCounts(complete=1)


def test_a_stale_version_or_an_unexpected_stage_is_a_conflict(stores, campaign):
    (task,) = _roots(stores, campaign)
    moved = stores.tasks.move_task(task.task_id, task.version, stage=PipelineStage.MONITOR_SCENE)
    with pytest.raises(TaskConflict) as conflict:
        stores.tasks.move_task(task.task_id, task.version, stage=PipelineStage.VERDICT)
    assert conflict.value.current == moved
    with pytest.raises(TaskConflict):
        stores.tasks.move_task(task.task_id, moved.version, stage=PipelineStage.VERDICT, expected_stage=PipelineStage.GENERATE_SCENE)
    with pytest.raises(TaskConflict):
        stores.tasks.move_task(task.task_id, moved.version, state=TaskState.COMPLETE, expected_state=TaskState.DROPPED)
    assert stores.tasks.get_task(task.task_id) == moved
    with pytest.raises(UnknownTask):
        stores.tasks.move_task(10_000, 1)


def test_a_final_task_keeps_its_state_but_may_lose_its_output(stores, campaign):
    (task,) = _roots(stores, campaign)
    dropped = stores.tasks.move_task(task.task_id, task.version, state=TaskState.DROPPED, output_artifact=SCENE_0, reason="invalid scene")
    with pytest.raises(TaskConflict):
        stores.tasks.move_task(task.task_id, dropped.version, state=TaskState.ACTIVE)
    cleared = stores.tasks.move_task(task.task_id, dropped.version, output_artifact=None)
    assert (cleared.state, cleared.output_artifact, cleared.reason) == (TaskState.DROPPED, None, "invalid scene")


def test_outputs_must_be_sha256_hex(stores, campaign):
    (task,) = _roots(stores, campaign)
    with pytest.raises(ValueError):
        stores.tasks.move_task(task.task_id, task.version, output_artifact="ABC")


@pytest.mark.parametrize(
    "final, counts",
    [
        (TaskState.COMPLETE, ClassCounts(complete=1, in_flight=1)),
        (TaskState.DROPPED, ClassCounts(dropped=1, in_flight=1)),
        (TaskState.FAILED, ClassCounts(dropped=1, in_flight=1)),
        (TaskState.CANCELLED, ClassCounts(in_flight=1)),
    ],
)
def test_counts_follow_the_task_states(stores, campaign, final, counts):
    first, _ = _roots(stores, campaign, replicas=(0, 1))
    stores.tasks.move_task(first.task_id, first.version, state=final)
    assert _counts(stores, campaign.campaign_id, CLASS_A) == counts
    assert stores.tasks.class_counts_from_tasks(campaign.campaign_id)[CLASS_A] == counts


def test_several_moves_commit_together(stores, campaign):
    first, second = _roots(stores, campaign, replicas=(0, 1))
    with pytest.raises(TaskConflict):
        with stores.transaction() as session:
            stores.tasks.move_task(first.task_id, first.version, state=TaskState.COMPLETE, session=session)
            stores.tasks.move_task(second.task_id, second.version + 1, state=TaskState.COMPLETE, session=session)
    assert stores.tasks.get_task(first.task_id).state == TaskState.ACTIVE
    assert _counts(stores, campaign.campaign_id, CLASS_A) == ClassCounts(in_flight=2)


def test_recount_repairs_counts_that_drifted(stores, campaign, session_factory):
    _chain(stores, campaign)
    with transaction(session_factory) as session:
        session.execute(update(CampaignClassRow).where(CampaignClassRow.class_id == CLASS_A).values(in_flight_count=7, complete_count=1))
    (corrected,) = stores.tasks.recount_classes(campaign.campaign_id)
    assert (corrected.class_id, corrected.in_flight_count, corrected.complete_count) == (CLASS_A, 3, 0)
    assert stores.tasks.recount_classes(campaign.campaign_id) == []


# Classes


def test_class_states(stores, campaign, clock):
    clock.advance(9)
    closed = stores.tasks.set_class_state(campaign.campaign_id, CLASS_A, CampaignClassState.COMPLETE, expected=CampaignClassState.OPEN)
    assert (closed.state, closed.finished_at) == (CampaignClassState.COMPLETE, clock.now)
    assert stores.tasks.set_class_state(campaign.campaign_id, CLASS_A, CampaignClassState.COMPLETE) == closed
    with pytest.raises(ClassStateConflict):
        stores.tasks.set_class_state(campaign.campaign_id, CLASS_A, CampaignClassState.ABANDONED)
    with pytest.raises(ClassStateConflict):
        stores.tasks.set_class_state(campaign.campaign_id, CLASS_B, CampaignClassState.COMPLETE, expected=CampaignClassState.ABANDONED)
    assert [record.class_id for record in stores.tasks.list_classes(campaign.campaign_id, [CampaignClassState.OPEN])] == [CLASS_B]


def test_a_class_closes_partial_with_its_reason(stores, campaign):
    reason = "1 of 3 planned tasks complete: scene generation 1 of 3, 2 lost"
    stores.tasks.set_class_state(campaign.campaign_id, CLASS_A, CampaignClassState.PARTIAL, reason=reason)
    record = stores.tasks.get_class(campaign.campaign_id, CLASS_A)
    assert (record.state, record.state_reason, record.replicas) == (CampaignClassState.PARTIAL, reason, 3) and record.finished_at is not None


def test_added_classes_are_open_take_tasks_and_keep_their_finders(stores, campaign):
    found_by = [{"task_id": 1, "path": "0.0", "scope_index": 0, "replica_index": 0, "index": 2}]
    spec = make_class_spec("generated/00000", replicas=2)
    (added,) = stores.tasks.add_classes(campaign.campaign_id, [type(spec)(**{**spec.__dict__, "found_by": found_by})])
    assert (added.class_id, added.state, added.replicas, list(added.found_by)) == ("generated/00000", CampaignClassState.OPEN, 2, found_by)
    assert stores.tasks.get_class(campaign.campaign_id, CLASS_A).found_by is None
    _roots(stores, campaign, "generated/00000", replicas=(0, 1))
    assert _counts(stores, campaign.campaign_id, "generated/00000") == ClassCounts(in_flight=2)


def test_classes_added_closed_are_complete_at_once_and_take_no_task(stores, campaign):
    (added,) = stores.tasks.add_classes(campaign.campaign_id, [make_class_spec("generated/00000")], closed_reason="the campaign runs no step after the edge case generation")
    assert (added.state, added.state_reason) == (CampaignClassState.COMPLETE, "the campaign runs no step after the edge case generation") and added.finished_at is not None
    with pytest.raises(ClassStateConflict):
        _roots(stores, campaign, "generated/00000")


# Listing and counting


def test_tasks_are_listed_by_class_step_and_path_and_filtered(stores, step_outputs):
    listed = lambda **filters: [(task.class_id, task.path) for task in stores.tasks.list_tasks(step_outputs.campaign_id, **filters)]  # noqa: E731
    assert listed() == [(CLASS_A, "0"), (CLASS_A, "1"), (CLASS_A, "2"), (CLASS_A, "0/0"), (CLASS_A, "0/0/0.0"), (CLASS_A, "0/0/1.0"), (CLASS_B, "0"), (CLASS_B, "0/0")]
    assert listed(class_id=CLASS_A, states=[TaskState.ACTIVE]) == [(CLASS_A, "2")]
    assert listed(steps=[SIMULATION]) == [(CLASS_A, "0/0/0.0"), (CLASS_A, "0/0/1.0")]
    assert listed(stages=[PipelineStage.GENERATE_SCENE]) == [(CLASS_A, "1"), (CLASS_A, "2")], "the dropped scene task stayed at its stage"
    assert listed(parent_id=None) == [(CLASS_A, "0"), (CLASS_A, "1"), (CLASS_A, "2"), (CLASS_B, "0")], "None: the roots"
    assert listed(parent_id=step_outputs.a0_trajectories.task_id) == [(CLASS_A, "0/0/0.0"), (CLASS_A, "0/0/1.0")]
    assert listed(limit=2, offset=1) == [(CLASS_A, "1"), (CLASS_A, "2")]


def test_count_tasks_takes_the_filters_of_list_tasks(stores, step_outputs):
    campaign_id = step_outputs.campaign_id
    filters = [
        {},
        {"class_id": CLASS_A},
        {"class_id": CLASS_A, "states": [TaskState.ACTIVE]},
        {"states": [TaskState.COMPLETE, TaskState.DROPPED]},
        {"stages": [PipelineStage.VERDICT]},
        {"steps": [TRAJECTORIES]},
        {"parent_id": None},
        {"parent_id": step_outputs.a0.task_id},
        {"states": [TaskState.FAILED]},
    ]
    for keywords in filters:
        states = keywords.pop("states", None)
        counted = stores.tasks.count_tasks(campaign_id, states, **keywords)
        assert counted == len(stores.tasks.list_tasks(campaign_id, states=states, **keywords)), keywords
    assert stores.tasks.count_tasks(campaign_id) == 8 and len(stores.tasks.list_tasks(campaign_id, limit=1)) == 1, "a page does not change the count"


def test_step_counts_give_each_fecs_tasks_by_step_and_state(stores, step_outputs):
    counts = stores.tasks.step_counts(step_outputs.campaign_id)
    assert counts[CLASS_A] == {SCENE: {TaskState.COMPLETE: 1, TaskState.DROPPED: 1, TaskState.ACTIVE: 1}, TRAJECTORIES: {TaskState.COMPLETE: 1}, SIMULATION: {TaskState.COMPLETE: 2}}
    assert counts[CLASS_B] == {SCENE: {TaskState.COMPLETE: 1}, TRAJECTORIES: {TaskState.DROPPED: 1}}


def test_step_counts_and_started_roots_of_one_fec_leave_the_others_out(stores, step_outputs):
    campaign_id = step_outputs.campaign_id
    every = stores.tasks.step_counts(campaign_id)
    assert stores.tasks.step_counts(campaign_id, class_id=CLASS_A) == {CLASS_A: every[CLASS_A]}
    assert stores.tasks.step_counts(campaign_id, class_id=CLASS_B) == {CLASS_B: every[CLASS_B]}
    assert stores.tasks.started_roots(campaign_id) == {CLASS_A: 3, CLASS_B: 1}
    assert stores.tasks.started_roots(campaign_id, class_id=CLASS_A) == {CLASS_A: 3}
    assert stores.tasks.started_roots(campaign_id, class_id=CLASS_B) == {CLASS_B: 1}
    assert stores.tasks.step_counts(campaign_id, class_id="no such FEC") == {} and stores.tasks.started_roots(campaign_id, class_id="no such FEC") == {}


# The tree


def test_a_task_knows_its_ancestors_children_and_subtree(stores, step_outputs):
    run0 = step_outputs.a0_run0
    assert [task.path for task in stores.tasks.ancestors_of(run0)] == ["0", "0/0"], "root first"
    assert stores.tasks.ancestors_of(step_outputs.a0) == []
    assert [task.path for task in stores.tasks.children_of(step_outputs.a0_trajectories.task_id)] == ["0/0/0.0", "0/0/1.0"]
    assert stores.tasks.active_in_subtree(step_outputs.a0) == 0
    outcomes = stores.tasks.subtree_outcomes(step_outputs.a0)
    assert outcomes == [(TaskState.COMPLETE, VerdictState.FAILED), (TaskState.COMPLETE, VerdictState.FAILED), (TaskState.COMPLETE, VerdictState.PASSED)], "trajectories, run 0, run 1"


def test_an_active_descendant_is_counted_and_another_root_is_no_descendant(stores, campaign):
    scene, trajectories, simulation = _chain(stores, campaign)
    _roots(stores, campaign, replicas=(10,))  # path 10 starts with 1 but is no descendant of 1, nor of 0
    assert stores.tasks.active_in_subtree(scene) == 2 and stores.tasks.active_in_subtree(trajectories) == 1 and stores.tasks.active_in_subtree(simulation) == 0


# The outputs of a step


def _rows(outputs):
    return [(output.task.path, output.task.state, None if output.artifact is None else output.artifact.sha256, output.valid, output.complete, output.verdict_state) for output in outputs]


def test_scene_outputs_are_one_row_per_scene_task(stores, step_outputs):
    outputs = stores.tasks.list_task_outputs(step_outputs.campaign_id, SCENE, class_id=CLASS_A)
    assert _rows(outputs) == [
        ("0", TaskState.COMPLETE, SCENE_0, True, None, VerdictState.PASSED),
        ("1", TaskState.DROPPED, sha256_of("scene 1"), False, None, None),
        ("2", TaskState.ACTIVE, None, False, None, None),
    ]
    assert outputs[0].artifact.size_bytes == 100 and outputs[1].artifact.size_bytes is None, "the invalid scene has no artifact record"


def test_trajectory_outputs_point_at_the_trajectories(stores, step_outputs):
    outputs = stores.tasks.list_task_outputs(step_outputs.campaign_id, TRAJECTORIES)
    assert [(output.task.class_id, output.task.path, output.complete) for output in outputs] == [(CLASS_A, "0/0", True), (CLASS_B, "0/0", False)]
    assert outputs[0].artifact.sha256 == TRAJECTORY_DATA_0 and outputs[0].artifact.pointer == "/trajectories"
    assert outputs[0].verdict_state == VerdictState.FAILED and outputs[0].failed_rules[0] == "OS_0 - TS_1: rule_13"


def test_simulation_outputs_are_the_first_repeats_state_log_with_the_repeats_counted(stores, step_outputs):
    run0, run1 = stores.tasks.list_task_outputs(step_outputs.campaign_id, SIMULATION)
    assert (run0.task.task_id, run0.run_record_id, run0.repeats, run0.artifact.sha256, run0.valid, run0.complete) == (
        step_outputs.a0_run0.task_id,
        step_outputs.runs[(0, 0)].run_record_id,
        2,
        STATE_LOG_0,
        True,
        True,
    )
    assert (run1.run_record_id, run1.repeats, run1.artifact, run1.valid, run1.verdict_state) == (step_outputs.runs[(1, 0)].run_record_id, 1, None, False, VerdictState.PASSED)


def test_count_task_outputs_takes_the_filters_of_list_task_outputs(stores, step_outputs):
    campaign_id = step_outputs.campaign_id
    for step, states, class_id, parent in (
        (SCENE, None, None, None),
        (SCENE, [TaskState.ACTIVE, TaskState.DROPPED], None, None),
        (SCENE, None, CLASS_B, None),
        (TRAJECTORIES, None, None, step_outputs.b0.task_id),
        (SIMULATION, None, None, step_outputs.a0_trajectories.task_id),
        (SIMULATION, None, CLASS_B, None),
    ):
        keywords = {} if parent is None else {"parent_id": parent}
        listed = stores.tasks.list_task_outputs(campaign_id, step, states, class_id, **keywords)
        assert stores.tasks.count_task_outputs(campaign_id, step, states, class_id, **keywords) == len(listed), (step, states, class_id, parent)
    assert stores.tasks.count_task_outputs(campaign_id, SCENE) == 4
    assert stores.tasks.count_task_outputs(campaign_id, SCENE, [TaskState.ACTIVE, TaskState.DROPPED]) == 2
    assert stores.tasks.count_task_outputs(campaign_id, SCENE, class_id=CLASS_B) == 1
    assert stores.tasks.count_task_outputs(campaign_id, TRAJECTORIES, parent_id=step_outputs.b0.task_id) == 1
    assert stores.tasks.count_task_outputs(campaign_id, SIMULATION, parent_id=step_outputs.a0_trajectories.task_id) == 2
    assert stores.tasks.count_task_outputs(campaign_id, SIMULATION, class_id=CLASS_B) == 0
    assert len(stores.tasks.list_task_outputs(campaign_id, SCENE, limit=1, offset=1)) == 1


# Generated FECs


def test_the_generated_fecs_are_listed_in_index_order_with_their_artifact_and_finders(stores, campaign):
    texts = [b"OS(os).\nTS(ts1).\n", b"OS(os).\nTS(ts1).\nTS(ts2).\n"]
    specs = []
    for index, text in enumerate(texts):
        sha = sha256_of(text.decode("utf-8"))
        stores.artifacts.insert_if_absent(sha, "functional_scenario", len(text), "text/plain; charset=utf-8")
        spec = make_class_spec(f"generated/0.0/{index:05d}", replicas=1, vessels=2 + index)
        specs.append(type(spec)(**{**spec.__dict__, "content_hash": sha, "found_by": [{"task_id": 9, "path": "0.0", "scope_index": 0, "replica_index": 0, "index": index}]}))
    assert stores.tasks.list_generated_fecs(campaign.campaign_id) == [] and stores.tasks.count_generated_fecs(campaign.campaign_id) == 0
    stores.tasks.add_classes(campaign.campaign_id, specs)
    generated_fecs = stores.tasks.list_generated_fecs(campaign.campaign_id)
    assert [(entry.record.class_id, entry.record.vessel_count, entry.artifact.kind, entry.artifact.size_bytes) for entry in generated_fecs] == [
        ("generated/0.0/00000", 2, "functional_scenario", len(texts[0])),
        ("generated/0.0/00001", 3, "functional_scenario", len(texts[1])),
    ]
    assert [entry.found_by[0]["index"] for entry in generated_fecs] == [0, 1]
    assert stores.tasks.count_generated_fecs(campaign.campaign_id) == 2
    assert [entry.record.class_id for entry in stores.tasks.list_generated_fecs(campaign.campaign_id, limit=1, offset=1)] == ["generated/0.0/00001"]


def test_the_edge_case_generation_tasks_are_the_outputs_of_their_own_step_alone(stores, campaign):
    stores.tasks.add_classes(campaign.campaign_id, [make_class_spec("edge_case_generation", replicas=1, vessels=0)])
    (edge_case_generation,) = stores.tasks.create_tasks(campaign.campaign_id, [new_root("edge_case_generation", 0, step=TaskStep.EDGE_CASE_GENERATION)])
    assert edge_case_generation.path == "0.0" and edge_case_generation.scope_index == 0
    (row,) = stores.tasks.list_task_outputs(campaign.campaign_id, TaskStep.EDGE_CASE_GENERATION)
    assert (row.task.task_id, row.valid, row.artifact) == (edge_case_generation.task_id, False, None), "valid once complete"
    assert stores.tasks.list_task_outputs(campaign.campaign_id, SCENE) == []


# Tries, filters and sorts of a step's tasks (the routes' tests run them with jobs that ran)


def test_tasks_without_jobs_have_no_tries_and_no_runtime(stores, step_outputs):
    outputs = stores.tasks.list_task_outputs(step_outputs.campaign_id, SCENE)
    assert all((output.tries, output.last_try, output.retried, output.started_at, output.runtime_s) == (0, 0, False, None, None) for output in outputs)


def test_a_step_is_narrowed_by_monitor_result_run_and_sensitivity(stores, step_outputs):
    campaign_id = step_outputs.campaign_id

    def paths(step, **narrowed):
        listed = stores.tasks.list_task_outputs(campaign_id, step, narrowed=TaskOutputFilter(**narrowed))
        assert stores.tasks.count_task_outputs(campaign_id, step, narrowed=TaskOutputFilter(**narrowed)) == len(listed)
        return [(output.task.class_id, output.task.path) for output in listed]

    assert paths(SCENE, verdicts=[VerdictState.PASSED]) == [(CLASS_A, "0")]
    assert paths(SCENE, verdicts=[NO_VERDICT]) == [(CLASS_A, "1"), (CLASS_A, "2"), (CLASS_B, "0")]
    assert paths(SCENE, verdicts=[]) == []
    assert paths(SIMULATION, verdicts=[VerdictState.FAILED, VerdictState.PASSED]) == [(CLASS_A, "0/0/0.0"), (CLASS_A, "0/0/1.0")]
    assert paths(SIMULATION, run_index=1) == [(CLASS_A, "0/0/1.0")]
    assert paths(SIMULATION, sensitive=False) == [(CLASS_A, "0/0/0.0"), (CLASS_A, "0/0/1.0")] and paths(SIMULATION, sensitive=True) == []
    assert paths(SCENE, retried=True) == [] and len(paths(SCENE, retried=False)) == 4


def test_a_step_is_narrowed_to_the_tasks_that_failed_every_or_any_named_rule(stores, step_outputs):
    campaign_id = step_outputs.campaign_id
    # b0's scene: a failed rule without a relation, and a vessel's own rule under its self relation
    stores.results.add_verdict(
        NewVerdict(task_id=step_outputs.b0.task_id, run_index=0, state=VerdictState.FAILED, monitor=MonitorImplementation.POST_HOC, failed_rules=("rule_2", "os - os: rule_17"), step=StepKind.SCENE)
    )

    def paths(step, **narrowed):
        listed = stores.tasks.list_task_outputs(campaign_id, step, narrowed=TaskOutputFilter(**narrowed))
        assert stores.tasks.count_task_outputs(campaign_id, step, narrowed=TaskOutputFilter(**narrowed)) == len(listed)
        return [(output.task.class_id, output.task.path) for output in listed]

    trajectory, run0 = [(CLASS_A, "0/0")], [(CLASS_A, "0/0/0.0")]
    assert paths(TRAJECTORIES, failed_rules=["rule_13"]) == trajectory, "failed on two pairs, listed once"
    assert paths(TRAJECTORIES, failed_rules=["rule_13", "rule_16"]) == trajectory
    assert paths(TRAJECTORIES, failed_rules=["rule_13", "rule_8"]) == [], "every named rule by default"
    assert paths(TRAJECTORIES, failed_rules=["rule_13", "rule_8"], rule_match="any") == trajectory
    assert paths(TRAJECTORIES, failed_rules=["rule_8", "rule_9"], rule_match="any") == []
    assert paths(SIMULATION, failed_rules=["rule_8"]) == run0
    assert paths(SIMULATION, failed_rules=["OS_0 - TS_1: rule_8"]) == [], "a rule is named without its relation"
    assert paths(SIMULATION, failed_rules=["rule_8"], verdicts=[VerdictState.PASSED]) == []
    assert paths(SCENE, failed_rules=["rule_2"]) == [(CLASS_B, "0")], "the tasks without a verdict drop out"
    assert paths(SCENE, failed_rules=["rule_2", "rule_17"]) == [(CLASS_B, "0")]
    assert len(paths(SCENE, failed_rules=[])) == 4 and TaskOutputFilter(failed_rules=[]).is_empty and not TaskOutputFilter(failed_rules=["rule_2"]).is_empty


GIVE_WAY, SAFE_DISTANCE, COURSE_CHANGE = "Rule 16: Give-Way Vessel Takes Early and Substantial Action", "Rule 8(d): Passing at a Safe Distance", "Rule 8(b): Readily Apparent Course Change"


def _rule_filter(*conditions, match="all"):
    return TaskOutputFilter(rule_filter=RuleFilter(tuple(RuleCondition(**condition) for condition in conditions), match))


def test_a_step_is_narrowed_by_rule_outcome_of_vessel_and_scope(stores, campaign):
    campaign_id = campaign.campaign_id
    a0, a1, a2 = stores.tasks.create_tasks(campaign_id, [new_root(CLASS_A, index, seed=index) for index in range(3)])
    b0, b1 = stores.tasks.create_tasks(campaign_id, [new_root(CLASS_B, index, seed=index) for index in range(2)])
    post_hoc = MonitorImplementation.POST_HOC

    def verdict(task, failed, outcomes):
        state = VerdictState.FAILED if failed else VerdictState.PASSED
        stores.results.add_verdict(NewVerdict(task_id=task.task_id, run_index=0, state=state, monitor=post_hoc, failed_rules=tuple(failed), rule_outcomes=outcomes, step=StepKind.SCENE))

    # a0: only target ship ts1 failed (its give-way rule of the pair); the own ship passed its manoeuvre
    verdict(
        a0,
        [f"os - ts1: {GIVE_WAY} (ts1)"],
        {"os - ts1": {f"{GIVE_WAY} (ts1)": {"failed": 5.0}, f"{SAFE_DISTANCE} (os - ts1)": {"passed": 9.0}}, "os - os": {f"{COURSE_CHANGE} (os)": {"passed": 3.0}}},
    )
    # a1: the own ship failed its manoeuvre and passed its give-way rule
    verdict(a1, [f"os - os: {COURSE_CHANGE} (os)"], {"os - os": {f"{COURSE_CHANGE} (os)": {"passed": 1.0, "failed": 4.0}}, "os - ts1": {f"{GIVE_WAY} (os)": {"passed": 2.0}}})
    # a2: a rule of the encounter as a whole failed, which counts for both vessels
    verdict(a2, [f"os - ts2: {SAFE_DISTANCE} (os - ts2)"], {})
    # b0: passed, the own ship judged on its give-way rule; b1 has no verdict
    verdict(b0, [], {"os - ts1": {f"{GIVE_WAY} (os)": {"passed": 6.0}}})
    names = {a0.task_id: "a0", a1.task_id: "a1", a2.task_id: "a2", b0.task_id: "b0", b1.task_id: "b1"}

    def tasks(narrowed):
        listed = stores.tasks.list_task_outputs(campaign_id, SCENE, narrowed=narrowed)
        assert stores.tasks.count_task_outputs(campaign_id, SCENE, narrowed=narrowed) == len(listed)
        return {names[output.task.task_id] for output in listed}

    assert tasks(_rule_filter(dict(vessel="own_ship"))) == {"a1", "a2"}
    assert tasks(_rule_filter(dict(vessel="target_ship"))) == {"a0", "a2"}
    assert tasks(_rule_filter(dict(vessel="own_ship", outcome="not_failed"))) == {"a0", "b0"}, "judged tasks only"
    assert tasks(_rule_filter(dict(vessel="target_ship"), dict(vessel="own_ship", outcome="not_failed"))) == {"a0"}
    assert tasks(_rule_filter(dict(scope="pair"))) == {"a0", "a2"}
    assert tasks(_rule_filter(dict(scope="maneuver"))) == {"a1"}
    assert tasks(_rule_filter(dict(vessel="ts2"))) == {"a2"} and tasks(_rule_filter(dict(vessel="ts9"))) == set()
    assert tasks(_rule_filter(dict(rules=(GIVE_WAY,)))) == {"a0"}, "a rule is named without the vessel in brackets"
    assert tasks(_rule_filter(dict(rules=(f"{GIVE_WAY} (ts1)",)))) == set()
    assert tasks(_rule_filter(dict(vessel="own_ship", outcome="passed", rules=(GIVE_WAY,)))) == {"a1", "b0"}
    assert tasks(_rule_filter(dict(vessel="own_ship", outcome="passed", scope="maneuver"))) == {"a0"}, "a1 failed the manoeuvre it passed first"
    assert tasks(_rule_filter(dict(vessel="target_ship", outcome="passed", rules=(SAFE_DISTANCE,)))) == {"a0"}
    assert tasks(_rule_filter(dict(vessel="target_ship", outcome="passed"))) == set(), "ts1 failed in a0, the others judged no target"
    assert tasks(_rule_filter(dict(vessel="own_ship", scope="maneuver"), dict(vessel="ts2"), match="any")) == {"a1", "a2"}
    assert tasks(_rule_filter(dict(vessel="own_ship", scope="maneuver"), dict(vessel="ts2"))) == set()
    combined = TaskOutputFilter(verdicts=[VerdictState.FAILED], failed_rules=["Rule 8(b): Readily Apparent Course Change (os)"], rule_filter=RuleFilter((RuleCondition(vessel="own_ship"),)))
    assert tasks(combined) == {"a1"} and not _rule_filter(dict()).is_empty


def test_the_rule_filter_reads_older_names_and_rule_outcomes_of_any_shape(stores, step_outputs):
    campaign_id = step_outputs.campaign_id
    stores.results.add_verdict(
        NewVerdict(
            task_id=step_outputs.b0.task_id,
            run_index=0,
            state=VerdictState.FAILED,
            monitor=MonitorImplementation.POST_HOC,
            failed_rules=("rule_2",),
            rule_outcomes={"note": "no relations", "os - ts1": {"rule_13": "passed"}},
            step=StepKind.SCENE,
        )
    )

    def paths(step, *conditions):
        listed = stores.tasks.list_task_outputs(campaign_id, step, narrowed=_rule_filter(*conditions))
        return [(output.task.class_id, output.task.path) for output in listed]

    trajectory = [(CLASS_A, "0/0")]
    # "OS_0 - TS_1: rule_13" names no vessel in brackets, so it counts for both of the pair
    assert paths(TRAJECTORIES, dict(vessel="own_ship")) == trajectory and paths(TRAJECTORIES, dict(vessel="target_ship")) == trajectory
    assert paths(TRAJECTORIES, dict(vessel="TS_2")) == trajectory and paths(TRAJECTORIES, dict(vessel="own_ship", outcome="not_failed")) == []
    assert paths(SCENE, dict()) == [(CLASS_B, "0")] and paths(SCENE, dict(scope="pair")) == [], "a failed rule without a relation has no scope"
    assert paths(SCENE, dict(outcome="passed", rules=("rule_13",))) == [(CLASS_B, "0")]
    assert paths(SCENE, dict(outcome="passed", rules=("rule_99",))) == []


def test_a_step_is_sorted_by_monitor_result_with_the_path_as_the_tie_break(stores, step_outputs):
    campaign_id = step_outputs.campaign_id
    paths = lambda step, **order: [output.task.path for output in stores.tasks.list_task_outputs(campaign_id, step, class_id=CLASS_A, **order)]  # noqa: E731
    assert paths(SIMULATION, sort="monitor_result") == ["0/0/0.0", "0/0/1.0"] and paths(SIMULATION, sort="monitor_result", descending=True) == ["0/0/1.0", "0/0/0.0"]
    assert paths(SCENE, sort="monitor_result", descending=True) == ["0", "1", "2"], "the tasks without a verdict come last, in path order"
    assert paths(SCENE, sort="path", descending=True) == ["2", "1", "0"]
    assert paths(SCENE, sort="tries") == ["0", "1", "2"] == paths(SCENE, sort="runtime", descending=True), "all alike: the path decides"


def test_the_jobs_and_tries_of_tasks_are_read_from_their_pipeline_jobs(stores, step_outputs, job_store):
    campaign_id, a0, run0 = step_outputs.campaign_id, step_outputs.a0, step_outputs.a0_run0
    for key, task, stage, try_index in (("k-scene", a0, PipelineStage.GENERATE_SCENE, 0), ("k-scene:try:1", a0, PipelineStage.GENERATE_SCENE, 1), ("k-intent", run0, PipelineStage.SIMULATE, 0)):
        stores.pipeline.add_intent(campaign_id, task.task_id, stage, key, task.run_index, None, {"job_type": "scene_generation"}, try_index)
    first, second = (job_store.submit(make_submission(idempotency_key=key)).job.job_id for key in ("k-scene", "k-scene:try:1"))
    stores.pipeline.link_job("k-scene", first)
    stores.pipeline.link_job("k-scene:try:1", second)
    assert stores.tasks.job_ids_of_tasks([a0.task_id, run0.task_id, step_outputs.a1.task_id]) == {a0.task_id: [first, second], run0.task_id: [], step_outputs.a1.task_id: []}
    assert stores.tasks.job_ids_of_tasks([]) == {}
    (scene,) = [output for output in stores.tasks.list_task_outputs(campaign_id, SCENE) if output.task.task_id == a0.task_id]
    assert (scene.tries, scene.last_try, scene.retried, scene.runtime_s) == (2, 1, True, None), "no job of it started"
    assert [output.task.path for output in stores.tasks.list_task_outputs(campaign_id, SCENE, narrowed=TaskOutputFilter(retried=True))] == ["0"]
    findings = stores.results.findings(campaign_id, StepKind.SCENE)
    assert (findings.tries, findings.tasks_retried) == (2, 1)
    assert stores.results.findings(campaign_id, StepKind.TRAJECTORIES).tries == 0


def test_the_tasks_of_a_campaign_are_named_and_their_tries_read_together(stores, step_outputs):
    names = stores.tasks.task_names(step_outputs.campaign_id)
    assert len(names) == 8
    assert names[step_outputs.a0.task_id] == (CLASS_A, "0", SCENE) and names[step_outputs.a0_run1.task_id] == (CLASS_A, "0/0/1.0", SIMULATION)
    assert stores.tasks.task_names("no-such") == {}
    a0, run0 = step_outputs.a0, step_outputs.a0_run0
    for key, task, stage, try_index in (("e-run", run0, PipelineStage.SIMULATE, 0), ("e-scene", a0, PipelineStage.GENERATE_SCENE, 0), ("e-scene:try:1", a0, PipelineStage.GENERATE_SCENE, 1)):
        stores.pipeline.add_intent(step_outputs.campaign_id, task.task_id, stage, key, task.run_index, None, {"job_type": "x"}, try_index)
    tries = stores.pipeline.tries_of_tasks([run0.task_id, a0.task_id, step_outputs.a1.task_id])
    assert [(attempt.task_id, attempt.idempotency_key) for attempt in tries] == sorted([(a0.task_id, "e-scene"), (a0.task_id, "e-scene:try:1"), (run0.task_id, "e-run")])
    assert stores.pipeline.tries_of_tasks([]) == []

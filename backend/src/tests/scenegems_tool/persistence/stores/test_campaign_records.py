from datetime import datetime, timezone

import pytest

from scenegems_tool.persistence.schema import PipelineStage, TaskState, TaskStep
from scenegems_tool.persistence.stores import START_OF_EVENTS, CursorPosition, NewTask, TaskRecord, path_key, task_path
from scenegems_tool.persistence.stores.task_store import COUNT_COLUMN_OF_STATE, UNSET, ancestor_paths, explored_index


def test_cursor_positions_order_by_transaction_then_event():
    assert START_OF_EVENTS == CursorPosition(0, 0)
    assert CursorPosition(5, 100) < CursorPosition(6, 1) < CursorPosition(6, 2)
    assert max(CursorPosition(7, 1), CursorPosition(6, 900)) == CursorPosition(7, 1)


def test_every_task_state_but_cancelled_has_a_count():
    assert set(COUNT_COLUMN_OF_STATE) == set(TaskState) - {TaskState.CANCELLED}
    assert COUNT_COLUMN_OF_STATE[TaskState.FAILED] == COUNT_COLUMN_OF_STATE[TaskState.DROPPED] == "dropped_count"


def test_unset_is_distinct_from_none():
    assert UNSET is not None and repr(UNSET) == "UNSET"


# Paths


@pytest.mark.parametrize(
    "parent, replica, scope_or_run, path",
    [
        (None, 2, None, "2"),  # a scene root
        (None, 3, 1, "1.3"),  # an exploration root: scope 1, replica 3
        ("2", 1, None, "2/1"),  # trajectories of scene 2
        ("2/1", 3, 0, "2/1/0.3"),  # run 0, replica 3
    ],
)
def test_a_path_is_the_parents_and_the_tasks_own_segment(parent, replica, scope_or_run, path):
    assert task_path(parent, replica, scope_or_run) == path


def test_a_path_key_holds_the_numbers_of_the_path_in_order():
    assert path_key("2/1/0.3") == (2, 1, 0, 3)
    assert path_key("12") == (12,)
    # tasks sort by their key in tree order, not by the text of their path
    paths = ["10", "2/1", "2", "2/10", "2/1/0.3", "2/1/0.10", "1.0"]
    assert sorted(paths, key=path_key) == ["1.0", "2", "2/1", "2/1/0.3", "2/1/0.10", "2/10", "10"]
    assert sorted(paths) != sorted(paths, key=path_key)


def test_the_ancestors_of_a_path_are_its_prefixes_root_first():
    assert ancestor_paths("2/1/0.3") == ["2", "2/1"]
    assert ancestor_paths("2") == []


def test_the_index_of_an_explored_class():
    assert explored_index("explored/00012") == 12
    assert explored_index("explored/x") == 0


def test_a_new_task_computes_its_path_from_its_parent_and_its_scope_or_run():
    assert NewTask("fec", TaskStep.SCENE_GENERATION, 2, 7).path == "2"
    assert NewTask("exploration", TaskStep.DESIGN_SPACE_EXPLORATION, 1, 7, scope_index=3, stage=PipelineStage.EXPLORE_DESIGN_SPACE).path == "3.1"
    assert NewTask("fec", TaskStep.TRAJECTORY_GENERATION, 1, 7, parent_id=4, parent_path="2").path == "2/1"
    assert NewTask("fec", TaskStep.SIMULATION, 3, 7, parent_id=5, parent_path="2/1", run_index=0).path == "2/1/0.3"


def _record(path: str, parent_id=None) -> TaskRecord:
    now = datetime(2026, 11, 30, tzinfo=timezone.utc)
    return TaskRecord(
        task_id=1,
        campaign_id="c",
        class_id="fec",
        step=TaskStep.SIMULATION,
        parent_id=parent_id,
        path=path,
        replica_index=3,
        scope_index=None,
        run_index=0,
        seed=1,
        config_version=1,
        stage=PipelineStage.SIMULATE,
        state=TaskState.ACTIVE,
        version=1,
        output_artifact=None,
        output_complete=None,
        progress={},
        reason=None,
        created_at=now,
        updated_at=now,
        finished_at=None,
    )


def test_a_task_record_knows_its_root_replica_and_whether_it_is_a_root():
    run = _record("2/1/0.3", parent_id=5)
    assert (run.is_root, run.root_replica, run.path_key) == (False, 2, (2, 1, 0, 3))
    exploration = _record("1.4")
    assert (exploration.is_root, exploration.root_replica) == (True, 4)  # the replica, not the scope

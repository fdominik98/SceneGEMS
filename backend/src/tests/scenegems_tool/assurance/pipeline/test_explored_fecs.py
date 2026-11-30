"""The merge of the FECs a campaign's exploration tasks found: by content hash, numbered in scope, replica and index order, each with every task that found it."""

from scenegems_tool.assurance.pipeline.explored_fecs import ExplorationResult, ExploredFec, FoundFec, merge_explored

A, B, C = "a" * 64, "b" * 64, "c" * 64


def fec(sha256: str, index: int, vessels: int = 2, obstacles: int = 0) -> FoundFec:
    return FoundFec(sha256=sha256, vessel_count=vessels, obstacle_count=obstacles, index=index)


def result(task_id: int, scope_index: int, replica_index: int, *fecs: FoundFec) -> ExplorationResult:
    return ExplorationResult(task_id=task_id, path=f"{scope_index}.{replica_index}", scope_index=scope_index, replica_index=replica_index, fecs=tuple(fecs))


def finder(task_id: int, scope_index: int, replica_index: int, index: int) -> dict:
    return {"task_id": task_id, "path": f"{scope_index}.{replica_index}", "scope_index": scope_index, "replica_index": replica_index, "index": index}


def test_a_found_fec_reads_back_equal_from_its_json():
    found = fec(A, 3, 4, 1)
    assert FoundFec.from_json(found.to_json()) == found
    assert found.to_json() == {"sha256": A, "vessel_count": 4, "obstacle_count": 1, "index": 3}


def test_one_task_keeps_its_fecs_in_the_order_it_found_them():
    merged = merge_explored([result(5, 0, 0, fec(B, 1), fec(A, 0))])
    assert [(item.number, item.sha256) for item in merged] == [(0, A), (1, B)]
    assert merged[0].found_by == (finder(5, 0, 0, 0),)


def test_a_fec_two_tasks_found_is_one_class_with_both_finders():
    merged = merge_explored([result(7, 1, 0, fec(A, 0), fec(C, 1)), result(6, 0, 0, fec(B, 0), fec(A, 1))])
    assert [item.sha256 for item in merged] == [B, A, C], "scope 0 first, whatever order the tasks come in"
    shared = merged[1]
    assert shared == ExploredFec(number=1, sha256=A, vessel_count=2, obstacle_count=0, found_by=(finder(6, 0, 0, 1), finder(7, 1, 0, 0)))


def test_replicas_of_a_scope_are_numbered_before_the_next_scope():
    merged = merge_explored([result(3, 1, 0, fec(C, 0)), result(2, 0, 1, fec(B, 0)), result(1, 0, 0, fec(A, 0))])
    assert [item.sha256 for item in merged] == [A, B, C]
    assert [item.number for item in merged] == [0, 1, 2]


def test_a_fec_keeps_the_counts_of_its_first_finder():
    merged = merge_explored([result(1, 0, 0, fec(A, 0, 3, 1)), result(2, 1, 0, fec(A, 0, 9, 9))])
    assert [(item.vessel_count, item.obstacle_count) for item in merged] == [(3, 1)]


def test_no_result_or_only_empty_results_merge_to_nothing():
    assert merge_explored([]) == []
    assert merge_explored([result(1, 0, 0), result(2, 1, 0)]) == []

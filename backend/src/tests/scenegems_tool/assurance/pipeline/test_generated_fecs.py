"""The FECs an edge case generation task found: one each in index order, named by the task's scope and replica, with the task as its finder."""

from scenegems_tool.assurance.pipeline.generated_fecs import EdgeCaseGenerationResult, FoundFec, GeneratedFec, generated_fecs_of

A, B = "a" * 64, "b" * 64


def fec(sha256: str, index: int, vessels: int = 2, obstacles: int = 0) -> FoundFec:
    return FoundFec(sha256=sha256, vessel_count=vessels, obstacle_count=obstacles, index=index)


def result(task_id: int, scope_index: int, replica_index: int, *fecs: FoundFec) -> EdgeCaseGenerationResult:
    return EdgeCaseGenerationResult(task_id=task_id, path=f"{scope_index}.{replica_index}", scope_index=scope_index, replica_index=replica_index, fecs=tuple(fecs))


def finder(task_id: int, scope_index: int, replica_index: int, index: int) -> dict:
    return {"task_id": task_id, "path": f"{scope_index}.{replica_index}", "scope_index": scope_index, "replica_index": replica_index, "index": index}


def test_a_found_fec_reads_back_equal_from_its_json():
    found = fec(A, 3, 4, 1)
    assert FoundFec.from_json(found.to_json()) == found
    assert found.to_json() == {"sha256": A, "vessel_count": 4, "obstacle_count": 1, "index": 3}


def test_a_task_keeps_its_fecs_in_the_order_it_found_them():
    generated_fecs = generated_fecs_of(result(5, 2, 1, fec(B, 1, 3, 1), fec(A, 0)))
    assert generated_fecs == [
        GeneratedFec(scope_index=2, replica_index=1, index=0, sha256=A, vessel_count=2, obstacle_count=0, found_by=(finder(5, 2, 1, 0),)),
        GeneratedFec(scope_index=2, replica_index=1, index=1, sha256=B, vessel_count=3, obstacle_count=1, found_by=(finder(5, 2, 1, 1),)),
    ]


def test_a_fec_found_twice_stays_two_fecs():
    assert [(found.index, found.sha256) for found in generated_fecs_of(result(1, 0, 0, fec(A, 0), fec(A, 1)))] == [(0, A), (1, A)]


def test_a_task_that_found_nothing_has_no_fec():
    assert generated_fecs_of(result(1, 0, 0)) == []

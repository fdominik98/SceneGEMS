"""The export's ZIP stream, CSV chunks and rows, without a database."""

import csv
import io
import zipfile
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from scenegems_tool.cluster.control_node.api.campaign_export import (
    FEC_COLUMNS,
    RULE_OUTCOME_COLUMNS,
    TASK_COLUMNS,
    TRY_COLUMNS,
    Member,
    Spool,
    cell,
    csv_chunks,
    fec_row,
    output_file_name,
    paged,
    rule_outcome_rows,
    spooled_chunks,
    summary_text,
    task_row,
    try_rows,
    zip_stream,
)
from scenegems_tool.persistence.schema import (
    CampaignActualState,
    CampaignDesiredState,
    CampaignKind,
    CampaignOrigin,
    PipelineStage,
    StepKind,
    TaskState,
    TaskStep,
    TryOutcome,
    VerdictState,
)
from scenegems_tool.persistence.stores import CampaignRecord
from scenegems_tool.persistence.stores.job_executions import ExecutionOutcome, JobExecution

AT = datetime(2026, 11, 30, 9, 0, tzinfo=timezone.utc)


def read_csv(data: bytes):
    return list(csv.reader(io.StringIO(data.decode("utf-8"))))


# The ZIP stream


def test_the_stream_is_a_zip_whose_members_read_back():
    members = [Member("a.csv", [b"x,y\n", b"1,2\n"]), Member("outputs/fec/0/scene.json.gz", [b"\x1f\x8b", b"stored as it is"], stored=True), Member("empty.txt", [])]
    pieces = list(zip_stream(members, AT))
    assert len(pieces) > 1, "the archive comes piece by piece, not as one block"
    archive = zipfile.ZipFile(io.BytesIO(b"".join(pieces)))
    assert archive.namelist() == ["a.csv", "outputs/fec/0/scene.json.gz", "empty.txt"]
    assert archive.read("a.csv") == b"x,y\n1,2\n" and archive.read("empty.txt") == b""
    assert archive.read("outputs/fec/0/scene.json.gz") == b"\x1f\x8bstored as it is"
    assert archive.testzip() is None
    by_name = {info.filename: info for info in archive.infolist()}
    assert by_name["a.csv"].compress_type == zipfile.ZIP_DEFLATED and by_name["outputs/fec/0/scene.json.gz"].compress_type == zipfile.ZIP_STORED
    assert all(info.flag_bits & 0x08 for info in archive.infolist()), "written to a stream that cannot seek: every member has a data descriptor"
    assert by_name["a.csv"].date_time == (2026, 11, 30, 9, 0, 0)


def test_a_member_is_read_only_as_the_stream_reaches_it():
    read = []

    def chunks(name):
        read.append(name)
        yield name.encode("utf-8")

    stream = zip_stream([Member("first", chunks("first")), Member("second", chunks("second"))])
    next(stream)
    assert read == ["first"], "the second member's source is not touched before the first is written"
    list(stream)
    assert read == ["first", "second"]


def test_an_empty_archive_is_still_a_zip():
    assert zipfile.ZipFile(io.BytesIO(b"".join(zip_stream([])))).namelist() == []


# CSV chunks and pages


def test_a_csv_comes_as_its_header_then_a_chunk_per_page():
    chunks = list(csv_chunks(("a", "b"), [[[1, "x"], [2, 'say "hi", you']], [], [[3, ""]]]))
    assert len(chunks) == 3
    assert read_csv(b"".join(chunks)) == [["a", "b"], ["1", "x"], ["2", 'say "hi", you'], ["3", ""]]
    assert read_csv(b"".join(csv_chunks(("a",), []))) == [["a"]], "a list without rows is its header alone"


def test_pages_are_read_until_a_short_one():
    rows = list(range(7))
    calls = []

    def read(limit, offset):
        calls.append((limit, offset))
        return rows[offset : offset + limit]

    assert [list(page) for page in paged(read, 3)] == [[0, 1, 2], [3, 4, 5], [6]]
    assert calls == [(3, 0), (3, 3), (3, 6)]
    assert list(paged(lambda limit, offset: [], 3)) == []
    assert [list(page) for page in paged(lambda limit, offset: rows[offset : offset + limit][:6], 3)] == [[0, 1, 2], [3, 4, 5], [6]]


def test_a_spool_gives_its_rows_back_as_the_csv_file_once_every_row_is_in():
    for memory in (1 << 20, 8):  # in memory, and in a temporary file
        spool = Spool(("a", "b"), memory=memory)
        spool.add([[1, "x"], [2, 'say "hi", you']])
        spool.add(row for row in [[3, ""]])
        assert not spool.complete
        spool.finish()
        assert spool.complete
        data = b"".join(spooled_chunks(spool, lambda: [b"read from the stores"]))
        assert data == b"".join(csv_chunks(("a", "b"), [[[1, "x"], [2, 'say "hi", you']], [[3, ""]]])), "the file csv_chunks would write"
        assert not spool.complete, "closed once it is read"
    empty = Spool(("a",))
    empty.finish()
    assert read_csv(b"".join(spooled_chunks(empty, lambda: []))) == [["a"]], "without rows it is its header alone"


def test_a_spool_that_is_not_complete_is_passed_over_for_the_stores():
    waiting = Spool(("a",))
    waiting.add([[1]])
    assert b"".join(spooled_chunks(waiting, lambda: [b"read ", b"again"])) == b"read again", "its member is read before the rows are all in"
    waiting.close()
    closed = Spool(("a",))
    closed.close()
    closed.add([[2]])
    closed.finish()
    assert not closed.complete, "a closed spool took no rows, so it never is complete"
    assert b"".join(spooled_chunks(closed, lambda: [b"read again"])) == b"read again"
    closed.close()  # closing twice is harmless


def test_a_cell_is_empty_for_none_iso_for_a_time_and_the_wire_string_of_an_enum():
    assert (cell(None), cell(AT), cell(TaskState.DROPPED), cell(0), cell(False)) == ("", AT.isoformat(), "dropped", 0, False)


# Rows


def test_a_fec_row_has_the_counts_of_each_step_it_plans_and_none_for_the_others():
    coverage = {"planned": 4, "complete": 2, "lost": 1, "in_flight": 1, "cancelled": 0, "not_reached": 0}
    view = {
        "fec_id": "generated/00003",
        "state": "partial",
        "state_reason": "2 of 4 planned tasks complete",
        "content_hash": "ab" * 32,
        "vessel_count": 2,
        "obstacle_count": 0,
        "replicas": 2,
        "complete": 2,
        "dropped": 1,
        "in_flight": 1,
        "found_by": [{"task_id": 9, "path": "0.1"}],
        "steps": {"trajectory_generation": coverage},
    }
    row = dict(zip(FEC_COLUMNS, fec_row(view)))
    assert (row["fec_id"], row["state"], row["replicas"], row["found_by"]) == ("generated/00003", "partial", 2, '[{"path":"0.1","task_id":9}]')
    assert [row[f"trajectory_generation_{column}"] for column in ("planned", "complete", "lost", "in_flight", "cancelled", "not_reached")] == [4, 2, 1, 1, 0, 0]
    assert row["scene_generation_planned"] == "" and row["simulation_not_reached"] == ""
    assert dict(zip(FEC_COLUMNS, fec_row({**view, "found_by": None})))["found_by"] == ""


def _task(**fields):
    values = dict(task_id=7, class_id="class-a", step=TaskStep.SIMULATION, parent_id=6, path="2/0/0.1", replica_index=1, run_index=0, scope_index=None, seed=42, state=TaskState.COMPLETE, reason=None)
    return SimpleNamespace(**{**values, **fields})


def _output(task=None, **fields):
    values = dict(
        task=task or _task(),
        artifact=SimpleNamespace(sha256="cd" * 32),
        valid=True,
        complete=True,
        tries=2,
        retried=True,
        started_at=AT,
        finished_at=AT + timedelta(seconds=30),
        runtime_s=30.0,
        verdict_state=VerdictState.FAILED,
        failed_rules=("os - ts1: rule_14", "os - ts1: rule_16"),
        first_failure_time_s=12.5,
    )
    return SimpleNamespace(**{**values, **fields})


def test_a_task_row_names_the_task_its_tries_runtimes_output_and_monitor_result():
    row = dict(zip(TASK_COLUMNS, task_row(_output(), 300, 21.5)))
    assert (row["task_id"], row["step"], row["fec_id"], row["path"], row["parent_id"], row["replica_index"], row["run_index"], row["scope_index"]) == (
        7,
        "simulation",
        "class-a",
        "2/0/0.1",
        6,
        1,
        0,
        "",
    )
    assert (row["seed"], row["state"], row["reason"], row["tries"], row["retried"], row["timeout_s"]) == (42, "complete", "", 2, True, 300)
    assert (row["started_at"], row["runtime_s"], row["total_runtime_s"]) == (AT.isoformat(), 30.0, 21.5)
    assert (row["output"], row["output_valid"], row["output_complete"]) == ("cd" * 32, True, True)
    assert (row["monitor_result"], row["failed_rules"], row["first_failure_time_s"]) == ("failed", "os - ts1: rule_14;os - ts1: rule_16", 12.5)
    waiting = dict(zip(TASK_COLUMNS, task_row(_output(artifact=None, verdict_state=None, failed_rules=(), runtime_s=None, started_at=None, finished_at=None, first_failure_time_s=None), None, None)))
    assert (waiting["output"], waiting["monitor_result"], waiting["failed_rules"], waiting["runtime_s"], waiting["total_runtime_s"], waiting["timeout_s"]) == ("", "", "", "", "", "")


def _try(job_id, try_index=0, stage=PipelineStage.SIMULATE, outcome=None, reason=None):
    return SimpleNamespace(task_id=7, stage=stage, run_index=0, repeat_index=0, try_index=try_index, outcome=outcome, outcome_reason=reason, job_id=job_id)


def test_tries_are_one_row_per_execution_and_one_for_a_try_that_never_ran():
    lost = JobExecution("j1", 1, "m2", AT, AT + timedelta(seconds=4), ExecutionOutcome.EXPIRED, "the lease expired")
    again = JobExecution("j1", 2, "m3", AT + timedelta(seconds=10), AT + timedelta(seconds=19), ExecutionOutcome.FAILED, "crashed")
    done = JobExecution("j2", 1, "m3", AT + timedelta(seconds=30), AT + timedelta(seconds=41), ExecutionOutcome.SUCCEEDED, None)
    tries = [_try("j1", 0, outcome=TryOutcome.FAILED, reason="crashed"), _try("j2", 1, outcome=TryOutcome.SUCCEEDED), _try("j3", 0, PipelineStage.MONITOR), _try(None, 0, PipelineStage.CALIBRATE)]
    rows = [dict(zip(TRY_COLUMNS, row)) for row in try_rows(_output(), tries, {"j1": [lost, again], "j2": [done], "j3": []})]
    assert [(row["stage"], row["try_index"], row["job_id"], row["attempt"], row["outcome"], row["runtime_s"]) for row in rows] == [
        ("simulate", 0, "j1", 1, "expired", 4.0),
        ("simulate", 0, "j1", 2, "failed", 9.0),
        ("simulate", 1, "j2", 1, "succeeded", 11.0),
        ("monitor", 0, "j3", "", "", ""),
        ("calibrate", 0, "", "", "", ""),
    ]
    assert (rows[0]["task_id"], rows[0]["fec_id"], rows[0]["path"], rows[0]["step"]) == (7, "class-a", "2/0/0.1", "simulation")
    assert (rows[0]["try_outcome"], rows[0]["try_reason"], rows[0]["worker_node_id"], rows[0]["error"]) == ("failed", "crashed", "m2", "the lease expired")
    assert rows[2]["error"] == "" and rows[1]["started_at"] == (AT + timedelta(seconds=10)).isoformat()


def test_rule_outcomes_are_one_row_per_relation_rule_and_outcome():
    verdict = SimpleNamespace(
        verdict_id=3,
        task_id=7,
        class_id="class-a",
        path="2/0/0.1",
        step=StepKind.SIMULATION,
        run_index=0,
        rule_outcomes={"os - ts2": {"rule_13": {"failed": 30.0}}, "os - ts1": {"rule_16": {"failed": 12.0, "applies": 2.0}, "rule_13": "passed"}, "note": "no relations"},
    )
    rows = [dict(zip(RULE_OUTCOME_COLUMNS, row)) for row in rule_outcome_rows(verdict)]
    assert [(row["relation"], row["rule"], row["outcome"], row["time_s"]) for row in rows] == [
        ("note", "", '"no relations"', ""),
        ("os - ts1", "rule_13", '"passed"', ""),
        ("os - ts1", "rule_16", "applies", 2.0),
        ("os - ts1", "rule_16", "failed", 12.0),
        ("os - ts2", "rule_13", "failed", 30.0),
    ]
    assert (rows[0]["verdict_id"], rows[0]["task_id"], rows[0]["fec_id"], rows[0]["path"], rows[0]["step"], rows[0]["run_index"]) == (3, 7, "class-a", "2/0/0.1", "simulation", 0)
    assert rule_outcome_rows(SimpleNamespace(**{**verdict.__dict__, "rule_outcomes": {}})) == []


def test_an_output_is_filed_under_its_fec_path_and_role():
    assert output_file_name("2vessel_0obstacle_scenarios/fec0", "2/1", "trajectory_data", "application/json") == "outputs/2vessel_0obstacle_scenarios/fec0/2/1/trajectory_data.json.gz"
    assert output_file_name("class-a", "2/1/0.3", "state_log", "application/json", repeat_index=1) == "outputs/class-a/2/1/0.3/repeat_1/state_log.json.gz"
    assert output_file_name("edge_case_generation", "0.0", "functional_scenarios:2", "text/plain; charset=utf-8") == "outputs/edge_case_generation/0.0/functional_scenarios_2.txt.gz"
    assert output_file_name("class-a", "0", "try:0:scene", None) == "outputs/class-a/0/try_0_scene.json.gz"


def test_the_summary_says_the_campaign_its_fecs_and_its_tasks_per_step():
    campaign = CampaignRecord(
        "c-1234", "Head-on batch", CampaignDesiredState.RUNNING, CampaignActualState.COMPLETED, None, 2, {}, AT, AT, AT, AT + timedelta(hours=1), CampaignKind.CAMPAIGN, CampaignOrigin.WIZARD
    )
    coverage = lambda planned, complete: {"planned": planned, "complete": complete, "lost": planned - complete, "in_flight": 0, "cancelled": 0, "not_reached": 0}  # noqa: E731
    fecs = [
        {"state": "complete", "steps": {"scene_generation": coverage(2, 2), "trajectory_generation": coverage(4, 4)}},
        {"state": "partial", "steps": {"scene_generation": coverage(2, 1), "trajectory_generation": coverage(4, 2)}},
    ]
    text = summary_text(campaign, {"format": 4, "steps": ["scene_generation", "trajectory_generation"]}, fecs, with_outputs=False)
    assert text.startswith("# Head-on batch\n")
    assert "- Campaign: `c-1234` (campaign, made by wizard)" in text and "- State: completed" in text
    assert "- Config: version 2, format 4" in text and "- Steps: scene generation, trajectory generation" in text and "- Outputs in this archive: no" in text
    assert "2 in all: 1 complete, 1 partial" in text
    assert "| scene generation | 4 | 3 | 1 | 0 | 0 | 0 |" in text and "| trajectory generation | 8 | 6 | 2 | 0 | 0 | 0 |" in text
    assert "simulation" not in text, "a step the campaign does not run has no line"
    assert "—" not in text

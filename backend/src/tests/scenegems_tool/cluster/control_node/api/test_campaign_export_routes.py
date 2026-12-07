"""The export routes on a real Postgres (-m postgres): the archive of a campaign with tasks, tries, run records and verdicts, with and without its outputs."""

import csv
import gzip
import io
import json
import zipfile

import pytest
import yaml
from starlette.testclient import TestClient

from scenegems_tool.cluster.control_node.api.campaign_export import CampaignExport
from scenegems_tool.cluster.control_node.api.control_node_apps import create_operator_app
from scenegems_tool.cluster.protocol.routes import CAMPAIGNS_PATH
from scenegems_tool.persistence.schema import ArtifactHolderKind, CampaignEventKind
from tests.scenegems_tool.cluster.control_node.api.test_campaign_history_routes import artifacts, client, clock, create, plane, stores, worked  # noqa: F401 (fixtures)
from tests.scenegems_tool.cluster.control_node.api.test_campaign_routes import CLASS_A, CLASS_B

pytestmark = pytest.mark.postgres

EVERY_FILE = ["config.yaml", "summary.md", "fecs.csv", "tasks.csv", "tries.csv", "run_records.csv", "monitor_results.csv", "rule_outcomes.csv", "events.csv"]


def archive_of(response) -> zipfile.ZipFile:
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/zip"
    return zipfile.ZipFile(io.BytesIO(response.content))


def rows_of(archive: zipfile.ZipFile, name: str):
    return list(csv.DictReader(io.StringIO(archive.read(name).decode("utf-8"))))


def test_the_export_holds_the_config_the_summary_and_a_csv_per_list(client, worked):  # noqa: F811
    campaign_id, a0, a1, b0, simulations, _jobs = worked
    response = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export")
    archive = archive_of(response)
    assert archive.namelist() == EVERY_FILE and archive.testzip() is None
    assert response.headers["content-disposition"] == f'attachment; filename="phase_4_exit_campaign-{campaign_id[:8]}.zip"'

    config = yaml.safe_load(archive.read("config.yaml"))
    assert config["name"] == "phase 4 exit campaign" and config["scope"][0]["quota"] == 2
    summary = archive.read("summary.md").decode("utf-8")
    assert summary.startswith("# phase 4 exit campaign\n") and f"`{campaign_id}`" in summary and "Outputs in this archive: no" in summary
    assert "| scene generation | 4 | 1 | 1 | 1 | 0 | 1 |" in summary, "two FECs of two replicas: one scene complete, one lost, one in flight, one not started"

    fecs = {row["fec_id"]: row for row in rows_of(archive, "fecs.csv")}
    assert set(fecs) == {CLASS_A, CLASS_B}
    assert (fecs[CLASS_A]["replicas"], fecs[CLASS_A]["scene_generation_planned"], fecs[CLASS_A]["scene_generation_complete"], fecs[CLASS_A]["scene_generation_lost"]) == ("2", "2", "1", "1")
    assert fecs[CLASS_A]["simulation_complete"] == "2" and fecs[CLASS_A]["edge_case_generation_planned"] == "" and fecs[CLASS_B]["scene_generation_in_flight"] == "1"

    tasks = rows_of(archive, "tasks.csv")
    assert [(row["step"], row["fec_id"], row["path"]) for row in tasks] == [
        ("scene_generation", CLASS_A, "0"),
        ("scene_generation", CLASS_A, "1"),
        ("scene_generation", CLASS_B, "0"),
        ("trajectory_generation", CLASS_A, "0/0"),
        ("simulation", CLASS_A, "0/0/0.0"),
        ("simulation", CLASS_A, "0/0/1.0"),
    ]
    retried, dropped, waiting, trajectories, run0, run1 = tasks
    assert (retried["task_id"], retried["tries"], retried["retried"], retried["runtime_s"], retried["total_runtime_s"], retried["timeout_s"]) == (str(a0.task_id), "2", "True", "18.0", "8.0", "60")
    assert (retried["monitor_result"], retried["output_valid"], retried["seed"]) == ("passed", "True", "100")
    assert (dropped["state"], dropped["reason"], dropped["tries"], dropped["retried"]) == ("dropped", "the scene generation found no valid scene", "1", "False")
    assert (waiting["task_id"], waiting["state"], waiting["tries"], waiting["runtime_s"], waiting["output"]) == (str(b0.task_id), "active", "0", "", "")
    assert (trajectories["parent_id"], trajectories["monitor_result"], trajectories["failed_rules"], trajectories["first_failure_time_s"]) == (
        str(a0.task_id),
        "failed",
        "OS_0 - TS_1: rule_13",
        "12.0",
    )
    assert (run0["task_id"], run0["run_index"], run0["monitor_result"], run1["monitor_result"]) == (str(simulations[0].task_id), "0", "failed", "passed")

    tries = rows_of(archive, "tries.csv")
    assert [(row["task_id"], row["stage"], row["try_index"], row["attempt"], row["outcome"], row["runtime_s"]) for row in tries] == [
        (str(a0.task_id), "generate_scene", "0", "1", "failed", "3.0"),
        (str(a0.task_id), "generate_scene", "1", "1", "succeeded", "5.0"),
        (str(a1.task_id), "generate_scene", "0", "1", "succeeded", "2.0"),
        (str(simulations[0].task_id), "simulate", "0", "1", "succeeded", "7.0"),
    ]
    assert (tries[0]["worker_node_id"], tries[0]["error"], tries[0]["fec_id"], tries[0]["path"]) == ("worker-node-a", "no valid scene", CLASS_A, "0")

    records = rows_of(archive, "run_records.csv")
    assert [(row["task_id"], row["path"], row["run_index"], row["repeat_index"], row["source"]) for row in records] == [
        (str(simulations[0].task_id), "0/0/0.0", "0", "0", "job"),
        (str(simulations[1].task_id), "0/0/1.0", "1", "0", "job"),
    ]
    assert json.loads(records[0]["artifacts"]) == {"state_log": "c0" * 32}

    verdicts = rows_of(archive, "monitor_results.csv")
    assert [(row["step"], row["path"], row["state"]) for row in verdicts] == [
        ("scene", "0", "passed"),
        ("trajectories", "0/0", "failed"),
        ("simulation", "0/0/0.0", "failed"),
        ("simulation", "0/0/1.0", "passed"),
    ]
    outcomes = rows_of(archive, "rule_outcomes.csv")
    assert [(row["step"], row["relation"], row["rule"], row["outcome"], row["time_s"]) for row in outcomes] == [
        ("trajectories", "OS_0 - TS_1", "rule_13", "failed", "12.0"),
        ("simulation", "OS_0 - TS_1", "rule_8", "failed", "4.0"),
    ]
    events = rows_of(archive, "events.csv")
    assert events[0]["kind"] == "created" and all(row["event_id"] for row in events)


def test_the_events_and_tasks_are_read_through_every_page(client, stores, plane, worked, monkeypatch):  # noqa: F811
    from scenegems_tool.cluster.control_node.api import campaign_export

    campaign_id = worked[0]
    for index in range(5):
        stores.campaigns.append_event(campaign_id, CampaignEventKind.NOTE, {"note": index})
    whole = archive_of(client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export"))
    monkeypatch.setattr(campaign_export, "PAGE", 2)  # CampaignExport takes its page size when it is made
    original = campaign_export.CampaignExport.__init__

    def small_pages(self, *arguments, **keywords):
        original(self, *arguments, **{**keywords, "page": 2})

    monkeypatch.setattr(campaign_export.CampaignExport, "__init__", small_pages)
    paged = archive_of(client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export"))
    for name in ("tasks.csv", "tries.csv", "run_records.csv", "monitor_results.csv", "rule_outcomes.csv", "events.csv"):
        assert paged.read(name) == whole.read(name), name
    assert len(rows_of(paged, "events.csv")) == 6


def test_the_export_carries_the_outputs_on_request(client, stores, artifacts, worked):  # noqa: F811
    campaign_id, a0, _a1, _b0, simulations, _jobs = worked
    scene = artifacts.artifacts.put(b'{"best_scene": 1}', "scene", "application/json")
    state_log = artifacts.artifacts.put(b'{"scene_list": []}', "trajectories", "application/json")
    record = stores.results.list_run_records(campaign_id, task_id=simulations[0].task_id)[0]
    stores.artifacts.add_reference(scene.record.artifact_hash, ArtifactHolderKind.TASK, str(a0.task_id), "scene", campaign_id)
    stores.artifacts.add_reference(state_log.record.artifact_hash, ArtifactHolderKind.RUN, str(record.run_record_id), "state_log", campaign_id)
    stores.artifacts.insert_if_absent("ee" * 32, "trajectory_data", 10, "application/json")
    stores.artifacts.add_reference("ee" * 32, ArtifactHolderKind.TASK, str(a0.task_id), "try:0:scene", campaign_id)  # recorded, its file swept

    size = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export/size").json()
    assert (size["outputs"], size["artifacts"], size["outputs_available"]) == (3, 3, True) and size["stored_bytes"] > 0

    plain = archive_of(client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export"))
    assert plain.namelist() == EVERY_FILE, "the outputs come only when asked for"
    archive = archive_of(client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export", params={"outputs": "true"}))
    scene_file = f"outputs/{CLASS_A}/0/scene.json.gz"
    log_file = f"outputs/{CLASS_A}/0/0/0.0/repeat_0/state_log.json.gz"
    assert archive.namelist() == EVERY_FILE + [scene_file, log_file, "outputs.csv"] and archive.testzip() is None
    assert gzip.decompress(archive.read(scene_file)) == b'{"best_scene": 1}', "the output as the artifact store keeps it"
    assert gzip.decompress(archive.read(log_file)) == b'{"scene_list": []}'
    assert archive.getinfo(scene_file).compress_type == zipfile.ZIP_STORED
    listed = rows_of(archive, "outputs.csv")
    assert [(row["holder"], row["task_id"], row["path"], row["role"], row["sha256"], row["kind"], row["file"]) for row in listed] == [
        ("task", str(a0.task_id), "0", "scene", scene.record.artifact_hash, "scene", scene_file),
        ("run", str(simulations[0].task_id), "0/0/0.0", "state_log", state_log.record.artifact_hash, "trajectories", log_file),
        ("task", str(a0.task_id), "0", "try:0:scene", "ee" * 32, "trajectory_data", ""),
    ], "an output whose file is gone is listed without a file"
    assert "Outputs in this archive: yes" in archive.read("summary.md").decode("utf-8")


def test_every_list_is_read_once_and_the_files_are_the_same_in_any_order(client, stores, plane, artifacts, worked, monkeypatch):  # noqa: F811
    campaign_id, a0, _a1, _b0, simulations, _jobs = worked
    state_log = artifacts.artifacts.put(b'{"scene_list": []}', "trajectories", "application/json")
    record = stores.results.list_run_records(campaign_id, task_id=simulations[0].task_id)[0]
    stores.artifacts.add_reference(state_log.record.artifact_hash, ArtifactHolderKind.RUN, str(record.run_record_id), "state_log", campaign_id)
    campaign = stores.campaigns.get_campaign(campaign_id)
    export = CampaignExport(stores, plane.jobs, client.app.state.artifact_store)
    reads = {"tasks": 0, "verdicts": 0, "run records": 0}

    def counted(store, method, name):
        original = getattr(store, method)

        def read(*arguments, **keywords):
            reads[name] += 1
            return original(*arguments, **keywords)

        monkeypatch.setattr(store, method, read)

    counted(stores.tasks, "list_task_outputs", "tasks")
    counted(stores.results, "list_verdicts", "verdicts")
    counted(stores.results, "list_run_records", "run records")

    in_order = {member.name: b"".join(member.chunks) for member in export.members(campaign, with_outputs=True)}
    assert reads == {"tasks": 3, "verdicts": 1, "run records": 1}, "a page per step of the tasks and one of each other list: nothing is read twice"
    archive = archive_of(client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export", params={"outputs": "true"}))
    assert archive.namelist() == list(in_order) and all(archive.read(name) == data for name, data in in_order.items())
    assert len(rows_of(archive, "tries.csv")) == 4 and len(rows_of(archive, "rule_outcomes.csv")) == 2 and len(rows_of(archive, "outputs.csv")) == 1

    # Members made before any is read, then read last first: what tasks.csv and monitor_results.csv would have noted is read from the stores
    members = list(export.members(campaign, with_outputs=True))
    out_of_order = {member.name: b"".join(member.chunks) for member in reversed(members)}
    assert out_of_order == in_order


def test_a_control_node_without_an_artifact_store_exports_without_outputs_and_says_so(plane, stores, worked):  # noqa: F811
    campaign_id = worked[0]
    with TestClient(create_operator_app(plane, assurance=stores)) as bare:
        assert bare.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export/size").json()["outputs_available"] is False
        refused = bare.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export", params={"outputs": "true"})
        assert refused.status_code == 409 and "no artifact store" in refused.json()["detail"]
        assert archive_of(bare.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export")).namelist() == EVERY_FILE


def test_an_unknown_campaign_has_no_export_and_an_empty_one_exports_its_headers(client):  # noqa: F811
    assert client.get(f"{CAMPAIGNS_PATH}/no-such/export").status_code == 404
    assert client.get(f"{CAMPAIGNS_PATH}/no-such/export/size").status_code == 404
    campaign_id = create(client).json()["campaign_id"]
    archive = archive_of(client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export"))
    assert rows_of(archive, "tasks.csv") == [] and rows_of(archive, "tries.csv") == [] and len(rows_of(archive, "fecs.csv")) == 2
    assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/export/size").json() == {"outputs": 0, "artifacts": 0, "stored_bytes": 0, "outputs_available": True}

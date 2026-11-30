"""The operator's campaign routes on a real Postgres (-m postgres), through a test client."""

import csv
import io
from pathlib import Path

import pytest
import yaml
from starlette.testclient import TestClient

from scenegems_tool.cluster.control_node.api.control_node_apps import create_operator_app
from scenegems_tool.cluster.control_node.control_plane import ControlPlane
from scenegems_tool.cluster.control_node.scheduling.fingerprint_policy import ExpectedFingerprints
from scenegems_tool.cluster.fingerprints.comparison import by_repository
from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.cluster.protocol.routes import CAMPAIGNS_PATH, JOBS_PATH
from scenegems_tool.persistence.schema import CampaignActualState, MonitorImplementation, PipelineStage, TaskState, TaskStep, TrajectoryGeneratorImplementation, VerdictState
from scenegems_tool.persistence.stores import AssuranceStores, JobStore, NewRunRecord, NewTask, NewVerdict, WorkerNodeStore
from tests.scenegems_tool.cluster.control_node.conftest import EXPECTED
from tests.scenegems_tool.cluster.control_node.fake_stores import InMemoryJobStore, InMemoryWorkerNodeStore
from tests.scenegems_tool.cluster.payloads import valid_payload
from tests.scenegems_tool.persistence.stores.builders import ManualClock

pytestmark = pytest.mark.postgres

EXIT_CAMPAIGN = Path(__file__).resolve().parents[3] / "assurance" / "campaign" / "data" / "exit_campaign.yaml"
CLASS_A = "2vessel_0obstacle_scenarios/fec0"
CLASS_B = "2vessel_0obstacle_scenarios/fec1"
JSON = {"Content-Type": "application/json"}
YAML = {"Content-Type": "application/yaml"}


def small_config(**changes) -> str:
    """The exit campaign cut down to two classes."""
    config = yaml.safe_load(EXIT_CAMPAIGN.read_text(encoding="utf-8"))
    config["scope"] = [{"classes": [CLASS_A, CLASS_B], "quota": 2, "failure_budget": 1}]
    config.update(changes)
    return yaml.safe_dump(config)


@pytest.fixture
def clock():
    return ManualClock()


@pytest.fixture
def stores(session_factory, clock) -> AssuranceStores:
    return AssuranceStores.create(session_factory, clock)


@pytest.fixture
def plane(session_factory, clock) -> ControlPlane:
    worker_nodes = WorkerNodeStore(session_factory, clock)
    return ControlPlane("lab-control-node", worker_nodes, JobStore(session_factory, clock), ExpectedFingerprints.fixed(EXPECTED), clock=clock)


@pytest.fixture
def client(plane, stores):
    with TestClient(create_operator_app(plane, assurance=stores)) as client:
        yield client


def create(client, text=None, **query):
    return client.post(CAMPAIGNS_PATH, content=small_config() if text is None else text, headers=YAML, params=query)


def _complete(stores, task):
    return stores.tasks.move_task(task.task_id, task.version, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE)


def seed_tasks(stores, campaign_id):
    """Class A: two complete chains (scene, trajectories, simulation), the run of replica 0 with a passed verdict, that of replica 1 with a failed one.
    Class B: replica 0's scene task, active. Returns the two simulation tasks of class A and class B's scene task."""
    simulations = []
    for replica, seed, verdict, rules, sensitive in ((0, 100, VerdictState.PASSED, (), False), (1, 101, VerdictState.FAILED, ("rule_15",), True)):
        (scene,) = stores.tasks.create_tasks(campaign_id, [NewTask(CLASS_A, TaskStep.SCENE_GENERATION, replica, seed)])
        (trajectories,) = stores.tasks.create_tasks(campaign_id, [NewTask(CLASS_A, TaskStep.TRAJECTORY_GENERATION, 0, seed, scene.task_id, scene.path, stage=PipelineStage.GENERATE_TRAJECTORIES)])
        (simulation,) = stores.tasks.create_tasks(campaign_id, [NewTask(CLASS_A, TaskStep.SIMULATION, 0, seed, trajectories.task_id, trajectories.path, run_index=0, stage=PipelineStage.SIMULATE)])
        record = stores.results.add_run_record(NewRunRecord(simulation.task_id, 0, TrajectoryGeneratorImplementation.MONITOR_DRIVEN_RRT, True, {"mode": "usv_navigation"}, {}, seed, steps=10))
        stores.results.add_verdict(
            NewVerdict(
                simulation.task_id,
                0,
                verdict,
                MonitorImplementation.POST_HOC,
                failed_rules=rules,
                first_failure_time_s=4.5 if rules else None,
                sensitive=sensitive,
                run_record_id=record.run_record_id,
                encounters={"OS_0 - TS_1": ["HEAD_ON", "OTHER"]} if rules else None,
            )
        )
        for task in (scene, trajectories, simulation):
            _complete(stores, task)
        simulations.append(stores.tasks.get_task(simulation.task_id))
    (b0,) = stores.tasks.create_tasks(campaign_id, [NewTask(CLASS_B, TaskStep.SCENE_GENERATION, 0, 200)])
    return simulations[0], simulations[1], b0


def test_creating_a_campaign_from_yaml_pins_the_expected_fingerprints_and_waits_paused(client, stores):
    response = create(client)
    assert response.status_code == 201
    view = response.json()
    assert view["desired_state"] == "paused" and view["actual_state"] == "created" and view["config_version"] == 1
    assert view["pinned_fingerprints"] == by_repository(EXPECTED)
    assert view["name"] == "phase 4 exit campaign"
    assert [entry["fec_id"] for entry in view["fecs"]] == [CLASS_A, CLASS_B]
    assert view["totals"]["replicas"] == 4 and view["totals"]["fecs_open"] == 2
    stored = stores.campaigns.get_campaign(view["campaign_id"])
    assert stored is not None and stores.campaigns.config_version(view["campaign_id"]).config["scope"][0]["quota"] == 2


def test_creating_with_a_name_and_start_from_yaml(client):
    view = create(client, name="smoke", start="true").json()
    assert view["name"] == "smoke" and view["desired_state"] == "running"


def test_creating_from_a_json_body(client):
    config = yaml.safe_load(small_config())
    response = client.post(CAMPAIGNS_PATH, json={"config": config, "name": "as json", "start": True})
    assert response.status_code == 201
    assert (response.json()["name"], response.json()["desired_state"]) == ("as json", "running")
    as_text = client.post(CAMPAIGNS_PATH, json={"config": small_config()})
    assert as_text.status_code == 201 and as_text.json()["desired_state"] == "paused"


def test_creating_the_full_exit_campaign(client):
    view = create(client, EXIT_CAMPAIGN.read_text(encoding="utf-8")).json()
    assert view["totals"]["fecs"] == 70 and view["totals"]["replicas"] == 1050


def test_a_control_node_without_a_listing_stores_no_fingerprints(session_factory, clock, stores):
    pending = ExpectedFingerprints(lambda: {})
    plane = ControlPlane("lab-control-node", WorkerNodeStore(session_factory, clock), JobStore(session_factory, clock), pending, clock=clock)
    with TestClient(create_operator_app(plane, assurance=stores)) as client:
        assert create(client).json()["pinned_fingerprints"] == {}


@pytest.mark.parametrize(
    "text, fragment",
    [
        ("scope: [", "not valid YAML"),
        ("- a list", "mapping"),
        ("name: nothing\n", "scope"),
        (small_config(unknown_section={"a": 1}), "unknown_section"),
    ],
)
def test_a_config_that_does_not_load_answers_422_with_the_reasons(client, stores, text, fragment):
    response = create(client, text)
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["reasons"] and fragment in " ".join(detail["reasons"])
    assert stores.campaigns.list_campaigns() == []


def test_a_config_the_catalog_refuses_answers_422_with_every_reason(client):
    config = yaml.safe_load(small_config())
    config["scope"] = [{"classes": ["9vessel_9obstacle_scenarios/fec0"], "quota": 1}, {"patterns": ["8vessel_*_scenarios"], "quota": 1}]
    response = create(client, yaml.safe_dump(config))
    reasons = response.json()["detail"]["reasons"]
    assert response.status_code == 422 and len(reasons) == 2
    assert "no FEC" in reasons[0] and "matches no FEC" in reasons[1]


def test_a_config_the_resolver_refuses_answers_422(client):
    config = yaml.safe_load(small_config())
    config["execution"]["runs"][0]["stack"] = {"simulation_layer": "ardupilot_sim", "mode": "replay", "speedup": 1000}  # a pace the resolver measured as too fast
    response = create(client, yaml.safe_dump(config))
    assert response.status_code == 422 and "speedup 1000 exceeds the measured max_speedup" in response.json()["detail"]["reasons"][0]
    config["execution"]["runs"][0]["stack"] = {"simulation_layer": "gazebo", "mode": "replay"}
    assert create(client, yaml.safe_dump(config)).status_code == 201, "a Gazebo replay is a valid stack since P6.6"


def test_a_body_in_another_format_is_refused(client):
    assert client.post(CAMPAIGNS_PATH, content="x", headers={"Content-Type": "text/plain"}).status_code == 415
    assert client.post(CAMPAIGNS_PATH, content="{", headers=JSON).status_code == 422
    assert client.post(CAMPAIGNS_PATH, json={"no_config": 1}).status_code == 422
    assert client.post(CAMPAIGNS_PATH, json={"config": {}, "extra": 1}).status_code == 422
    assert client.post(CAMPAIGNS_PATH, json={"config": small_config(), "start": "yes"}).status_code == 422
    assert client.post(CAMPAIGNS_PATH, json={"config": small_config(), "name": " "}).status_code == 422


def test_listing_campaigns_filters_by_state_and_pages(client, stores):
    first = create(client, name="first").json()["campaign_id"]
    second = create(client, name="second").json()["campaign_id"]
    stores.campaigns.set_actual_state(first, CampaignActualState.RUNNING)
    listed = client.get(CAMPAIGNS_PATH).json()
    assert {entry["campaign_id"] for entry in listed} == {first, second}
    assert [entry["campaign_id"] for entry in client.get(CAMPAIGNS_PATH, params={"state": "running"}).json()] == [first]
    assert len(client.get(CAMPAIGNS_PATH, params={"state": ["running", "created"]}).json()) == 2
    assert len(client.get(CAMPAIGNS_PATH, params={"limit": 1}).json()) == 1
    assert len(client.get(CAMPAIGNS_PATH, params={"limit": 1, "offset": 1}).json()) == 1
    assert client.get(CAMPAIGNS_PATH, params={"state": "bogus"}).status_code == 422


def test_showing_a_campaign_gives_coverage_per_class(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    view = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}").json()
    by_class = {entry["fec_id"]: entry for entry in view["fecs"]}
    assert by_class[CLASS_A]["complete"] == 6 and by_class[CLASS_A]["verdicts"] == {"0": {"passed": 1, "failed": 1}}, "complete counts the tasks of every step"
    assert by_class[CLASS_A]["tasks"] == {"scene_generation": {"complete": 2}, "trajectory_generation": {"complete": 2}, "simulation": {"complete": 2}}
    planned = {"planned": 2, "complete": 2, "lost": 0, "in_flight": 0, "cancelled": 0, "not_reached": 0}
    assert by_class[CLASS_A]["steps"] == {"scene_generation": planned, "trajectory_generation": planned, "simulation": planned}
    assert by_class[CLASS_B]["steps"]["scene_generation"] == {"planned": 2, "complete": 0, "lost": 0, "in_flight": 1, "cancelled": 0, "not_reached": 1}
    assert by_class[CLASS_A]["replicas"] == 2 and by_class[CLASS_A]["found_by"] is None
    assert by_class[CLASS_B]["in_flight"] == 1 and by_class[CLASS_B]["verdicts"] == {} and by_class[CLASS_B]["state"] == "open"
    assert "failure_budget" not in by_class[CLASS_A] and "failure_budget_left" not in by_class[CLASS_A], "a FEC has no failure budget"
    assert view["totals"]["verdicts"] == {"passed": 1, "failed": 1} and view["totals"]["complete"] == 6
    assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/fecs").json() == view["fecs"]


def test_a_stored_unlimited_failure_budget_stays_in_the_config_and_reaches_no_view(client):
    config = small_config(scope=[{"classes": [CLASS_A], "quota": 2, "failure_budget": "unlimited"}])
    validated = client.post(f"{CAMPAIGNS_PATH}/validate", content=config, headers=YAML).json()
    assert validated["fecs"][0]["fec_id"] == CLASS_A and "failure_budget" not in validated["fecs"][0]
    campaign_id = create(client, config).json()["campaign_id"]
    (entry,) = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/fecs").json()
    assert entry["replicas"] == 2 and "failure_budget" not in entry and "failure_budget_left" not in entry
    (version,) = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/config").json()["versions"]
    assert version["config"]["scope"][0]["failure_budget"] == "unlimited"


def test_unknown_campaigns_answer_404_on_every_route(client):
    for suffix in ("", "/fecs", "/tasks", "/tasks/1", "/verdicts", "/run-records", "/events", "/config"):
        assert client.get(f"{CAMPAIGNS_PATH}/no-such{suffix}").status_code == 404, suffix
    assert client.post(f"{CAMPAIGNS_PATH}/no-such/pause").status_code == 404


def test_tasks_are_filtered_and_paged(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    a0, _, _ = seed_tasks(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"
    tasks = client.get(path).json()
    order = [(CLASS_A, "0"), (CLASS_A, "1"), (CLASS_A, "0/0"), (CLASS_A, "1/0"), (CLASS_A, "0/0/0.0"), (CLASS_A, "1/0/0.0"), (CLASS_B, "0")]
    assert [(task["fec_id"], task["path"]) for task in tasks] == order, "by FEC, then step, then path"
    first = tasks[0]
    assert (first["step"], first["state"], first["stage"], first["seed"], first["parent_id"], first["replica_index"]) == ("scene_generation", "complete", "verdict", 100, None, 0)
    assert tasks[4]["run_index"] == 0 and tasks[4]["task_id"] == a0.task_id and tasks[4]["parent_id"] == tasks[2]["task_id"]
    assert [task["path"] for task in client.get(path, params={"fec_id": CLASS_B}).json()] == ["0"]
    assert len(client.get(path, params={"state": "active"}).json()) == 1
    assert [task["path"] for task in client.get(path, params={"parent_id": 0}).json()] == ["0", "1", "0"], "parent 0: the roots"
    assert [task["path"] for task in client.get(path, params={"parent_id": tasks[0]["task_id"]}).json()] == ["0/0"]
    assert len(client.get(path, params={"limit": 2, "offset": 1}).json()) == 2
    assert client.get(path, params={"state": "bogus"}).status_code == 422
    assert client.get(path, params={"parent_id": -1}).status_code == 422


def test_tasks_of_a_step_carry_their_output_and_verdict(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    a0, a1, _ = seed_tasks(stores, campaign_id)
    rows = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks", params={"step": "simulation"}).json()
    assert [row["task_id"] for row in rows] == [a0.task_id, a1.task_id]
    assert [row["verdict"]["state"] for row in rows] == ["passed", "failed"] and rows[1]["verdict"]["failed_rules"] == ["rule_15"]
    assert all(row["repeats"] == 1 and row["run_record_id"] is not None for row in rows)
    assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks", params={"step": "nowhere"}).status_code == 422


def test_a_task_shows_its_parents_jobs_run_records_verdict_and_children(client, stores, plane):
    campaign_id = create(client).json()["campaign_id"]
    a0, a1, b0 = seed_tasks(stores, campaign_id)
    job = client.post(JOBS_PATH, json={"job_type": JobType.SIMULATION.value, "payload": valid_payload(JobType.SIMULATION, seed=1)}).json()
    stores.pipeline.add_intent(campaign_id, a1.task_id, PipelineStage.SIMULATE, "key-sim", 0, 0, {"job_type": "simulation"})
    stores.pipeline.link_job("key-sim", job["job_id"])
    stores.pipeline.add_intent(campaign_id, a1.task_id, PipelineStage.MONITOR, "key-monitor", 0, None, {"job_type": "monitoring_post_hoc"})
    detail = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks/{a1.task_id}").json()
    assert (detail["task_id"], detail["state"], detail["step"], detail["path"]) == (a1.task_id, "complete", "simulation", "1/0/0.0")
    assert detail["input_artifact"] is None and detail["input_source"] is None  # a catalog class
    assert [(parent["step"], parent["path"]) for parent in detail["parents"]] == [("scene_generation", "1"), ("trajectory_generation", "1/0")]
    assert detail["children"] == [] and detail["progress"] == {}
    simulate, monitor = detail["jobs"]
    assert simulate["stage"] == "simulate" and simulate["job_id"] == job["job_id"] and simulate["intent"] is False and simulate["try_index"] == 0
    assert simulate["job"]["state"] == "queued" and simulate["job"]["job_type"] == "simulation" and "payload" not in simulate["job"]
    assert monitor["intent"] is True and monitor["job"] is None and monitor["run_index"] == 0 and monitor["outcome"] is None
    (record,) = detail["run_records"]
    assert record["steps"] == 10 and record["stack"] == {"mode": "usv_navigation"} and record["trajectory_generator"] == "monitor_driven_rrt"
    verdict = detail["verdict"]
    assert verdict["state"] == "failed" and verdict["failed_rules"] == ["rule_15"] and verdict["first_failure_time_s"] == 4.5 and verdict["sensitive"] is True
    scene = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks/{detail['parents'][0]['task_id']}").json()
    assert [child["path"] for child in scene["children"]] == ["1/0"] and scene["parents"] == [] and scene["verdict"] is None
    other = create(client).json()["campaign_id"]
    assert client.get(f"{CAMPAIGNS_PATH}/{other}/tasks/{a1.task_id}").status_code == 404
    assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks/999999").status_code == 404


def test_verdicts_are_filtered_and_paged(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts"
    assert [verdict["state"] for verdict in client.get(path).json()] == ["passed", "failed"]
    assert [verdict["state"] for verdict in client.get(path, params={"state": "failed"}).json()] == ["failed"]
    assert [verdict["sensitive"] for verdict in client.get(path, params={"sensitive": "true"}).json()] == [True]
    assert client.get(path, params={"fec_id": CLASS_B}).json() == []
    assert len(client.get(path, params={"fec_id": CLASS_A, "run_index": 0}).json()) == 2
    assert client.get(path, params={"run_index": 1}).json() == []
    assert len(client.get(path, params={"limit": 1, "offset": 1}).json()) == 1
    assert client.get(path, params={"format": "xml"}).status_code == 422


def test_verdicts_carry_their_encounter_types(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    verdicts = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts").json()
    assert [verdict["encounters"] for verdict in verdicts] == [None, {"OS_0 - TS_1": ["HEAD_ON", "OTHER"]}]  # null for a verdict stored without them


def test_verdicts_are_sorted_in_either_direction_with_nulls_last(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts"
    states = lambda **params: [verdict["state"] for verdict in client.get(path, params=params).json()]  # noqa: E731
    assert states(sort="fec_id") == states() == ["passed", "failed"]
    assert states(sort="fec_id", order="desc") == ["failed", "passed"]
    assert states(sort="state") == ["failed", "passed"] and states(sort="state", order="desc") == ["passed", "failed"]
    assert states(sort="first_failure_time_s") == states(sort="first_failure_time_s", order="desc") == ["failed", "passed"]  # the passed verdict has none: last either way
    assert states(sort="path", order="desc", limit=1, offset=1) == ["passed"]
    assert states(sort="created_at", order="asc") == ["passed", "failed"]
    for sort in ("fec_id", "state", "first_failure_time_s", "step", "run_index", "path", "created_at"):
        assert client.get(path, params={"sort": sort}).status_code == 200
    assert client.get(path, params={"sort": "margin"}).status_code == 422
    assert client.get(path, params={"sort": "case_index"}).status_code == 422, "the path took the case index's place"
    assert client.get(path, params={"order": "sideways"}).status_code == 422
    assert total(client.get(path, params={"sort": "state", "limit": 1})) == 2


def test_the_csv_follows_the_sort_and_carries_the_encounters(client, stores, monkeypatch):
    from scenegems_tool.cluster.control_node.api import campaign_routes

    monkeypatch.setattr(campaign_routes, "CSV_PAGE", 1)  # one verdict per page: the order must hold across pages
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts"
    rows = lambda **params: list(csv.DictReader(io.StringIO(client.get(path, params={"format": "csv", **params}).text)))  # noqa: E731
    assert [row["state"] for row in rows(sort="state")] == ["failed", "passed"]
    assert [row["state"] for row in rows(sort="fec_id", order="desc")] == ["failed", "passed"]
    by_state = rows(sort="state")
    assert by_state[0]["encounters"] == '{"OS_0 - TS_1":["HEAD_ON","OTHER"]}' and by_state[1]["encounters"] == ""
    assert client.get(path, params={"format": "csv", "sort": "margin"}).status_code == 422


def test_verdicts_stream_as_csv(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    response = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts", params={"format": "csv"})
    assert response.status_code == 200 and response.headers["content-type"].startswith("text/csv")
    assert response.headers["content-disposition"] == f'attachment; filename="monitor-summaries-{campaign_id}.csv"'
    rows = list(csv.DictReader(io.StringIO(response.text)))
    assert [row["state"] for row in rows] == ["passed", "failed"]
    failed = rows[1]
    assert failed["fec_id"] == CLASS_A and failed["failed_rules"] == "rule_15" and failed["first_failure_time_s"] == "4.5" and failed["sensitive"] == "True"
    assert rows[0]["first_failure_time_s"] == "" and rows[0]["margin"] == "" and rows[0]["failed_rules"] == ""
    filtered = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts", params={"format": "csv", "state": "failed"})
    assert len(list(csv.DictReader(io.StringIO(filtered.text)))) == 1
    assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts", params={"format": "csv", "fec_id": CLASS_B}).text.count("\n") == 1  # the header alone


def test_the_csv_pages_through_every_verdict(client, stores, monkeypatch):
    from scenegems_tool.cluster.control_node.api import campaign_routes

    monkeypatch.setattr(campaign_routes, "CSV_PAGE", 1)
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    response = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts", params={"format": "csv"})
    assert [row["state"] for row in csv.DictReader(io.StringIO(response.text))] == ["passed", "failed"]
    limited = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts", params={"format": "csv", "limit": 1, "offset": 1})
    assert [row["state"] for row in csv.DictReader(io.StringIO(limited.text))] == ["failed"]


def test_run_records_are_filtered(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/run-records"
    assert len(client.get(path).json()) == 2
    assert client.get(path, params={"fec_id": CLASS_B}).json() == []
    assert client.get(path, params={"run_index": 3}).json() == []
    assert len(client.get(path, params={"limit": 1}).json()) == 1


def test_a_partial_fec_is_counted_in_the_totals_and_its_event_is_fec_partial(client, stores):
    from scenegems_tool.persistence.schema import CampaignClassState, CampaignEventKind

    campaign_id = create(client).json()["campaign_id"]
    reason = "1 of 2 planned tasks complete: scene generation 1 of 2, 1 lost"
    stores.tasks.set_class_state(campaign_id, CLASS_A, CampaignClassState.PARTIAL, reason)
    stores.campaigns.append_event(campaign_id, CampaignEventKind.CLASS_PARTIAL, {"reason": reason}, class_id=CLASS_A)
    view = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}").json()
    assert (view["totals"]["fecs_partial"], view["totals"]["fecs_open"], view["totals"]["fecs_abandoned"]) == (1, 1, 0)
    assert {entry["fec_id"]: entry["state"] for entry in view["fecs"]}[CLASS_A] == "partial"
    (event,) = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/events", params={"newest": 1}).json()
    assert (event["kind"], event["fec_id"]) == ("fec_partial", CLASS_A)


def test_events_come_after_an_event_id(client):
    campaign_id = create(client).json()["campaign_id"]
    client.post(f"{CAMPAIGNS_PATH}/{campaign_id}/start")
    client.post(f"{CAMPAIGNS_PATH}/{campaign_id}/pause")
    events = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/events").json()
    assert [event["kind"] for event in events] == ["created", "desired_state_changed", "desired_state_changed"]
    assert events[1]["detail"] == {"from": "paused", "to": "running"}
    assert events[0]["at"].startswith("2026-10-25T12:00:00")
    later = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/events", params={"after": events[0]["event_id"]}).json()
    assert [event["event_id"] for event in later] == [events[1]["event_id"], events[2]["event_id"]]
    assert len(client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/events", params={"limit": 1}).json()) == 1
    assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/events", params={"after": events[2]["event_id"]}).json() == []


def test_the_config_route_gives_the_versions(client):
    campaign_id = create(client).json()["campaign_id"]
    config = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/config").json()
    assert config["current_version"] == 1 and [version["version"] for version in config["versions"]] == [1]
    version = config["versions"][0]
    assert len(version["config_hash"]) == 64 and version["config"]["policy"]["seed"] == 20261025


def test_the_controls_set_the_desired_state(client):
    campaign_id = create(client).json()["campaign_id"]
    base = f"{CAMPAIGNS_PATH}/{campaign_id}"
    for control, desired in (("start", "running"), ("pause", "paused"), ("resume", "running"), ("drain", "draining"), ("start", "running")):
        response = client.post(f"{base}/{control}")
        assert response.status_code == 200 and response.json()["desired_state"] == desired, control
    assert client.post(f"{base}/start").json()["desired_state"] == "running"  # again: nothing changes
    assert client.get(base).json()["desired_state"] == "running"
    assert client.post(f"{base}/launch").status_code == 404


def test_a_stopped_campaign_refuses_every_other_control(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    base = f"{CAMPAIGNS_PATH}/{campaign_id}"
    assert client.post(f"{base}/stop").json()["desired_state"] == "stopped"
    assert client.post(f"{base}/stop").status_code == 200  # stopping twice is fine
    for control in ("start", "pause", "drain", "resume"):
        response = client.post(f"{base}/{control}")
        assert response.status_code == 409 and "stop" in response.json()["detail"], control
    assert client.get(base).json()["desired_state"] == "stopped"


def test_a_finished_campaign_refuses_controls(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    stores.campaigns.set_actual_state(campaign_id, CampaignActualState.COMPLETED)
    assert client.post(f"{CAMPAIGNS_PATH}/{campaign_id}/start").status_code == 409


def test_the_job_view_has_available_at(client):
    job = client.post(JOBS_PATH, json={"job_type": JobType.SCENE_GENERATION.value, "payload": valid_payload(JobType.SCENE_GENERATION, seed=1)}).json()
    assert job["available_at"].startswith("2026-10-25T12:00:00")


def test_without_the_campaign_stores_the_routes_answer_503():
    clock = ManualClock()
    worker_nodes = InMemoryWorkerNodeStore(clock)
    plane = ControlPlane("lab-control-node", worker_nodes, InMemoryJobStore(worker_nodes, clock), ExpectedFingerprints.fixed(EXPECTED), clock=clock)
    with TestClient(create_operator_app(plane)) as client:
        for response in (
            client.get(CAMPAIGNS_PATH),
            client.post(CAMPAIGNS_PATH, content="x", headers=YAML),
            client.post(f"{CAMPAIGNS_PATH}/validate", content="x", headers=YAML),
            client.get(f"{CAMPAIGNS_PATH}/abc/tasks"),
            client.post(f"{CAMPAIGNS_PATH}/abc/stop"),
        ):
            assert response.status_code == 503 and "campaign stores" in response.json()["detail"]
        assert client.get(JOBS_PATH).status_code == 200


# Validate


def test_validating_a_config_creates_nothing_and_describes_what_a_campaign_would_run(client, stores):
    response = client.post(f"{CAMPAIGNS_PATH}/validate", content=small_config(), headers=YAML)
    assert response.status_code == 200
    view = response.json()
    assert view["valid"] is True and view["name"] == "phase 4 exit campaign"
    assert len(view["config_hash"]) == 64
    assert [(entry["fec_id"], entry["replicas"]) for entry in view["fecs"]] == [(CLASS_A, 2), (CLASS_B, 2)]
    assert all(len(entry["content_hash"]) == 64 and entry["vessel_count"] == 2 and entry["obstacle_count"] == 0 for entry in view["fecs"])
    assert view["tasks_planned"] == {"scene_generation": 4, "trajectory_generation": 4, "simulation": 4}
    assert [(run["run_index"], run["repeatability_tier"], run["warnings"]) for run in view["runs"]] == [(0, "exact", [])]
    assert stores.campaigns.list_campaigns() == []
    assert client.get(CAMPAIGNS_PATH).headers["x-total-count"] == "0"


def test_the_hash_of_a_validated_config_is_the_one_the_campaign_gets(client):
    validated = client.post(f"{CAMPAIGNS_PATH}/validate", content=small_config(), headers=YAML).json()
    created = create(client).json()
    version = client.get(f"{CAMPAIGNS_PATH}/{created['campaign_id']}/config").json()["versions"][0]
    assert version["config_hash"] == validated["config_hash"]
    assert created["totals"]["replicas"] == validated["tasks_planned"]["scene_generation"]


def test_validating_takes_the_bodies_create_takes(client):
    config = yaml.safe_load(small_config())
    as_object = client.post(f"{CAMPAIGNS_PATH}/validate", json={"config": config, "name": "x", "start": True})
    as_text = client.post(f"{CAMPAIGNS_PATH}/validate", json={"config": small_config()})
    as_yaml = client.post(f"{CAMPAIGNS_PATH}/validate", content=small_config(), headers=YAML, params={"name": "x", "start": "true"})
    assert [response.status_code for response in (as_object, as_text, as_yaml)] == [200, 200, 200]
    assert as_object.json()["config_hash"] == as_text.json()["config_hash"] == as_yaml.json()["config_hash"]
    assert client.post(f"{CAMPAIGNS_PATH}/validate", content="x", headers={"Content-Type": "text/plain"}).status_code == 415
    assert client.post(f"{CAMPAIGNS_PATH}/validate", json={"no_config": 1}).status_code == 422


@pytest.mark.parametrize("text", ["scope: [", "- a list", "name: nothing\n", small_config(unknown_section={"a": 1})])
def test_validating_answers_the_422_create_answers(client, text):
    validated = client.post(f"{CAMPAIGNS_PATH}/validate", content=text, headers=YAML)
    created = create(client, text)
    assert validated.status_code == created.status_code == 422
    assert validated.json() == created.json()


def test_validating_reports_every_reason_of_the_catalog_and_the_resolver(client):
    config = yaml.safe_load(small_config())
    config["scope"] = [{"classes": ["9vessel_9obstacle_scenarios/fec0"], "quota": 1}, {"patterns": ["8vessel_*_scenarios"], "quota": 1}]
    config["execution"]["runs"][0]["stack"] = {"simulation_layer": "gazebo", "mode": "replay"}
    text = yaml.safe_dump(config)
    validated = client.post(f"{CAMPAIGNS_PATH}/validate", content=text, headers=YAML)
    assert validated.status_code == 422 and len(validated.json()["detail"]["reasons"]) >= 2
    assert validated.json() == create(client, text).json()


# Totals


def total(response) -> int:
    return int(response.headers["x-total-count"])


def test_campaigns_have_their_filtered_total(client, stores):
    first = create(client, name="first").json()["campaign_id"]
    create(client, name="second")
    stores.campaigns.set_actual_state(first, CampaignActualState.RUNNING)
    assert total(client.get(CAMPAIGNS_PATH)) == 2
    assert total(client.get(CAMPAIGNS_PATH, params={"limit": 1, "offset": 1})) == 2  # the page does not narrow it
    running = client.get(CAMPAIGNS_PATH, params={"state": "running"})
    assert total(running) == len(running.json()) == 1
    assert total(client.get(CAMPAIGNS_PATH, params={"state": ["running", "created"]})) == 2
    assert total(client.get(CAMPAIGNS_PATH, params={"state": "completed"})) == 0


def test_tasks_have_their_filtered_total(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"
    assert total(client.get(path)) == 7
    assert total(client.get(path, params={"limit": 1})) == 7
    assert total(client.get(path, params={"fec_id": CLASS_A})) == 6
    assert total(client.get(path, params={"state": "active"})) == 1
    assert total(client.get(path, params={"state": ["active", "complete"], "fec_id": CLASS_B})) == 1
    assert total(client.get(path, params={"parent_id": 0})) == 3
    assert total(client.get(path, params={"step": "simulation"})) == 2
    assert total(client.get(path, params={"step": "scene_generation", "state": "active"})) == 1


def test_verdicts_have_their_filtered_total(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts"
    assert total(client.get(path)) == 2
    assert total(client.get(path, params={"limit": 1, "offset": 1})) == 2
    assert total(client.get(path, params={"state": "failed"})) == 1
    assert total(client.get(path, params={"sensitive": "false"})) == 1
    assert total(client.get(path, params={"fec_id": CLASS_B})) == 0
    assert total(client.get(path, params={"run_index": 0, "fec_id": CLASS_A})) == 2
    assert total(client.get(path, params={"run_index": 1})) == 0
    csv_response = client.get(path, params={"format": "csv", "state": "failed"})
    assert total(csv_response) == 1 and csv_response.headers["content-disposition"].startswith("attachment")


def test_run_records_have_their_filtered_total(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_tasks(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/run-records"
    assert total(client.get(path)) == 2
    assert total(client.get(path, params={"limit": 1})) == 2
    assert total(client.get(path, params={"fec_id": CLASS_B})) == 0
    assert total(client.get(path, params={"run_index": 3})) == 0


def test_events_have_their_total_after_the_event_id(client):
    campaign_id = create(client).json()["campaign_id"]
    client.post(f"{CAMPAIGNS_PATH}/{campaign_id}/start")
    client.post(f"{CAMPAIGNS_PATH}/{campaign_id}/pause")
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/events"
    events = client.get(path).json()
    assert total(client.get(path)) == 3
    assert total(client.get(path, params={"limit": 1})) == 3
    assert total(client.get(path, params={"after": events[0]["event_id"]})) == 2
    assert total(client.get(path, params={"after": events[2]["event_id"]})) == 0


def test_the_newest_events_answer_oldest_first_with_the_total(client):
    campaign_id = create(client).json()["campaign_id"]
    for control in ("start", "pause", "resume", "pause"):
        client.post(f"{CAMPAIGNS_PATH}/{campaign_id}/{control}")
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/events"
    everything = client.get(path).json()
    assert len(everything) == 5
    newest = client.get(path, params={"newest": 2})
    assert newest.json() == everything[-2:] and total(newest) == 5  # the total counts every event, not the page
    assert client.get(path, params={"newest": 2, "limit": 1}).json() == everything[-2:]  # limit does not apply
    assert client.get(path, params={"newest": 1000}).json() == everything
    after = client.get(path, params={"newest": 2, "after": everything[3]["event_id"]})
    assert after.json() == everything[4:] and total(after) == 1
    assert client.get(path, params={"after": everything[-1]["event_id"], "newest": 3}).json() == []  # paging forward from the newest page
    for newest_value in (0, -1, 1001):
        assert client.get(path, params={"newest": newest_value}).status_code == 422


# Task, path and replica


def test_verdicts_and_run_records_carry_their_task_path_and_replica(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    a0, a1, _ = seed_tasks(stores, campaign_id)
    verdicts = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts").json()
    assert [(verdict["task_id"], verdict["path"], verdict["replica_index"]) for verdict in verdicts] == [(a0.task_id, "0/0/0.0", 0), (a1.task_id, "1/0/0.0", 0)]
    records = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/run-records").json()
    assert [(record["task_id"], record["path"]) for record in records] == [(a0.task_id, "0/0/0.0"), (a1.task_id, "1/0/0.0")]
    assert [verdict["task_id"] for verdict in client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts", params={"task_id": a1.task_id}).json()] == [a1.task_id]
    assert len(client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/run-records", params={"task_id": a0.task_id}).json()) == 1


def test_the_csv_has_the_path_and_replica_beside_the_task_id(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    a0, a1, _ = seed_tasks(stores, campaign_id)
    response = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts", params={"format": "csv"})
    header = response.text.splitlines()[0].split(",")
    assert header[header.index("task_id") + 1 : header.index("task_id") + 3] == ["path", "replica_index"]
    assert [(row["task_id"], row["path"]) for row in csv.DictReader(io.StringIO(response.text))] == [(str(a0.task_id), "0/0/0.0"), (str(a1.task_id), "1/0/0.0")]

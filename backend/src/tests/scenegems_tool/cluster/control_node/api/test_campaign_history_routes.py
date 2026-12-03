"""The Phase 6 campaign routes on a real Postgres (-m postgres): kind and origin, the list rows, delete, the tasks of a step with their outputs, findings and the step filters."""

import csv
import io
import json

import pytest
from starlette.testclient import TestClient

from scenegems_tool.cluster.control_node.api.control_node_apps import create_operator_app
from scenegems_tool.cluster.control_node.control_node_artifacts import ControlNodeArtifacts
from scenegems_tool.cluster.control_node.control_plane import ControlPlane
from scenegems_tool.cluster.control_node.scheduling.fingerprint_policy import ExpectedFingerprints
from scenegems_tool.cluster.protocol.jobs import JobOutcome, JobType
from scenegems_tool.cluster.protocol.messages import JobResult
from scenegems_tool.cluster.protocol.routes import ARTIFACTS_PATH, CAMPAIGNS_PATH
from scenegems_tool.persistence.artifacts.file_artifact_store import FileArtifactStore
from scenegems_tool.persistence.artifacts.recorded_artifacts import RecordedArtifacts
from scenegems_tool.persistence.schema import CampaignActualState, MonitorImplementation, PipelineStage, RunSource, StepKind, TaskState, TaskStep, VerdictState
from scenegems_tool.persistence.stores import AssuranceStores, JobStore, NewRunRecord, NewTask, NewVerdict, WorkerNodeStore
from tests.scenegems_tool.cluster.control_node.api.test_campaign_routes import CLASS_A, CLASS_B, JSON, YAML, small_config
from tests.scenegems_tool.cluster.control_node.conftest import EXPECTED
from tests.scenegems_tool.cluster.control_node.live.live_browser import LiveBrowser
from tests.scenegems_tool.cluster.payloads import valid_payload
from tests.scenegems_tool.persistence.stores.builders import ManualClock, make_hello, make_submission

pytestmark = pytest.mark.postgres

SCENE_0 = "a0" * 32
SCENE_1 = "a1" * 32
TRAJECTORY_DATA_0 = "b0" * 32
STATE_LOG_0 = "c0" * 32
GONE_CAMPAIGN = "00000000-0000-0000-0000-000000000000"


def scene_document(vessels: int = 2, obstacles: int = 1) -> dict:
    def actor(actor_id: int, vessel: bool) -> list:
        return [{"id": actor_id, "type": "MiniUSV" if vessel else "Buoy", "is_vessel": vessel}, {"x": 0.0, "y": 0.0}]

    return {"_data": [actor(index, True) for index in range(vessels)] + [actor(vessels + index, False) for index in range(obstacles)], "dcpa": None}


def partial_config(steps, **changes) -> str:
    """The small exit campaign as a format 2 config running some steps."""
    return small_config(format=2, name="partial", steps=steps, **changes)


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
def artifacts(tmp_path, stores) -> ControlNodeArtifacts:
    return ControlNodeArtifacts(RecordedArtifacts(FileArtifactStore(tmp_path / "artifacts"), stores.artifacts))


@pytest.fixture
def client(plane, stores, artifacts):
    with TestClient(create_operator_app(plane, assurance=stores, artifacts=artifacts)) as client:
        yield client


def create(client, text=None, **query):
    return client.post(CAMPAIGNS_PATH, content=small_config() if text is None else text, headers=YAML, params=query)


def upload(client, document: dict, kind: str = "scene") -> dict:
    response = client.post(ARTIFACTS_PATH, content=json.dumps(document), headers=JSON, params={"kind": kind})
    assert response.status_code == 201, response.text
    return response.json()


VERDICT_EXTRAS = {"monitor": "post_hoc", "sensitive": False, "early_stop_time_s": None, "margin": None}  # what a row's verdict says beyond its rules and encounters
OVERTAKING_ROLES = {"OS_0 - TS_1": {"OVERTAKING_TO_PORT": {"give_way": ["TS_1"], "stand_on": ["OS_0"]}}}


def _create_task(stores, campaign_id, class_id, step, replica, seed, parent=None, **fields):
    (task,) = stores.tasks.create_tasks(campaign_id, [NewTask(class_id, step, replica, seed, None if parent is None else parent.task_id, None if parent is None else parent.path, **fields)])
    return task


def _move(stores, task, **fields):
    return stores.tasks.move_task(task.task_id, task.version, **fields)


def seed_outputs(stores, campaign_id):
    """Class A: replica 0 completed every step (its scene task, its trajectory task and one simulation task per run, runs 0 and 1, each with a verdict),
    replica 1's scene task dropped with an invalid scene. Class B: replica 0's scene task still generating.
    Returns class A's scene tasks, class B's, the two run records and A's trajectory and simulation tasks."""
    a0 = _create_task(stores, campaign_id, CLASS_A, TaskStep.SCENE_GENERATION, 0, 100)
    a1 = _create_task(stores, campaign_id, CLASS_A, TaskStep.SCENE_GENERATION, 1, 101)
    b0 = _create_task(stores, campaign_id, CLASS_B, TaskStep.SCENE_GENERATION, 0, 200)
    for sha, kind in ((SCENE_0, "scene"), (TRAJECTORY_DATA_0, "trajectory_data"), (STATE_LOG_0, "trajectories")):
        stores.artifacts.insert_if_absent(sha, kind, 100, "application/json")
    a0 = _move(stores, a0, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE, output_artifact=SCENE_0)
    _move(stores, a1, state=TaskState.DROPPED, output_artifact=SCENE_1, reason="the scene generation found no valid scene")
    trajectories = _create_task(stores, campaign_id, CLASS_A, TaskStep.TRAJECTORY_GENERATION, 0, 100, a0, stage=PipelineStage.GENERATE_TRAJECTORIES)
    trajectories = _move(stores, trajectories, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE, output_artifact=TRAJECTORY_DATA_0, output_complete=True)
    simulations = [_create_task(stores, campaign_id, CLASS_A, TaskStep.SIMULATION, 0, 100, trajectories, run_index=index, stage=PipelineStage.SIMULATE) for index in (0, 1)]
    runs = [stores.results.add_run_record(NewRunRecord(task.task_id, task.run_index, None, True, {}, {}, 5, artifacts={"state_log": STATE_LOG_0})) for task in simulations]
    simulations = [_move(stores, task, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE) for task in simulations]
    post_hoc = MonitorImplementation.POST_HOC
    stores.results.add_verdict(NewVerdict(a0.task_id, 0, VerdictState.PASSED, post_hoc, step=StepKind.SCENE, encounters={"OS_0 - TS_1": ["HEAD_ON", "OTHER"], "OS_0 - TS_2": ["OTHER"]}))
    stores.results.add_verdict(
        NewVerdict(
            trajectories.task_id,
            0,
            VerdictState.FAILED,
            post_hoc,
            failed_rules=("OS_0 - TS_1: rule_13",),
            rule_outcomes={"OS_0 - TS_1": {"rule_13": {"failed": 12.0}}},
            first_failure_time_s=12.0,
            step=StepKind.TRAJECTORIES,
        )
    )
    stores.results.add_verdict(
        NewVerdict(
            simulations[0].task_id,
            0,
            VerdictState.FAILED,
            post_hoc,
            failed_rules=("OS_0 - TS_1: rule_8",),
            rule_outcomes={"OS_0 - TS_1": {"rule_8": {"failed": 4.0}}},
            first_failure_time_s=4.0,
            run_record_id=runs[0].run_record_id,
            encounters={"OS_0 - TS_1": ["OVERTAKING_TO_PORT"]},
            encounter_roles=OVERTAKING_ROLES,
        )
    )
    stores.results.add_verdict(NewVerdict(simulations[1].task_id, 1, VerdictState.PASSED, post_hoc, run_record_id=runs[1].run_record_id))
    return a0, a1, b0, runs, trajectories, simulations


# Create


def test_a_campaign_made_without_kind_and_origin_is_a_campaign_without_origin(client):
    view = create(client).json()
    assert view["kind"] == "campaign" and view["origin"] is None
    assert view["steps"] == ["scene_generation", "trajectory_generation", "simulation"] and view["input"] == {"first_step": "scene_generation", "item_count": 0} and view["made_from"] == []


def test_kind_and_origin_come_from_the_query_of_a_yaml_body_or_from_a_json_body(client):
    view = create(client, kind="workbench", origin="trajectory_generation").json()
    assert (view["kind"], view["origin"]) == ("workbench", "trajectory_generation")
    wizard = client.post(CAMPAIGNS_PATH, json={"config": small_config(), "kind": "campaign", "origin": "wizard"}).json()
    assert (wizard["kind"], wizard["origin"]) == ("campaign", "wizard")
    assert create(client, origin="cli").json()["kind"] == "campaign"  # the origin implies its kind
    assert create(client, origin="live_session").json()["kind"] == "workbench"
    assert client.post(CAMPAIGNS_PATH, json={"config": small_config(), "origin": "simulation"}, params={"origin": "scene_generation"}).json()["origin"] == "scene_generation"  # the query wins


@pytest.mark.parametrize(
    "query, fragment",
    [
        ({"kind": "batch"}, '"kind" is one of campaign, workbench'),
        ({"origin": "somewhere"}, '"origin" is one of wizard'),
        ({"kind": "campaign", "origin": "simulation"}, 'origin "simulation" belongs to kind "workbench"'),
        ({"kind": "workbench", "origin": "wizard"}, 'origin "wizard" belongs to kind "campaign"'),
    ],
)
def test_a_kind_or_origin_that_is_unknown_or_does_not_fit_answers_422(client, stores, query, fragment):
    response = create(client, **query)
    assert response.status_code == 422 and fragment in " ".join(response.json()["detail"]["reasons"])
    assert stores.campaigns.list_campaigns() == []


def test_kind_and_origin_do_not_change_the_config_hash(client, stores):
    first, second = create(client, origin="wizard").json(), create(client, kind="workbench", origin="simulation").json()
    versions = [stores.campaigns.config_version(view["campaign_id"]) for view in (first, second)]
    assert versions[0].config_hash == versions[1].config_hash and "kind" not in versions[0].config and "origin" not in versions[0].config


def test_creating_wakes_the_pipeline_engine_when_the_plane_can(client, plane):
    woken = []
    plane.wake_pipeline = lambda: woken.append(1)
    create(client)
    assert woken == [1]
    awaited = []

    async def wake():
        awaited.append(1)

    plane.wake_pipeline = wake
    create(client)
    assert awaited == [1]


def test_creating_works_on_a_plane_without_a_wake(client, plane):
    assert create(client).status_code == 201


def test_a_failed_create_does_not_wake_the_engine(client, plane):
    woken = []
    plane.wake_pipeline = lambda: woken.append(1)
    assert create(client, "scope: [").status_code == 422
    assert woken == []


def test_a_partial_campaign_creates_with_its_steps_and_monitor(client, stores):
    view = create(client, partial_config(["scene_generation", "trajectory_generation"], scene_generation={"monitor": "post_hoc"})).json()
    assert view["steps"] == ["scene_generation", "trajectory_generation"]
    assert stores.campaigns.config_version(view["campaign_id"]).config["scene_generation"]["monitor"] == "post_hoc"


def test_the_input_is_checked_against_the_artifact_store_and_made_from_follows_the_sources(client):
    scene = upload(client, scene_document())
    source = {"campaign_id": "c1", "case_id": 5, "step": "scene_generation"}  # format 2 names a case of an earlier release
    items = [
        {"name": "case 5", "ref": scene, "source": source},
        {"name": "a file", "ref": scene, "source": {"file": "scene.json"}},
        {"name": "case 6", "ref": scene, "source": {**source, "case_id": 6}},
    ]
    view = create(client, partial_config(["trajectory_generation"], scope=[], input={"items": items})).json()
    assert view["input"] == {"first_step": "trajectory_generation", "item_count": 3} and view["made_from"] == ["c1"]
    assert [entry["fec_id"] for entry in view["fecs"]] == ["item/0", "item/1", "item/2"]
    listed = client.get(CAMPAIGNS_PATH).json()[0]
    assert listed["input"] == view["input"] and listed["made_from"] == ["c1"] and listed["steps"] == ["trajectory_generation"]


def test_an_item_whose_artifact_is_missing_answers_422(client):
    missing = {"sha256": "ee" * 32, "size_bytes": 10, "kind": "scene", "media_type": "application/json"}
    response = create(client, partial_config(["trajectory_generation"], scope=[], input={"items": [{"name": "gone", "ref": missing, "source": {"file": "x.json"}}]}))
    assert response.status_code == 422 and "no artifact" in " ".join(response.json()["detail"]["reasons"])


def test_validating_checks_the_input_against_the_artifact_store_too(client):
    scene = upload(client, scene_document())
    text = partial_config(["trajectory_generation"], scope=[], input={"items": [{"name": "case 5", "ref": scene, "source": {"file": "x.json"}}]})
    validated = client.post(f"{CAMPAIGNS_PATH}/validate", content=text, headers=YAML).json()
    assert validated["valid"] is True and [entry["fec_id"] for entry in validated["fecs"]] == ["item/0"]


def test_a_control_node_without_an_artifact_store_refuses_a_config_with_input(plane, stores):
    scene = {"sha256": "ee" * 32, "size_bytes": 10, "kind": "scene", "media_type": "application/json"}
    text = partial_config(["trajectory_generation"], scope=[], input={"items": [{"name": "x", "ref": scene, "source": {"file": "x.json"}}]})
    with TestClient(create_operator_app(plane, assurance=stores)) as client:
        response = create(client, text)
    assert response.status_code == 422 and "no artifact store" in " ".join(response.json()["detail"]["reasons"])


# List


def test_a_list_row_carries_the_totals_and_the_config_fields(client, stores):
    campaign_id = create(client, origin="wizard").json()["campaign_id"]
    seed_outputs(stores, campaign_id)
    (row,) = client.get(CAMPAIGNS_PATH).json()
    assert row["campaign_id"] == campaign_id and row["kind"] == "campaign" and row["origin"] == "wizard"
    assert row["totals"] == {
        "tasks": {"scene_generation": {"active": 1, "complete": 1, "dropped": 1}, "trajectory_generation": {"complete": 1}, "simulation": {"complete": 2}},
        "verdicts": {"scene": {"passed": 1}, "trajectories": {"failed": 1}, "simulation": {"failed": 1, "passed": 1}},
    }
    assert "fecs" not in row  # the detail has the classes, the row stays small


def test_the_list_filters_by_kind_origin_name_and_state_and_counts_the_matches(client, stores):
    wizard = create(client, name="Head-on batch", origin="wizard").json()["campaign_id"]
    cli = create(client, name="Overtaking", origin="cli").json()["campaign_id"]
    scene = create(client, name="Scene run", origin="scene_generation").json()["campaign_id"]
    simulation = create(client, name="Simulation run", origin="simulation").json()["campaign_id"]
    stores.campaigns.set_actual_state(simulation, CampaignActualState.RUNNING)

    def ids(**params):
        response = client.get(CAMPAIGNS_PATH, params=params)
        assert int(response.headers["x-total-count"]) == len(response.json()) or "limit" in params
        return {row["campaign_id"] for row in response.json()}, int(response.headers["x-total-count"])

    assert ids(kind="campaign") == ({wizard, cli}, 2)
    assert ids(kind="workbench") == ({scene, simulation}, 2)
    assert ids(origin="cli") == ({cli}, 1)
    assert ids(origin=["cli", "simulation"]) == ({cli, simulation}, 2)
    assert ids(q="HEAD") == ({wizard}, 1)
    assert ids(q="run") == ({scene, simulation}, 2)
    assert ids(q="100%") == (set(), 0)  # a percent sign is taken literally
    assert ids(kind="workbench", state="running") == ({simulation}, 1)
    assert ids(kind="workbench", limit=1)[1] == 2  # the total counts the filter, not the page
    assert ids(q="")[1] == 4
    assert client.get(CAMPAIGNS_PATH, params={"kind": "bogus"}).status_code == 422
    assert client.get(CAMPAIGNS_PATH, params={"origin": "bogus"}).status_code == 422


def test_a_campaign_made_before_phase_six_lists_without_an_origin(client, stores, session_factory):
    from sqlalchemy import text

    campaign_id = create(client).json()["campaign_id"]
    with session_factory() as session, session.begin():
        session.execute(text("update campaign set origin = null where id = :id"), {"id": campaign_id})
    (row,) = client.get(CAMPAIGNS_PATH).json()
    assert row["origin"] is None and row["kind"] == "campaign"


# Show


def test_the_detail_carries_kind_origin_and_the_config_fields(client):
    created = create(client, partial_config(["scene_generation"]), origin="cli").json()
    detail = client.get(f"{CAMPAIGNS_PATH}/{created['campaign_id']}").json()
    assert (detail["kind"], detail["origin"], detail["steps"], detail["input"]) == ("campaign", "cli", ["scene_generation"], {"first_step": "scene_generation", "item_count": 0})
    assert detail["totals"]["fecs"] == 2 and "tasks" not in detail["totals"]  # the detail keeps its own totals


# Delete


def test_deleting_a_final_campaign_answers_204_and_removes_it(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_outputs(stores, campaign_id)
    stores.campaigns.set_actual_state(campaign_id, CampaignActualState.COMPLETED)
    response = client.delete(f"{CAMPAIGNS_PATH}/{campaign_id}")
    assert response.status_code == 204 and response.content == b""
    assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}").status_code == 404
    assert client.get(CAMPAIGNS_PATH).json() == []
    assert client.delete(f"{CAMPAIGNS_PATH}/{campaign_id}").status_code == 404


@pytest.mark.parametrize("state", [CampaignActualState.CREATED, CampaignActualState.RUNNING, CampaignActualState.STALLED])
def test_deleting_a_campaign_that_is_not_final_answers_409(client, stores, state):
    campaign_id = create(client).json()["campaign_id"]
    stores.campaigns.set_actual_state(campaign_id, state)
    response = client.delete(f"{CAMPAIGNS_PATH}/{campaign_id}")
    assert response.status_code == 409 and "only a stopped or completed campaign can be deleted" in response.json()["detail"]
    assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}").status_code == 200


def test_a_stopped_campaign_is_deleted_and_its_artifacts_are_released(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_outputs(stores, campaign_id)
    stores.campaigns.set_actual_state(campaign_id, CampaignActualState.STOPPED)
    assert client.delete(f"{CAMPAIGNS_PATH}/{campaign_id}").status_code == 204


def test_deleting_an_unknown_campaign_answers_404(client):
    assert client.delete(f"{CAMPAIGNS_PATH}/no-such").status_code == 404


def test_a_control_node_without_stores_answers_503_to_a_delete(plane):
    with TestClient(create_operator_app(plane)) as client:
        assert client.delete(f"{CAMPAIGNS_PATH}/c1").status_code == 503


# Outputs


def test_the_tasks_of_a_step_carry_the_verdict_and_the_artifact(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    a0, a1, b0, _runs, _trajectories, _simulations = seed_outputs(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"

    scenes = client.get(path, params={"step": "scene_generation"})
    assert scenes.status_code == 200 and scenes.headers["x-total-count"] == "3"
    first, dropped, running = scenes.json()
    assert first["task_id"] == a0.task_id and first["fec_id"] == CLASS_A and first["path"] == "0" and first["state"] == "complete"
    assert first["artifact"] == {"sha256": SCENE_0, "size_bytes": 100, "kind": "scene", "media_type": "application/json", "pointer": None}
    assert first["valid"] is True and first["complete"] is None
    assert first["verdict"] == {
        "state": "passed",
        "failed_rules": [],
        "first_failure_time_s": None,
        "encounters": {"OS_0 - TS_1": ["HEAD_ON", "OTHER"], "OS_0 - TS_2": ["OTHER"]},
        "encounter_roles": None,
        **VERDICT_EXTRAS,
    }
    assert (first["run_index"], first["repeats"], first["run_record_id"], first["input_source"]) == (None, 0, None, None)
    assert dropped["task_id"] == a1.task_id and dropped["valid"] is False and dropped["reason"] == "the scene generation found no valid scene"
    assert dropped["artifact"] is None  # the invalid scene has no artifact record
    assert running["task_id"] == b0.task_id and running["artifact"] is None and running["verdict"] is None

    (trajectories,) = client.get(path, params={"step": "trajectory_generation"}).json()[:1]
    assert trajectories["artifact"]["kind"] == "trajectory_data" and trajectories["artifact"]["pointer"] == "/trajectories"
    assert trajectories["complete"] is True
    assert trajectories["verdict"] == {"state": "failed", "failed_rules": ["OS_0 - TS_1: rule_13"], "first_failure_time_s": 12.0, "encounters": None, "encounter_roles": None, **VERDICT_EXTRAS}
    assert (first["tries"], first["retried"], first["try_seed"], first["timeout_s"]) == (0, False, 100, 60), "no job of it was recorded; format 1 names the scene time limit in its domain"
    assert (first["started_at"], first["finished_at"], first["runtime_s"], first["total_runtime_s"]) == (None, None, None, None)


def test_simulation_tasks_are_one_row_per_run_with_its_record_and_verdict(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    _a0, _a1, _b0, runs, _trajectories, simulations = seed_outputs(stores, campaign_id)
    response = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks", params={"step": "simulation", "fec_id": CLASS_A})
    assert response.headers["x-total-count"] == "2"
    first, second = response.json()
    assert [(row["task_id"], row["run_index"], row["path"], row["run_record_id"], row["repeats"]) for row in (first, second)] == [
        (simulations[0].task_id, 0, "0/0/0.0", runs[0].run_record_id, 1),
        (simulations[1].task_id, 1, "0/0/1.0", runs[1].run_record_id, 1),
    ]
    assert first["artifact"]["sha256"] == STATE_LOG_0 and first["artifact"]["kind"] == "trajectories" and first["artifact"]["pointer"] is None
    assert first["verdict"] == {
        "state": "failed",
        "failed_rules": ["OS_0 - TS_1: rule_8"],
        "first_failure_time_s": 4.0,
        "encounters": {"OS_0 - TS_1": ["OVERTAKING_TO_PORT"]},
        "encounter_roles": OVERTAKING_ROLES,
        **VERDICT_EXTRAS,
    }
    assert second["verdict"] == {"state": "passed", "failed_rules": [], "first_failure_time_s": None, "encounters": None, "encounter_roles": None, **VERDICT_EXTRAS}


# Tries, runtimes, filters and sorts of a step's tasks


def _ran(job_store, clock, task, stores, campaign_id, key, stage, try_index=0, seconds=5, outcome=JobOutcome.SUCCEEDED, **payload):
    """A job of the task's try that a worker node accepted and ended after the given seconds; returns the job id."""
    job_type = {PipelineStage.GENERATE_SCENE: JobType.SCENE_GENERATION, PipelineStage.SIMULATE: JobType.SIMULATION}[stage]
    job = job_store.submit(make_submission(job_type, idempotency_key=key, max_attempts=1, payload=valid_payload(job_type, **payload))).job
    stores.pipeline.add_intent(campaign_id, task.task_id, stage, key, task.run_index, None if task.run_index is None else 0, {"job_type": job_type.value}, try_index)
    stores.pipeline.link_job(key, job.job_id)
    lease = job_store.claim_next("worker-node-a", 600)
    assert lease.job.job_id == job.job_id
    job_store.accept(lease.lease_id, 600)
    clock.advance(seconds)
    error = None if outcome == JobOutcome.SUCCEEDED else "no valid scene"
    job_store.report_result(JobResult(lease_id=lease.lease_id, job_id=job.job_id, idempotency_key=key, outcome=outcome, result={}, error=error, retryable=False))
    return job.job_id


@pytest.fixture
def worked(client, stores, plane, session_factory, clock):
    """seed_outputs with jobs: scene task a0 ran two tries (3 s failed, then 5 s), the dropped a1 one try of 2 s, the simulation of run 0 one of 7 s."""
    campaign_id = create(client).json()["campaign_id"]
    a0, a1, b0, _runs, _trajectories, simulations = seed_outputs(stores, campaign_id)
    WorkerNodeStore(session_factory, clock).register(make_hello("worker-node-a", slots={JobType.SCENE_GENERATION: 1, JobType.SIMULATION: 1}))
    jobs = plane.jobs
    first = _ran(jobs, clock, a0, stores, campaign_id, "a0-scene", PipelineStage.GENERATE_SCENE, seconds=3, outcome=JobOutcome.FAILED, seed=100, timeout_s=60)
    clock.advance(10)
    second = _ran(jobs, clock, a0, stores, campaign_id, "a0-scene:try:1", PipelineStage.GENERATE_SCENE, try_index=1, seconds=5, seed=1048676, timeout_s=60)
    _ran(jobs, clock, a1, stores, campaign_id, "a1-scene", PipelineStage.GENERATE_SCENE, seconds=2, seed=101)
    _ran(jobs, clock, simulations[0], stores, campaign_id, "a0-run0", PipelineStage.SIMULATE, seconds=7, seed=100)
    return campaign_id, a0, a1, b0, simulations, (first, second)


def test_the_tasks_of_a_step_carry_their_tries_and_runtimes(client, worked):
    campaign_id, a0, a1, b0, _simulations, _jobs = worked
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"
    retried, once, waiting = client.get(path, params={"step": "scene_generation"}).json()
    assert (retried["task_id"], retried["tries"], retried["retried"], retried["try_seed"], retried["timeout_s"]) == (a0.task_id, 2, True, 100 + 2**20, 60)
    assert (retried["runtime_s"], retried["total_runtime_s"]) == (18.0, 8.0), "from the first start to the last end, and what the worker node spent on both tries"
    assert retried["started_at"] is not None and retried["finished_at"] > retried["started_at"]
    assert (once["task_id"], once["tries"], once["retried"], once["try_seed"], once["runtime_s"], once["total_runtime_s"]) == (a1.task_id, 1, False, 101, 2.0, 2.0)
    assert (waiting["task_id"], waiting["tries"], waiting["runtime_s"], waiting["total_runtime_s"]) == (b0.task_id, 0, None, None)
    run0, run1 = client.get(path, params={"step": "simulation"}).json()
    assert (run0["tries"], run0["try_seed"], run0["runtime_s"], run0["timeout_s"]) == (1, 100, 7.0, None), "a run without a time limit of its own takes its stack's"
    assert (run1["tries"], run1["runtime_s"]) == (0, None)


def test_the_tasks_of_a_step_are_narrowed_by_retries_monitor_result_run_and_sensitivity(client, worked):
    campaign_id, a0, a1, b0, simulations, _jobs = worked
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"

    def ids(step, **params):
        response = client.get(path, params={"step": step, **params})
        assert response.status_code == 200, response.text
        found = [row["task_id"] for row in response.json()]
        assert int(response.headers["x-total-count"]) == len(found)
        return found

    assert ids("scene_generation", retried="true") == [a0.task_id]
    assert ids("scene_generation", retried="false") == [a1.task_id, b0.task_id]
    assert ids("scene_generation", monitor_result="passed") == [a0.task_id]
    assert ids("scene_generation", monitor_result="none") == [a1.task_id, b0.task_id]
    assert ids("scene_generation", monitor_result=["passed", "none"], state="dropped") == [a1.task_id]
    assert ids("simulation", monitor_result="failed") == [simulations[0].task_id]
    assert ids("simulation", run_index=1) == [simulations[1].task_id]
    assert ids("simulation", sensitive="false") == [task.task_id for task in simulations] and ids("simulation", sensitive="true") == []
    assert ids("scene_generation", sensitive="false") == [a0.task_id], "a task without a verdict is neither"
    limited = client.get(path, params={"step": "scene_generation", "retried": "false", "limit": 1})
    assert len(limited.json()) == 1 and limited.headers["x-total-count"] == "2"
    assert client.get(path, params={"step": "scene_generation", "monitor_result": "bogus"}).status_code == 422


def test_the_tasks_of_a_step_are_narrowed_to_those_that_failed_every_or_any_named_rule(client, worked):
    campaign_id, _a0, _a1, _b0, simulations, _jobs = worked
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"

    def rows(step, **params):
        response = client.get(path, params={"step": step, **params})
        assert response.status_code == 200, response.text
        assert int(response.headers["x-total-count"]) == len(response.json())
        return response.json()

    assert [row["task_id"] for row in rows("simulation", failed_rule="rule_8")] == [simulations[0].task_id]
    assert rows("simulation", failed_rule=["rule_8", "rule_13"]) == [], "every named rule by default"
    assert rows("simulation", failed_rule=["rule_8", "rule_13"], failed_rule_match="all") == []
    assert [row["task_id"] for row in rows("simulation", failed_rule=["rule_8", "rule_13"], failed_rule_match="any")] == [simulations[0].task_id]
    assert [row["verdict"]["failed_rules"] for row in rows("trajectory_generation", failed_rule="rule_13")] == [["OS_0 - TS_1: rule_13"]]
    assert rows("simulation", failed_rule="rule_99") == [] and rows("scene_generation", failed_rule="rule_8") == []
    assert len(rows("simulation", failed_rule_match="any")) == 2, "a match without rules narrows nothing"
    assert client.get(path, params={"step": "simulation", "failed_rule": "rule_8", "failed_rule_match": "some"}).status_code == 422


def test_the_tasks_of_a_step_are_narrowed_by_a_rule_filter(client, worked):
    campaign_id, _a0, _a1, _b0, simulations, _jobs = worked
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"

    def ids(step, *conditions, match="all"):
        response = client.get(path, params={"step": step, "rule_filter": json.dumps({"match": match, "conditions": list(conditions)})})
        assert response.status_code == 200, response.text
        assert int(response.headers["x-total-count"]) == len(response.json())
        return [row["task_id"] for row in response.json()]

    failed, passed = simulations[0].task_id, simulations[1].task_id  # failed "OS_0 - TS_1: rule_8", passed
    assert ids("simulation", {"vessel": "own_ship"}) == [failed] and ids("simulation", {"vessel": "target_ship", "scope": "pair", "rules": ["rule_8"]}) == [failed]
    assert ids("simulation", {"vessel": "own_ship", "outcome": "not_failed"}) == [passed]
    assert ids("simulation", {"scope": "maneuver"}, {"vessel": "TS_1"}, match="any") == [failed] and ids("simulation", {"scope": "maneuver"}, {"vessel": "TS_1"}) == []
    assert ids("simulation", {"outcome": "passed"}) == [], "the passed run's verdict holds no rule outcomes"
    with_rule = client.get(path, params={"step": "simulation", "failed_rule": "rule_8", "rule_filter": json.dumps({"conditions": [{"outcome": "not_failed"}]})})
    assert with_rule.json() == [], "the failed rules and the rule filter both narrow"
    bad = client.get(path, params={"step": "simulation", "rule_filter": '{"conditions": [{"outcome": "won"}]}'})
    assert bad.status_code == 422 and "rule_filter: condition 1: outcome is one of" in bad.text
    assert client.get(path, params={"step": "simulation", "rule_filter": "{"}).status_code == 422
    assert client.get(path, params={"rule_filter": '{"conditions": [{}]}'}).status_code == 422, "only with a step"


def test_the_tasks_of_a_step_are_sorted_with_the_tasks_without_the_value_last(client, worked):
    campaign_id, a0, a1, b0, simulations, _jobs = worked
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"
    ids = lambda step, **params: [row["task_id"] for row in client.get(path, params={"step": step, **params}).json()]  # noqa: E731
    assert ids("scene_generation", sort="runtime") == [a1.task_id, a0.task_id, b0.task_id]
    assert ids("scene_generation", sort="runtime", order="desc") == [a0.task_id, a1.task_id, b0.task_id], "the task that has not ended is last either way"
    assert ids("scene_generation", sort="tries", order="desc") == [a0.task_id, a1.task_id, b0.task_id]
    assert ids("scene_generation", sort="tries") == [b0.task_id, a1.task_id, a0.task_id]
    assert ids("scene_generation", sort="path", order="desc") == [b0.task_id, a1.task_id, a0.task_id]
    assert ids("simulation", sort="monitor_result") == [simulations[0].task_id, simulations[1].task_id], "failed first"
    assert ids("simulation", sort="monitor_result", order="desc") == [simulations[1].task_id, simulations[0].task_id]
    assert ids("simulation", sort="first_failure", order="desc") == [simulations[0].task_id, simulations[1].task_id], "the passed run has no failure time: last"
    assert client.get(path, params={"step": "simulation", "sort": "seed"}).status_code == 422
    assert client.get(path, params={"step": "simulation", "order": "sideways"}).status_code == 422


def test_filters_and_sorts_need_a_step(client, worked):
    campaign_id = worked[0]
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"
    for params in ({"retried": "true"}, {"monitor_result": "failed"}, {"failed_rule": "rule_8"}, {"run_index": 0}, {"sensitive": "true"}, {"sort": "runtime"}, {"order": "desc"}):
        refused = client.get(path, params=params)
        assert refused.status_code == 422 and "name the step" in refused.json()["detail"], params
    assert client.get(path).status_code == 200


def test_a_task_shows_each_try_with_its_seed_time_limit_and_executions(client, worked):
    campaign_id, a0, _a1, _b0, _simulations, (first_job, second_job) = worked
    detail = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks/{a0.task_id}").json()
    first, second = detail["jobs"]
    assert [(job["try_index"], job["job_id"], job["seed"], job["timeout_s"]) for job in (first, second)] == [(0, first_job, 100, 60), (1, second_job, 1048676, 60)]
    (failed,), (succeeded,) = first["executions"], second["executions"]
    assert (failed["attempt"], failed["worker_node_id"], failed["runtime_s"], failed["outcome"], failed["error"]) == (1, "worker-node-a", 3.0, "failed", "no valid scene")
    assert (succeeded["attempt"], succeeded["runtime_s"], succeeded["outcome"], succeeded["error"]) == (1, 5.0, "succeeded", None)
    assert failed["started_at"] < failed["ended_at"] < succeeded["started_at"]


def test_findings_count_the_tries_and_the_retried_tasks_of_a_step(client, worked):
    campaign_id = worked[0]
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/findings"
    assert client.get(path, params={"step": "scene_generation"}).json()["tries"] == {"count": 3, "tasks_retried": 1}
    assert client.get(path, params={"step": "simulation"}).json()["tries"] == {"count": 1, "tasks_retried": 0}
    assert client.get(path, params={"step": "trajectory_generation"}).json()["tries"] == {"count": 0, "tasks_retried": 0}


def test_the_verdict_route_carries_the_vessel_roles(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_outputs(stores, campaign_id)
    verdicts = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts", params={"step": "simulation"}).json()
    assert [verdict["encounter_roles"] for verdict in verdicts] == [OVERTAKING_ROLES, None]


def test_the_tasks_of_a_step_are_filtered_by_state_and_paged(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_outputs(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"
    dropped = client.get(path, params={"step": "scene_generation", "state": "dropped"})
    assert [row["state"] for row in dropped.json()] == ["dropped"] and dropped.headers["x-total-count"] == "1"
    both = client.get(path, params={"step": "scene_generation", "state": ["dropped", "active"]})
    assert both.headers["x-total-count"] == "2"
    page = client.get(path, params={"step": "scene_generation", "limit": 1, "offset": 1})
    assert len(page.json()) == 1 and page.headers["x-total-count"] == "3"
    assert client.get(path, params={"step": "scene_generation", "fec_id": CLASS_B}).headers["x-total-count"] == "1"
    assert client.get(path, params={"step": "scene_generation", "state": "bogus"}).status_code == 422


def test_an_input_source_reads_empty_once_its_campaign_was_deleted(client, stores):
    source = create(client).json()["campaign_id"]
    stores.campaigns.set_actual_state(source, CampaignActualState.COMPLETED)
    scene = upload(client, scene_document())
    items = [
        {"name": "from the source", "ref": scene, "source": {"campaign_id": source, "case_id": 1, "step": "scene_generation"}},  # format 2
        {"name": "from a file", "ref": scene, "source": {"file": "scene.json"}},
    ]
    made = create(client, partial_config(["trajectory_generation"], scope=[], input={"items": items})).json()["campaign_id"]
    trajectories = TaskStep.TRAJECTORY_GENERATION  # the first step of this campaign
    created = [
        _create_task(stores, made, f"item/{index}", trajectories, 0, index + 1, stage=PipelineStage.GENERATE_TRAJECTORIES, input_artifact=scene["sha256"], input_source=item["source"])
        for index, item in enumerate(items)
    ]
    detail = client.get(f"{CAMPAIGNS_PATH}/{made}/tasks/{created[1].task_id}").json()
    assert (detail["input_artifact"], detail["input_source"]) == (scene["sha256"], {"file": "scene.json"})  # what the task started from
    path = f"{CAMPAIGNS_PATH}/{made}/tasks"
    sources = [row["input_source"] for row in client.get(path, params={"step": "trajectory_generation"}).json()]
    assert sources == [items[0]["source"], {"file": "scene.json"}]
    assert client.delete(f"{CAMPAIGNS_PATH}/{source}").status_code == 204
    sources = [row["input_source"] for row in client.get(path, params={"step": "trajectory_generation"}).json()]
    assert sources == [{}, {"file": "scene.json"}]
    assert [row["input_source"] for row in client.get(path).json()] == [{}, {"file": "scene.json"}], "without a step too"


def test_the_tasks_of_a_step_need_a_known_step_that_the_campaign_runs(client, stores):
    campaign_id = create(client, partial_config(["scene_generation"])).json()["campaign_id"]
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"
    assert client.get(path).json() == []  # no step: every task, and there is none yet
    assert client.get(path, params={"step": "scene"}).status_code == 422  # the verdict step name is not an API step
    refused = client.get(path, params={"step": "simulation"})
    assert refused.status_code == 422 and "does not run simulation" in refused.json()["detail"]
    assert client.get(path, params={"step": "scene_generation"}).json() == []
    assert client.get(f"{CAMPAIGNS_PATH}/no-such/tasks", params={"step": "simulation"}).status_code == 404
    assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/outputs", params={"step": "scene_generation"}).status_code in (404, 405), "the tasks took the outputs' place"


# Findings


def test_findings_summarize_a_step(client, stores):
    campaign_id = create(client, partial_config(["scene_generation", "trajectory_generation", "simulation"], scene_generation={"monitor": "post_hoc"})).json()["campaign_id"]
    seed_outputs(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/findings"

    scene = client.get(path, params={"step": "scene_generation"}).json()
    assert scene["step"] == "scene_generation" and scene["monitored"] is True  # the config monitors the scenes
    assert scene["tasks"] == {"active": 1, "complete": 1, "dropped": 1} and scene["outputs"] == {"count": 2, "valid": 1, "complete": 1}  # the task still generating has no output yet
    assert scene["verdicts"] == {"passed": 1, "failed": 0, "unmonitored": 0} and scene["failed_rules"] == []
    assert scene["encounter_types"] == {"HEAD_ON": 1, "OTHER": 1}  # the pairs by their first encounter type, OTHER included
    assert {entry["fec_id"]: (entry["tasks"], entry["passed"], entry["failed"]) for entry in scene["fecs"]}[CLASS_A] == (2, 1, 0)

    trajectories = client.get(path, params={"step": "trajectory_generation"}).json()
    assert trajectories["monitored"] is False  # the config's trajectory monitor is empty: statistics only, whatever the rows hold
    assert trajectories["verdicts"] == {"passed": 0, "failed": 0, "unmonitored": 0} and trajectories["failed_rules"] == [] and trajectories["encounter_types"] == {}
    assert trajectories["durations_s"] == {"median": None, "p90": None}

    simulation = client.get(path, params={"step": "simulation"}).json()
    assert simulation["monitored"] is True and simulation["verdicts"] == {"passed": 1, "failed": 1, "unmonitored": 0}
    assert simulation["encounter_types"] == {"OVERTAKING_TO_PORT": 1}
    assert simulation["failed_rules"] == [{"rule": "rule_8", "count": 1, "first_failure_time_s": {"min": 4.0, "median": 4.0}, "scope": "pair"}]


def test_findings_use_the_config_to_tell_whether_a_step_is_monitored(client, stores):
    monitored = create(client, partial_config(["scene_generation", "trajectory_generation"], trajectories={"generator": "straight", "timespan_s": 60, "monitor": "post_hoc"})).json()["campaign_id"]
    seed_outputs(stores, monitored)
    findings = client.get(f"{CAMPAIGNS_PATH}/{monitored}/findings", params={"step": "trajectory_generation"}).json()
    assert findings["monitored"] is True and findings["verdicts"] == {"passed": 0, "failed": 1, "unmonitored": 0}
    assert findings["failed_rules"] == [{"rule": "rule_13", "count": 1, "first_failure_time_s": {"min": 12.0, "median": 12.0}, "scope": "pair"}]


def test_findings_need_a_known_step_that_the_campaign_runs(client):
    campaign_id = create(
        client,
        partial_config(
            ["simulation"], scope=[], input={"items": [{"name": "t", "ref": upload(client, {"scene_list": [scene_document()], "time_step": 5}, "trajectories"), "source": {"file": "t.json"}}]}
        ),
    ).json()["campaign_id"]
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/findings"
    assert client.get(path).status_code == 422
    assert client.get(path, params={"step": "trajectories"}).status_code == 422
    assert "does not run scene_generation" in client.get(path, params={"step": "scene_generation"}).json()["detail"]
    assert client.get(path, params={"step": "simulation"}).status_code == 200
    assert client.get(f"{CAMPAIGNS_PATH}/no-such/findings", params={"step": "simulation"}).status_code == 404


# Verdicts and run records


def test_verdicts_carry_their_step_and_filter_on_it(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_outputs(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts"
    every = client.get(path)
    assert [(row["step"], row["run_index"]) for row in every.json()] == [("scene", 0), ("trajectories", 0), ("simulation", 0), ("simulation", 1)]
    for step, count in (("scene", 1), ("trajectories", 1), ("simulation", 2)):
        response = client.get(path, params={"step": step})
        assert len(response.json()) == count and response.headers["x-total-count"] == str(count) and {row["step"] for row in response.json()} == {step}
    assert client.get(path, params={"step": "trajectories", "state": "passed"}).json() == []
    assert client.get(path, params={"step": "scene_generation"}).status_code == 422  # the verdict step names are scene, trajectories and simulation


def test_the_verdict_csv_has_a_step_column_and_filters_on_it(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    seed_outputs(stores, campaign_id)
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/verdicts"
    rows = list(csv.DictReader(io.StringIO(client.get(path, params={"format": "csv"}).text)))
    assert [row["step"] for row in rows] == ["scene", "trajectories", "simulation", "simulation"]
    only = client.get(path, params={"format": "csv", "step": "simulation", "limit": 1})
    assert [row["step"] for row in csv.DictReader(io.StringIO(only.text))] == ["simulation"]


def test_run_records_carry_their_source_and_may_have_no_generator(client, stores):
    campaign_id = create(client).json()["campaign_id"]
    _a0, _a1, _b0, _runs, _trajectories, simulations = seed_outputs(stores, campaign_id)
    stores.results.add_run_record(NewRunRecord(simulations[1].task_id, 1, None, True, {}, {}, 5, repeat_index=1, source=RunSource.LIVE_SESSION))
    records = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/run-records").json()
    assert [(record["run_index"], record["repeat_index"], record["source"], record["trajectory_generator"]) for record in records] == [
        (0, 0, "job", None),
        (1, 0, "job", None),
        (1, 1, "live_session", None),
    ]
    detail = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks/{simulations[1].task_id}").json()
    assert {record["source"] for record in detail["run_records"]} == {"job", "live_session"}
    assert detail["verdict"]["step"] == "simulation" and [parent["step"] for parent in detail["parents"]] == ["scene_generation", "trajectory_generation"]


# The campaigns topic of the live channel


def test_the_campaigns_topic_hears_of_creates_controls_and_deletes_from_the_routes(client, stores):
    browser = LiveBrowser(client)
    try:
        assert browser.subscribe("campaigns") == {}
        created = create(client, origin="wizard", name="watched").json()
        row = browser.expect_update("campaigns")["campaign"]
        assert (row["campaign_id"], row["name"], row["origin"], row["desired_state"]) == (created["campaign_id"], "watched", "wizard", "paused")
        assert row["totals"] == {"tasks": {}, "verdicts": {}}

        client.post(f"{CAMPAIGNS_PATH}/{created['campaign_id']}/start")
        assert browser.expect_update("campaigns")["campaign"]["desired_state"] == "running"

        stores.campaigns.set_actual_state(created["campaign_id"], CampaignActualState.STOPPED)
        assert client.delete(f"{CAMPAIGNS_PATH}/{created['campaign_id']}").status_code == 204
        assert browser.expect_update("campaigns") == {"deleted": created["campaign_id"]}
        assert browser.drain() == []  # nothing else was sent
    finally:
        browser.close()


def test_a_refused_delete_and_a_failed_create_send_nothing(client, stores):
    browser = LiveBrowser(client)
    try:
        browser.subscribe("campaigns")
        campaign_id = create(client).json()["campaign_id"]
        browser.expect_update("campaigns")
        assert client.delete(f"{CAMPAIGNS_PATH}/{campaign_id}").status_code == 409
        assert create(client, "scope: [").status_code == 422
        assert browser.drain() == []
    finally:
        browser.close()


# Edge case generation

EDGE_CASES = {
    "format": 3,
    "name": "edge cases",
    "steps": ["edge_case_generation", "scene_generation"],
    "edge_case_generation": {"specification": "class OS.\nclass TS.\n", "scope": "TS = 1..2"},
}


def create_edge_case_campaign(client, **changes):
    response = client.post(CAMPAIGNS_PATH, content=json.dumps({"config": {**EDGE_CASES, **changes}, "kind": "workbench", "origin": "edge_case_generation"}), headers=JSON)
    assert response.status_code == 201, response.text
    return response.json()


def _edge_case_generation_task(stores, campaign_id):
    return _create_task(stores, campaign_id, "edge_case_generation", TaskStep.EDGE_CASE_GENERATION, 0, 7, scope_index=0, stage=PipelineStage.GENERATE_EDGE_CASES)


def seed_generated_fecs(stores, campaign_id, texts=("OS(os).\nTS(ts1).\n", "OS(os).\nTS(ts1).\nTS(ts2).\n")):
    """The edge case generation task, complete, and one class per text with its artifact record and found_by, as the engine leaves them."""
    import hashlib

    from scenegems_tool.assurance.campaign.campaign_inputs import generated_class_spec
    from scenegems_tool.subsystems.edge_case_generation.edge_cases import count_instances

    edge_case_generation = _edge_case_generation_task(stores, campaign_id)
    specs = []
    for index, text in enumerate(texts):
        data = text.encode("utf-8")
        sha = hashlib.sha256(data).hexdigest()
        stores.artifacts.insert_if_absent(sha, "functional_scenario", len(data), "text/plain; charset=utf-8")
        found_by = [{"task_id": edge_case_generation.task_id, "path": edge_case_generation.path, "scope_index": 0, "replica_index": 0, "index": index}]
        specs.append(generated_class_spec(0, 0, index, sha, *count_instances(text), 1, found_by))
    stores.tasks.add_classes(campaign_id, specs)
    edge_case_generation = _move(stores, edge_case_generation, stage=PipelineStage.VERDICT, state=TaskState.COMPLETE)
    return edge_case_generation, specs


def test_an_edge_case_entry_is_created_with_its_origin_and_first_step(client, stores):
    created = create_edge_case_campaign(client)
    assert (created["kind"], created["origin"], created["steps"], created["input"]) == (
        "workbench",
        "edge_case_generation",
        EDGE_CASES["steps"],
        {"first_step": "edge_case_generation", "item_count": 0},
    )
    (record,) = stores.tasks.list_classes(created["campaign_id"])
    assert (record.class_id, record.vessel_count) == ("edge_case_generation", 0)
    listed = client.get(CAMPAIGNS_PATH, params={"origin": "edge_case_generation"})
    assert [row["campaign_id"] for row in listed.json()] == [created["campaign_id"]]


def test_the_totals_of_an_edge_case_entry_count_the_generated_fecs_and_their_tasks_not_the_edge_case_generation(client, stores):
    campaign_id = create_edge_case_campaign(client)["campaign_id"]
    path = f"{CAMPAIGNS_PATH}/{campaign_id}"

    def row():
        (listed,) = client.get(CAMPAIGNS_PATH, params={"origin": "edge_case_generation"}).json()
        return listed["totals"]

    # While it generates edge cases there is no FEC and no scenario's task yet
    _edge_case_generation_task(stores, campaign_id)
    edge_case_campaign = client.get(path).json()
    assert [entry["fec_id"] for entry in edge_case_campaign["fecs"]] == ["edge_case_generation"], "the edge case generation is still listed among the FECs"
    assert {key: edge_case_campaign["totals"][key] for key in ("fecs", "replicas", "complete", "in_flight")} == {"fecs": 0, "replicas": 0, "complete": 0, "in_flight": 0}
    assert row()["tasks"] == {"edge_case_generation": {"active": 1}}, "the row counts every task, the edge case generation's too"

    other = create_edge_case_campaign(client)["campaign_id"]
    _, specs = seed_generated_fecs(stores, other)
    task = _create_task(stores, other, specs[0].class_id, TaskStep.SCENE_GENERATION, 0, 1)
    _move(stores, task, state=TaskState.FAILED, reason="generate_scene job failed")
    generated_fecs = client.get(f"{CAMPAIGNS_PATH}/{other}").json()
    assert [entry["fec_id"] for entry in generated_fecs["fecs"]] == ["edge_case_generation", *(spec.class_id for spec in specs)]
    totals = generated_fecs["totals"]
    assert (totals["fecs"], totals["replicas"], totals["complete"]) == (len(specs), sum(spec.replicas for spec in specs), 0), "the complete edge case generation is no complete task of a FEC"
    rows = {listed["campaign_id"]: listed["totals"] for listed in client.get(CAMPAIGNS_PATH, params={"origin": "edge_case_generation"}).json()}
    assert rows[other]["tasks"] == {"edge_case_generation": {"complete": 1}, "scene_generation": {"failed": 1}}


def test_the_edge_case_generation_tasks_are_the_rows_of_their_step_and_the_fecs_they_found_name_them(client, stores):
    campaign_id = create_edge_case_campaign(client)["campaign_id"]
    path = f"{CAMPAIGNS_PATH}/{campaign_id}/tasks"
    empty = client.get(path, params={"step": "edge_case_generation"})
    assert (empty.status_code, empty.json(), empty.headers["x-total-count"]) == (200, [], "0")  # nothing until the edge case generation task starts
    edge_case_generation, specs = seed_generated_fecs(stores, campaign_id)
    response = client.get(path, params={"step": "edge_case_generation"})
    assert response.status_code == 200 and response.headers["x-total-count"] == "1"
    (row,) = response.json()
    assert (row["task_id"], row["fec_id"], row["path"], row["scope_index"], row["state"], row["valid"], row["verdict"]) == (
        edge_case_generation.task_id,
        "edge_case_generation",
        "0.0",
        0,
        "complete",
        True,
        None,
    )
    fecs = {entry["fec_id"]: entry for entry in client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/fecs").json()}
    assert sorted(fecs) == ["edge_case_generation", "generated/0.0/00000", "generated/0.0/00001"]
    first, second = fecs["generated/0.0/00000"], fecs["generated/0.0/00001"]
    assert first["found_by"] == [{"task_id": edge_case_generation.task_id, "path": "0.0", "scope_index": 0, "replica_index": 0, "index": 0}]
    assert (first["content_hash"], first["vessel_count"], second["vessel_count"], second["found_by"][0]["index"]) == (specs[0].content_hash, 2, 3, 1)
    assert fecs["edge_case_generation"]["found_by"] is None


def test_the_edge_case_generation_has_no_findings_and_is_refused_for_a_campaign_that_does_not_generate_edge_cases(client, stores):
    campaign_id = create_edge_case_campaign(client)["campaign_id"]
    findings = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/findings", params={"step": "edge_case_generation"})
    assert findings.status_code == 422 and "has no monitor result summaries" in findings.json()["detail"]
    plain = create(client).json()["campaign_id"]
    refused = client.get(f"{CAMPAIGNS_PATH}/{plain}/tasks", params={"step": "edge_case_generation"})
    assert refused.status_code == 422 and "does not run edge_case_generation" in refused.json()["detail"]


def test_a_task_of_a_generated_fec_names_the_edge_case_generation_task_as_its_source(client, stores):
    campaign_id = create_edge_case_campaign(client)["campaign_id"]
    edge_case_generation, specs = seed_generated_fecs(stores, campaign_id)
    source = {"campaign_id": campaign_id, "task_id": edge_case_generation.task_id, "step": "edge_case_generation"}
    task = _create_task(stores, campaign_id, "generated/0.0/00000", TaskStep.SCENE_GENERATION, 0, 7, input_artifact=specs[0].content_hash, input_source=source)
    detail = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks/{task.task_id}").json()
    assert (detail["fec_id"], detail["input_artifact"], detail["input_source"]) == ("generated/0.0/00000", specs[0].content_hash, source)
    (row,) = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/tasks", params={"step": "scene_generation"}).json()
    assert row["input_source"] == source and "vessel_count" not in row


def test_only_a_workbench_entry_takes_an_attended_run(client):
    connection = {"context": "simulation", "asvSystem": "replay", "controlLayer": "ardupilot", "agentName": "typed", "topic": "", "port": 14570, "gazeboVesselModel": None}
    setup = {
        "simulatorType": "ArduPilot Sim",
        "windVector": [0.0, 0.0, 0.0],
        "wave": {"amplitude": 0.0, "period": 0.0, "steepness": 0.0, "direction": [0.0, 0.0]},
        "simulationSpeed": 1,
        "connectionsByAgentId": {"0": {**connection, "asvSystem": "mission_planner"}, "1": connection},
    }
    config = {"name": "attended", "scope": [{"classes": ["2vessel_0obstacle_scenarios/fec0"], "quota": 1}], "execution": {"runs": [{"stack": {"attended": True, "simulation": setup}}]}}

    def post(path: str, **body):
        return client.post(path, content=json.dumps({"config": config, **body}), headers=JSON)

    refused = post(CAMPAIGNS_PATH, kind="campaign")
    assert refused.status_code == 422 and "only a workbench entry may have one" in refused.text, "a campaign has no operator to start the run"
    assert post(CAMPAIGNS_PATH + "/validate", kind="campaign").status_code == 422
    assert post(CAMPAIGNS_PATH + "/validate", kind="workbench").status_code == 200
    made = post(CAMPAIGNS_PATH, kind="workbench", origin="simulation")
    assert made.status_code == 201 and made.json()["kind"] == "workbench"

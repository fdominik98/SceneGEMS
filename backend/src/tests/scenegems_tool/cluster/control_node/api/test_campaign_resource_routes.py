"""The machine use over an entry's run (GET <campaign>/resources) on a real Postgres (-m postgres), and the CPU in use on the worker node list."""

from datetime import timedelta

import pytest
from starlette.testclient import TestClient

from scenegems_tool.cluster.control_node.api.control_node_apps import create_operator_app
from scenegems_tool.cluster.control_node.api.operator_routes import WORKER_NODES_PATH
from scenegems_tool.cluster.control_node.control_plane import ControlPlane
from scenegems_tool.cluster.control_node.scheduling.fingerprint_policy import ExpectedFingerprints
from scenegems_tool.cluster.protocol.jobs import JobOutcome, JobType
from scenegems_tool.cluster.protocol.messages import Heartbeat, JobResult
from scenegems_tool.cluster.protocol.routes import CAMPAIGNS_PATH
from scenegems_tool.persistence.schema import CampaignActualState, PipelineStage, TaskStep
from scenegems_tool.persistence.stores import AssuranceStores, JobStore, NewTask, WorkerNodeStore
from tests.scenegems_tool.cluster.control_node.api.test_campaign_routes import CLASS_A, YAML, small_config
from tests.scenegems_tool.cluster.control_node.conftest import EXPECTED
from tests.scenegems_tool.cluster.payloads import valid_payload
from tests.scenegems_tool.persistence.stores.builders import START, ManualClock, make_hello, make_resources, make_submission

pytestmark = pytest.mark.postgres

SIM = JobType.SIMULATION
GONE_CAMPAIGN = "00000000-0000-0000-0000-000000000000"


@pytest.fixture
def clock():
    return ManualClock()


@pytest.fixture
def stores(session_factory, clock) -> AssuranceStores:
    return AssuranceStores.create(session_factory, clock)


@pytest.fixture
def worker_nodes(session_factory, clock) -> WorkerNodeStore:
    return WorkerNodeStore(session_factory, clock)


@pytest.fixture
def plane(worker_nodes, session_factory, clock) -> ControlPlane:
    return ControlPlane("lab-control-node", worker_nodes, JobStore(session_factory, clock), ExpectedFingerprints.fixed(EXPECTED), clock=clock)


@pytest.fixture
def client(plane, stores):
    with TestClient(create_operator_app(plane, assurance=stores)) as client:
        yield client


@pytest.fixture
def campaign_id(client) -> str:
    response = client.post(CAMPAIGNS_PATH, content=small_config(), headers=YAML)
    assert response.status_code == 201, response.text
    return response.json()["campaign_id"]


def resources_of(client, campaign_id, **query):
    response = client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/resources", params=query)
    assert response.status_code == 200, response.text
    return response.json()


def beat(worker_nodes, worker_node_id, cpu_usage, in_use):
    worker_nodes.heartbeat(worker_node_id, Heartbeat(resources=make_resources(free_memory_mb=6000).model_copy(update={"cpu_usage": cpu_usage}), slots_in_use=in_use))


def test_an_unknown_entry_is_not_found_and_points_are_bounded(client, campaign_id):
    assert client.get(f"{CAMPAIGNS_PATH}/{GONE_CAMPAIGN}/resources").status_code == 404
    for points in (9, 2001):
        assert client.get(f"{CAMPAIGNS_PATH}/{campaign_id}/resources", params={"points": points}).status_code == 422


def test_an_entry_that_never_started_has_no_machine_use(client, campaign_id, worker_nodes):
    worker_nodes.register(make_hello("worker-node-a"))
    assert resources_of(client, campaign_id) == {"start": None, "end": None, "live": False, "bucket_s": None, "worker_nodes": []}


def test_the_machine_use_over_a_run_with_the_entrys_own_jobs(client, campaign_id, stores, plane, worker_nodes, clock):
    worker_nodes.register(make_hello("worker-node-a", slots={SIM: 2}, machine="lab-pc-1"))
    stores.campaigns.set_actual_state(campaign_id, CampaignActualState.RUNNING)
    (task,) = stores.tasks.create_tasks(campaign_id, [NewTask(CLASS_A, TaskStep.SIMULATION, 0, 7, None, None, run_index=0, stage=PipelineStage.SIMULATE)])
    job = plane.jobs.submit(make_submission(SIM, idempotency_key="a-sim", max_attempts=1, payload=valid_payload(SIM, seed=7))).job
    stores.pipeline.add_intent(campaign_id, task.task_id, PipelineStage.SIMULATE, "a-sim", 0, 0, {"job_type": SIM.value}, 0)
    stores.pipeline.link_job("a-sim", job.job_id)
    lease = plane.jobs.claim_next("worker-node-a", 600)
    plane.jobs.accept(lease.lease_id, 600)
    for cpu_usage in (0.5, 0.75, 1.0, 0.25):
        clock.advance(5)
        beat(worker_nodes, "worker-node-a", cpu_usage, {SIM: 1})

    # While it runs the window ends now (20 s in), in buckets of at least 5 s
    use = resources_of(client, campaign_id)
    assert (use["start"], use["end"], use["live"], use["bucket_s"]) == (START.isoformat(), (START + timedelta(seconds=20)).isoformat(), True, 5.0)
    (worker_node,) = use["worker_nodes"]
    assert {key: worker_node[key] for key in ("worker_node_id", "name", "machine", "cpus", "memory_mb", "slots", "campaign_executions")} == {
        "worker_node_id": "worker-node-a",
        "name": "worker-node-a-host",
        "machine": "lab-pc-1",
        "cpus": 8.0,
        "memory_mb": 16000,
        "slots": {"simulation": 2},
        "campaign_executions": 1,
    }
    first, *_, last = worker_node["samples"]
    assert first == {
        "t": 0.0,
        "cpu_usage": None,  # the Hello alone: it reports no CPU in use and no slots in use
        "load": 0.1,
        "memory_used_mb": 4000,
        "memory_mb": 16000,
        "free_disk_mb": 50000,
        "slots": {"simulation": 2},
        "slots_in_use": None,
        "campaign_jobs": {"simulation": 1.0},
    }
    assert [sample["t"] for sample in worker_node["samples"]] == [0.0, 5.0, 10.0, 15.0, 20.0]
    assert [sample["cpu_usage"] for sample in worker_node["samples"]] == [None, 0.5, 0.75, 1.0, 0.25]
    assert last["slots_in_use"] == {"simulation": 1} and last["memory_used_mb"] == 10000
    assert last["campaign_jobs"] == {}  # the window ends where this bucket starts

    # Finished, the window ends at the finish; fewer points make longer buckets
    clock.advance(1)
    plane.jobs.report_result(JobResult(lease_id=lease.lease_id, job_id=job.job_id, idempotency_key="a-sim", outcome=JobOutcome.SUCCEEDED, result={}, retryable=False))
    stores.campaigns.set_actual_state(campaign_id, CampaignActualState.COMPLETED)
    clock.advance(600)
    use = resources_of(client, campaign_id, points=10)
    assert (use["end"], use["live"], use["bucket_s"]) == ((START + timedelta(seconds=21)).isoformat(), False, 5.0)
    samples = use["worker_nodes"][0]["samples"]
    assert samples[-1]["campaign_jobs"] == {"simulation": 1.0}  # the job ran to 21 s: the last bucket, 20 to 21 s


def test_the_worker_node_list_shows_the_cpu_in_use(client, worker_nodes, clock):
    worker_nodes.register(make_hello("worker-node-a"))
    assert client.get(WORKER_NODES_PATH).json()[0]["resources"]["cpu_usage"] is None
    clock.advance(5)
    beat(worker_nodes, "worker-node-a", 0.625, {})
    assert client.get(WORKER_NODES_PATH).json()[0]["resources"]["cpu_usage"] == 0.625

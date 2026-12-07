"""The worker nodes' resource samples: written with every Hello and heartbeat, read per bucket with an entry's own jobs, pruned to the entries' runs."""

from datetime import timedelta

import pytest

from scenegems_tool.cluster.protocol.jobs import JobOutcome, JobType
from scenegems_tool.cluster.protocol.messages import Heartbeat, JobResult
from scenegems_tool.persistence.schema import CampaignActualState, PipelineStage, WorkerNodeResourceSampleRow, WorkerNodeStatus
from scenegems_tool.persistence.stores import ResourceSampleStore
from scenegems_tool.persistence.stores.job_executions import executions_by_job
from tests.scenegems_tool.cluster.payloads import valid_payload
from tests.scenegems_tool.persistence.stores.builders import CONFIG_HASH, START, make_class_spec, make_hello, make_resources, make_submission
from tests.scenegems_tool.persistence.stores.conftest import SIMULATION, new_root

pytestmark = pytest.mark.postgres

SCENE = JobType.SCENE_GENERATION
SIM = JobType.SIMULATION


@pytest.fixture
def samples(session_factory, clock) -> ResourceSampleStore:
    return ResourceSampleStore(session_factory, clock)


def beat(worker_node_store, worker_node_id, cpu_usage=None, in_use=None, free_memory_mb=12000, load=0.1):
    resources = make_resources(free_memory_mb=free_memory_mb).model_copy(update={"cpu_usage": cpu_usage, "load_average": load})
    return worker_node_store.heartbeat(worker_node_id, Heartbeat(resources=resources, slots_in_use=in_use or {}))


def count_samples(session_factory) -> int:
    with session_factory() as session:
        return session.query(WorkerNodeResourceSampleRow).count()


def run_job(stores, job_store, clock, campaign_id, task, key, worker_node_id, seconds, job_type=SIM, finish=True):
    """A job of the campaign's task that the worker node accepts now and ends after the given seconds (or leaves running); returns the job id."""
    job = job_store.submit(make_submission(job_type, idempotency_key=key, max_attempts=1, payload=valid_payload(job_type, seed=1))).job
    if campaign_id is not None:
        stores.pipeline.add_intent(campaign_id, task.task_id, PipelineStage.SIMULATE, key, task.run_index, 0, {"job_type": job_type.value}, 0)
        stores.pipeline.link_job(key, job.job_id)
    lease = job_store.claim_next(worker_node_id, 600, job_types=[job_type])
    assert lease.job.job_id == job.job_id
    job_store.accept(lease.lease_id, 600)
    clock.advance(seconds)
    if finish:
        job_store.report_result(JobResult(lease_id=lease.lease_id, job_id=job.job_id, idempotency_key=key, outcome=JobOutcome.SUCCEEDED, result={}, retryable=False))
    return job.job_id


def test_every_hello_and_heartbeat_adds_a_sample_and_the_worker_node_keeps_its_cpu_in_use(worker_node_store, session_factory, clock):
    worker_node_store.register(make_hello("worker-node-a", slots={SCENE: 2, SIM: 4}))
    clock.advance(5)
    worker_node = beat(worker_node_store, "worker-node-a", cpu_usage=0.5, in_use={SIM: 3})
    assert worker_node.resources.cpu_usage == 0.5
    assert worker_node_store.get("worker-node-a").resources.cpu_usage == 0.5
    clock.advance(5)
    assert beat(worker_node_store, "worker-node-a").resources.cpu_usage is None  # a worker node of an older release says nothing
    assert beat(worker_node_store, "ghost") is None
    assert count_samples(session_factory) == 3


def test_buckets_take_the_mean_of_cpu_and_load_the_peak_of_memory_and_slots_and_the_lowest_free_disk(worker_node_store, samples, campaign, clock):
    worker_node_store.register(make_hello("worker-node-a", slots={SCENE: 2, SIM: 4}, machine="lab-pc-1"))
    clock.advance(4)
    beat(worker_node_store, "worker-node-a", cpu_usage=0.5, in_use={SIM: 3}, free_memory_mb=4000, load=0.4)
    clock.advance(4)
    beat(worker_node_store, "worker-node-a", cpu_usage=0.25, in_use={SIM: 1}, free_memory_mb=10000, load=0.2)
    clock.advance(4)
    beat(worker_node_store, "worker-node-a", cpu_usage=1.0, in_use={SIM: 4, SCENE: 1})

    (use,) = samples.machine_use(campaign.campaign_id, START, clock.now, 10)
    assert (use.worker_node_id, use.name, use.machine, use.campaign_executions) == ("worker-node-a", "worker-node-a-host", "lab-pc-1", 0)
    first, second = use.buckets
    assert first.start == START and second.start == START + timedelta(seconds=10)
    # The Hello reports no CPU in use and no slots in use: the heartbeats of the bucket say them
    assert first.cpu_usage == 0.375
    assert first.load_average == round((0.1 + 0.4 + 0.2) / 3, 4)
    assert first.memory_used_mb == 12000 and first.free_disk_mb == 50000
    assert (first.cpus, first.memory_mb) == (8.0, 16000)
    assert first.slots == {SCENE: 2, SIM: 4}
    assert first.slots_in_use == {SCENE: 0, SIM: 3}
    assert first.campaign_jobs == {}
    assert second.cpu_usage == 1.0 and second.slots_in_use == {SCENE: 1, SIM: 4}


def test_a_bucket_of_only_a_hello_has_no_slots_in_use(worker_node_store, samples, campaign, clock):
    worker_node_store.register(make_hello("worker-node-a", slots={SIM: 4}))
    (use,) = samples.machine_use(campaign.campaign_id, START, START + timedelta(seconds=30), 10)
    (bucket,) = use.buckets
    assert bucket.slots == {SIM: 4} and bucket.slots_in_use is None and bucket.cpu_usage is None


def test_the_window_bounds_the_samples_and_the_last_name_in_it_names_the_worker_node(worker_node_store, samples, campaign, clock):
    worker_node_store.register(make_hello("worker-node-a", slots={SIM: 1}))
    clock.advance(60)
    worker_node_store.register(make_hello("worker-node-a", slots={SIM: 1}, name="renamed", machine="lab-pc-2"))
    clock.advance(60)
    worker_node_store.register(make_hello("worker-node-a", slots={SIM: 1}, name="after the window"))
    (use,) = samples.machine_use(campaign.campaign_id, START, START + timedelta(seconds=90), 30)
    assert (use.name, use.machine) == ("renamed", "lab-pc-2")
    assert [bucket.start for bucket in use.buckets] == [START, START + timedelta(seconds=60)]
    assert samples.machine_use(campaign.campaign_id, START - timedelta(hours=1), START - timedelta(minutes=1), 30) == []


def test_the_entrys_jobs_count_per_worker_node_job_type_and_bucket(stores, worker_node_store, job_store, samples, campaign, clock):
    """worker-node-a runs one of the entry's simulations from 5 s to 25 s and a job of no entry; worker-node-b one from 12 s, still running at the window's end, and leaves no sample in it."""
    (task,) = stores.tasks.create_tasks(campaign.campaign_id, [new_root(step=SIMULATION, run_index=0)])
    clock.advance(-600)
    worker_node_store.register(make_hello("worker-node-b", slots={SIM: 1}))
    clock.advance(600)
    worker_node_store.register(make_hello("worker-node-a", slots={SIM: 2}))
    for _ in range(6):
        clock.advance(5)
        beat(worker_node_store, "worker-node-a", in_use={SIM: 1})
    window_end = clock.now  # START + 30 s
    clock.advance(-25)
    run_job(stores, job_store, clock, campaign.campaign_id, task, "a-sim", "worker-node-a", 20)
    clock.advance(-20)
    run_job(stores, job_store, clock, None, None, "not-the-entrys", "worker-node-a", 20)
    clock.advance(-13)
    run_job(stores, job_store, clock, campaign.campaign_id, task, "b-sim", "worker-node-b", 40, finish=False)
    clock.now = window_end

    a, b = samples.machine_use(campaign.campaign_id, START, window_end, 10)
    assert (a.worker_node_id, a.campaign_executions) == ("worker-node-a", 1)
    assert [bucket.campaign_jobs for bucket in a.buckets] == [{SIM: 0.5}, {SIM: 1.0}, {SIM: 0.5}, {}]  # the last bucket holds the sample at 30 s
    assert (b.worker_node_id, b.name, b.machine, b.buckets, b.campaign_executions) == ("worker-node-b", "worker-node-b", None, (), 1)

    executions = samples.campaign_executions(campaign.campaign_id)
    assert sorted((execution.job_type, execution.worker_node_id, execution.ended_at is None) for execution in executions) == [(SIM, "worker-node-a", False), (SIM, "worker-node-b", True)]


def test_the_entrys_executions_are_those_the_job_events_tell(stores, worker_node_store, job_store, samples, campaign, clock):
    """A refused offer and a result of an offer never accepted are no executions here; a failed try, an expired lease and a running job are."""
    campaign_id = campaign.campaign_id
    (task,) = stores.tasks.create_tasks(campaign_id, [new_root(step=SIMULATION, run_index=0)])
    worker_node_store.register(make_hello("worker-node-a", slots={SIM: 2}))
    worker_node_store.register(make_hello("worker-node-b", slots={SIM: 2}))

    def submit(key):
        job = job_store.submit(make_submission(SIM, idempotency_key=key, max_attempts=3, payload=valid_payload(SIM, seed=1))).job
        stores.pipeline.add_intent(campaign_id, task.task_id, PipelineStage.SIMULATE, key, task.run_index, 0, {"job_type": SIM.value}, 0)
        stores.pipeline.link_job(key, job.job_id)
        return job.job_id

    def result(lease, outcome, retryable=False):
        return JobResult(
            lease_id=lease.lease_id,
            job_id=lease.job.job_id,
            idempotency_key=lease.job.idempotency_key,
            outcome=outcome,
            result={},
            error=None if outcome == JobOutcome.SUCCEEDED else "crashed",
            retryable=retryable,
        )

    retried = submit("retried")
    job_store.reject(job_store.claim_next("worker-node-a", 30, job_types=[SIM]).lease_id, "no free slot")  # attempt 1: an offer refused
    second = job_store.claim_next("worker-node-a", 30, job_types=[SIM])
    job_store.accept(second.lease_id, 30)
    accepted_2 = clock.now
    clock.advance(4)
    job_store.report_result(result(second, JobOutcome.FAILED, retryable=True))  # attempt 2: ran 4 s and failed
    failed_2 = clock.now
    clock.advance(3600)  # past the retry backoff
    third = job_store.claim_next("worker-node-b", 30, job_types=[SIM])
    job_store.accept(third.lease_id, 30)
    accepted_3 = clock.now
    clock.advance(31)
    assert len(job_store.expire_leases()) == 1  # attempt 3: its lease ran out
    expired_3 = clock.now
    clock.advance(3600)
    fourth = job_store.claim_next("worker-node-a", 30, job_types=[SIM])
    job_store.report_result(result(fourth, JobOutcome.SUCCEEDED))  # attempt 4: a result of an offer never accepted
    running = submit("running")
    job_store.accept(job_store.claim_next("worker-node-b", 600, job_types=[SIM]).lease_id, 600)
    accepted_running = clock.now
    clock.advance(5)

    def told(execution):
        return (execution.job_id, execution.attempt, execution.worker_node_id, execution.started_at, execution.ended_at)

    executions = samples.campaign_executions(campaign_id)
    assert all(execution.job_type == SIM for execution in executions)
    assert sorted(told(execution) for execution in executions) == sorted(
        [(retried, 2, "worker-node-a", accepted_2, failed_2), (retried, 3, "worker-node-b", accepted_3, expired_3), (running, 1, "worker-node-b", accepted_running, None)]
    )
    from_events = [execution for runs in executions_by_job(job_store.events_of_jobs([retried, running])).values() for execution in runs]
    assert len(from_events) == 4, "job_executions also tells the result of the offer never accepted, which has no start"
    assert sorted(told(execution) for execution in executions) == sorted(told(execution) for execution in from_events if execution.started_at is not None)
    assert {use.worker_node_id: use.campaign_executions for use in samples.machine_use(campaign_id, START, clock.now, 600)} == {"worker-node-a": 1, "worker-node-b": 2}


def test_a_short_last_bucket_takes_the_mean_over_its_own_length(stores, worker_node_store, job_store, samples, campaign, clock):
    (task,) = stores.tasks.create_tasks(campaign.campaign_id, [new_root(step=SIMULATION, run_index=0)])
    worker_node_store.register(make_hello("worker-node-a", slots={SIM: 1}))
    clock.advance(10)
    beat(worker_node_store, "worker-node-a")
    run_job(stores, job_store, clock, campaign.campaign_id, task, "a-sim", "worker-node-a", 4, finish=False)
    (use,) = samples.machine_use(campaign.campaign_id, START, clock.now, 10)  # the window is 14 s: the second bucket is 4 s long
    assert [bucket.campaign_jobs for bucket in use.buckets] == [{}, {SIM: 1.0}]


def test_a_removed_worker_node_keeps_its_samples(worker_node_store, samples, campaign, clock):
    worker_node_store.register(make_hello("worker-node-a", name="lab-1"))
    worker_node_store.set_status("worker-node-a", WorkerNodeStatus.OFFLINE)
    assert worker_node_store.remove_offline("worker-node-a") is True
    (use,) = samples.machine_use(campaign.campaign_id, START, START + timedelta(seconds=10), 10)
    assert use.name == "lab-1" and len(use.buckets) == 1


def test_prune_keeps_the_samples_of_every_entrys_run_and_the_last_quarter_hour(stores, worker_node_store, samples, campaign, session_factory, clock):
    def sample_at(minutes):
        clock.now = START + timedelta(minutes=minutes)
        worker_node_store.register(make_hello("worker-node-a"))

    # The campaign runs from minute 10 to minute 20
    clock.now = START + timedelta(minutes=10)
    stores.campaigns.set_actual_state(campaign.campaign_id, CampaignActualState.RUNNING)
    clock.now = START + timedelta(minutes=20)
    stores.campaigns.set_actual_state(campaign.campaign_id, CampaignActualState.COMPLETED)
    for minutes in (0, 8.5, 9.5, 15, 20.5, 21.5, 50):
        sample_at(minutes)
    clock.now = START + timedelta(minutes=60)
    assert samples.prune() == 3  # minutes 0, 8.5 and 21.5; 50 is younger than a quarter of an hour
    remaining = samples.machine_use(campaign.campaign_id, START, clock.now, 30)[0].buckets
    assert [bucket.start for bucket in remaining] == [START + timedelta(minutes=minutes) for minutes in (9.5, 15, 20.5, 50)]

    # A running entry keeps its samples up to now
    other = stores.campaigns.create_campaign("other", {"name": "other"}, CONFIG_HASH, [make_class_spec()])
    clock.now = START + timedelta(minutes=70)
    stores.campaigns.set_actual_state(other.campaign_id, CampaignActualState.RUNNING)
    sample_at(75)
    clock.now = START + timedelta(minutes=120)
    assert samples.prune() == 1  # minute 50
    # Once the entries are deleted their samples go too
    stores.campaigns.set_actual_state(other.campaign_id, CampaignActualState.STOPPED)
    stores.campaigns.delete_campaign(campaign.campaign_id)
    stores.campaigns.delete_campaign(other.campaign_id)
    assert samples.prune() == 4
    assert count_samples(session_factory) == 0


def test_buckets_must_have_a_length(samples, campaign):
    with pytest.raises(ValueError):
        samples.machine_use(campaign.campaign_id, START, START, 0)


def test_a_run_is_split_into_about_the_points_asked_in_whole_seconds_of_at_least_a_heartbeat():
    from scenegems_tool.persistence.stores.resource_sample_store import bucket_length_s

    assert bucket_length_s(3600, 300) == 12.0
    assert bucket_length_s(3601, 300) == 13.0
    assert bucket_length_s(60, 300) == 5.0
    assert bucket_length_s(0, 300) == 5.0

"""The machine use over an entry's run: the worker nodes' resource samples per time bucket, with the entry's own jobs on each.

The worker node store adds a sample at every Hello and heartbeat (resource_sample builds it, in the
same transaction). machine_use reads the samples of a time window back in buckets that start at
the window's start, one result per worker node; run_use does so over an entry's run (its first
start to its finish, or to now while it runs) in about a given number of buckets:

    cpus, memory_mb       the most the worker node reported in the bucket
    cpu_usage, load       the mean of the samples that report them
    memory_used_mb        the peak: memory less free memory
    free_disk_mb          the lowest
    slots, slots_in_use   the most per job type; slots in use are None for a bucket of only a Hello
    campaign_jobs         per job type, the mean number of the entry's jobs that ran on the worker node over the bucket

A worker node that ran jobs of the entry but left no sample in the window comes without buckets.
prune deletes the samples older than a quarter of an hour that fall outside the run of every
entry (its first start to its finish, or to now while it runs, a minute added either side), so
deleting an entry needs nothing more.
"""

from collections import defaultdict
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from math import ceil, floor
from typing import Dict, Iterable, List, Optional, Tuple

from sqlalchemy import Integer, cast, delete, func, select
from sqlalchemy.orm import Session, sessionmaker

from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.cluster.protocol.worker_node_description import WorkerNodeResources
from scenegems_tool.persistence.clock import Clock, utc_now
from scenegems_tool.persistence.schema import CampaignRow, JobEventKind, JobEventRow, JobRow, PipelineJobRow, WorkerNodeResourceSampleRow
from scenegems_tool.persistence.stores.campaign_records import CampaignRecord
from scenegems_tool.persistence.stores.job_executions import JobExecution, executions_of
from scenegems_tool.persistence.stores.job_records import JobEventRecord
from scenegems_tool.persistence.stores.store_session import session_scope

KEEP_RECENT_S = 900.0  # samples this young are kept whatever the entries
RUN_MARGIN_S = 60.0  # kept before an entry's start and after its finish
MIN_BUCKET_S = 5.0  # a worker node's heartbeat interval: a shorter bucket would hold no sample at times
# The job events that tell an execution: the offer names the worker node, the accept starts it, the others end it
_EXECUTION_EVENT_KINDS = (
    JobEventKind.LEASED,
    JobEventKind.ACCEPTED,
    JobEventKind.SUCCEEDED,
    JobEventKind.FAILED,
    JobEventKind.ATTEMPT_FAILED,
    JobEventKind.EXPIRED,
    JobEventKind.RELEASED,
    JobEventKind.CANCELLED,
)


@dataclass(frozen=True)
class ResourceBucket:
    start: datetime
    cpus: float
    memory_mb: int
    cpu_usage: Optional[float]  # None when no sample of the bucket reports it
    load_average: float
    memory_used_mb: int
    free_disk_mb: int
    slots: Dict[JobType, int]
    slots_in_use: Optional[Dict[JobType, int]]
    campaign_jobs: Dict[JobType, float]  # only the job types of the entry that ran on the worker node in the bucket


@dataclass(frozen=True)
class WorkerNodeUse:
    worker_node_id: str
    name: str  # as the worker node's last sample of the window names it, else its id
    machine: Optional[str]
    buckets: Tuple[ResourceBucket, ...]
    campaign_executions: int  # executions of the entry's jobs on the worker node that overlap the window


@dataclass(frozen=True)
class MachineUse:
    """The machine use over an entry's run."""

    start: datetime  # the entry's first start
    end: datetime  # its finish, or now while it runs
    live: bool  # the entry has not finished
    bucket_s: float
    worker_nodes: Tuple[WorkerNodeUse, ...]


def bucket_length_s(window_s: float, points: int) -> float:
    """Whole seconds, at least MIN_BUCKET_S, so that about `points` buckets cover the window."""
    return max(MIN_BUCKET_S, float(ceil(max(window_s, 0.0) / max(points, 1))))


def resource_sample(
    worker_node_id: str,
    name: str,
    machine: Optional[str],
    at: datetime,
    resources: WorkerNodeResources,
    slots: Dict[JobType, int],
    slots_in_use: Optional[Dict[JobType, int]],
) -> WorkerNodeResourceSampleRow:
    """The sample of what a worker node just reported; slots_in_use None for a Hello."""
    return WorkerNodeResourceSampleRow(
        worker_node_id=worker_node_id,
        worker_node_name=name,
        machine=machine,
        sampled_at=at,
        cpus=resources.cpus,
        memory_mb=resources.memory_mb,
        free_memory_mb=resources.free_memory_mb,
        free_disk_mb=resources.free_disk_mb,
        load_average=resources.load_average,
        cpu_usage=resources.cpu_usage,
        slots={job_type.value: count for job_type, count in slots.items()},
        slots_in_use=None if slots_in_use is None else {job_type.value: count for job_type, count in slots_in_use.items()},
    )


class ResourceSampleStore:
    def __init__(self, session_factory: sessionmaker[Session], clock: Clock = utc_now):
        self._sessions = session_factory
        self._clock = clock

    def machine_use(self, campaign_id: str, start: datetime, end: datetime, bucket_s: float, *, session: Optional[Session] = None) -> List[WorkerNodeUse]:
        """Per worker node with samples or with jobs of the campaign in [start, end], its buckets of bucket_s seconds from start; sorted by worker node id."""
        if bucket_s <= 0:
            raise ValueError(f"bucket_s must be positive, got {bucket_s}")
        with session_scope(self._sessions, session) as scope:
            buckets = self._buckets(scope, start, end, bucket_s)
            names = self._names(scope, start, end)
            executions = self.campaign_executions(campaign_id, session=scope)
        jobs, counts = _campaign_jobs(executions, start, end, bucket_s)
        uses = []
        for worker_node_id in sorted(set(buckets) | set(counts)):
            name, machine = names.get(worker_node_id, (worker_node_id, None))
            own = jobs.get(worker_node_id, {})
            uses.append(
                WorkerNodeUse(
                    worker_node_id=worker_node_id,
                    name=name,
                    machine=machine,
                    buckets=tuple(_with_jobs(bucket, own.get(index, {})) for index, bucket in buckets.get(worker_node_id, [])),
                    campaign_executions=counts.get(worker_node_id, 0),
                )
            )
        return uses

    def run_use(self, campaign: CampaignRecord, points: int, *, session: Optional[Session] = None) -> Optional[MachineUse]:
        """The machine use over the campaign's run in about `points` buckets; None for a campaign that never started."""
        if campaign.started_at is None:
            return None
        end = campaign.finished_at or max(self._clock(), campaign.started_at)
        bucket_s = bucket_length_s((end - campaign.started_at).total_seconds(), points)
        uses = self.machine_use(campaign.campaign_id, campaign.started_at, end, bucket_s, session=session)
        return MachineUse(start=campaign.started_at, end=end, live=campaign.finished_at is None, bucket_s=bucket_s, worker_nodes=tuple(uses))

    def campaign_executions(self, campaign_id: str, *, session: Optional[Session] = None) -> List[Tuple[JobType, JobExecution]]:
        """The executions of every job the campaign submitted, with the job's type; oldest attempt first per job."""
        query = (
            select(JobEventRow, JobRow.job_type)
            .join(PipelineJobRow, PipelineJobRow.job_id == JobEventRow.job_id)
            .join(JobRow, JobRow.id == JobEventRow.job_id)
            .where(PipelineJobRow.campaign_id == campaign_id, JobEventRow.attempt > 0, JobEventRow.kind.in_(_EXECUTION_EVENT_KINDS))
            .order_by(JobEventRow.job_id, JobEventRow.id)
        )
        events: Dict[str, List[JobEventRecord]] = defaultdict(list)
        job_types: Dict[str, JobType] = {}
        with session_scope(self._sessions, session) as scope:
            for row, job_type in scope.execute(query):
                events[row.job_id].append(JobEventRecord.from_row(row))
                job_types[row.job_id] = job_type
        return [(job_types[job_id], execution) for job_id, job_events in events.items() for execution in executions_of(job_events)]

    def prune(self, *, session: Optional[Session] = None) -> int:
        """Deletes the samples older than KEEP_RECENT_S outside the run of every campaign; returns how many."""
        now = self._clock()
        sample, campaign = WorkerNodeResourceSampleRow, CampaignRow
        margin = timedelta(seconds=RUN_MARGIN_S)
        in_a_run = (
            select(campaign.id)
            .where(campaign.started_at.is_not(None), sample.sampled_at >= campaign.started_at - margin, sample.sampled_at <= func.coalesce(campaign.finished_at, now) + margin)
            .exists()
        )
        with session_scope(self._sessions, session) as scope:
            result = scope.execute(delete(sample).where(sample.sampled_at < now - timedelta(seconds=KEEP_RECENT_S), ~in_a_run))
            return result.rowcount or 0

    @staticmethod
    def _buckets(session: Session, start: datetime, end: datetime, bucket_s: float) -> Dict[str, List[Tuple[int, ResourceBucket]]]:
        sample = WorkerNodeResourceSampleRow
        # The bucket is computed in a subquery, so the grouping names its column and not a second copy of its parameters
        binned = (
            select(
                sample.worker_node_id,
                func.date_bin(timedelta(seconds=bucket_s), sample.sampled_at, start).label("bucket"),
                sample.cpus,
                sample.memory_mb,
                sample.free_memory_mb,
                sample.free_disk_mb,
                sample.load_average,
                sample.cpu_usage,
                sample.slots,
                sample.slots_in_use,
            )
            .where(sample.sampled_at >= start, sample.sampled_at <= end)
            .subquery()
        )
        job_types = list(JobType)
        query = (
            select(
                binned.c.worker_node_id,
                binned.c.bucket,
                func.max(binned.c.cpus),
                func.max(binned.c.memory_mb),
                func.avg(binned.c.cpu_usage),
                func.avg(binned.c.load_average),
                func.max(binned.c.memory_mb - binned.c.free_memory_mb),
                func.min(binned.c.free_disk_mb),
                *(func.max(cast(binned.c.slots[job_type.value].astext, Integer)) for job_type in job_types),
                *(func.max(cast(binned.c.slots_in_use[job_type.value].astext, Integer)) for job_type in job_types),
                func.count(binned.c.slots_in_use),
            )
            .group_by(binned.c.worker_node_id, binned.c.bucket)
            .order_by(binned.c.worker_node_id, binned.c.bucket)
        )
        buckets: Dict[str, List[Tuple[int, ResourceBucket]]] = defaultdict(list)
        for row in session.execute(query):
            worker_node_id, bucket_start, cpus, memory_mb, cpu_usage, load, memory_used, free_disk = row[:8]
            slots = row[8 : 8 + len(job_types)]
            in_use = row[8 + len(job_types) : 8 + 2 * len(job_types)]
            reported_in_use = row[-1] > 0
            index = round((bucket_start - start).total_seconds() / bucket_s)
            buckets[worker_node_id].append(
                (
                    index,
                    ResourceBucket(
                        start=bucket_start,
                        cpus=float(cpus),
                        memory_mb=int(memory_mb),
                        cpu_usage=None if cpu_usage is None else round(float(cpu_usage), 4),
                        load_average=round(float(load), 4),
                        memory_used_mb=max(int(memory_used), 0),
                        free_disk_mb=int(free_disk),
                        slots={job_type: count for job_type, count in zip(job_types, slots) if count is not None},
                        slots_in_use={job_type: count for job_type, count in zip(job_types, in_use) if count is not None} if reported_in_use else None,
                        campaign_jobs={},
                    ),
                )
            )
        return buckets

    @staticmethod
    def _names(session: Session, start: datetime, end: datetime) -> Dict[str, Tuple[str, Optional[str]]]:
        """Per worker node, the name and machine of its last sample in the window."""
        sample = WorkerNodeResourceSampleRow
        query = (
            select(sample.worker_node_id, sample.worker_node_name, sample.machine)
            .where(sample.sampled_at >= start, sample.sampled_at <= end)
            .distinct(sample.worker_node_id)
            .order_by(sample.worker_node_id, sample.sampled_at.desc(), sample.id.desc())
        )
        return {worker_node_id: (name, machine) for worker_node_id, name, machine in session.execute(query)}


def _with_jobs(bucket: ResourceBucket, jobs: Dict[JobType, float]) -> ResourceBucket:
    if not jobs:
        return bucket
    return replace(bucket, campaign_jobs={job_type: round(mean, 3) for job_type, mean in sorted(jobs.items())})


def _campaign_jobs(executions: Iterable[Tuple[JobType, JobExecution]], start: datetime, end: datetime, bucket_s: float) -> Tuple[Dict[str, Dict[int, Dict[JobType, float]]], Dict[str, int]]:
    """Per worker node and bucket index, the mean number of running jobs per job type; and per worker node, its executions in the window.

    A running execution counts up to the window's end. The last bucket may be shorter than bucket_s: its mean is over its own length.
    """
    window_s = (end - start).total_seconds()
    seconds: Dict[str, Dict[int, Dict[JobType, float]]] = defaultdict(lambda: defaultdict(lambda: defaultdict(float)))
    counts: Dict[str, int] = defaultdict(int)
    for job_type, execution in executions:
        if execution.started_at is None or execution.worker_node_id is None:
            continue
        begin = max((execution.started_at - start).total_seconds(), 0.0)
        finish = min(((execution.ended_at or end) - start).total_seconds(), window_s)
        if finish <= begin:
            continue
        counts[execution.worker_node_id] += 1
        for index in range(floor(begin / bucket_s), floor(finish / bucket_s) + 1):
            overlap = min(finish, (index + 1) * bucket_s) - max(begin, index * bucket_s)
            if overlap > 0:
                seconds[execution.worker_node_id][index][job_type] += overlap
    means: Dict[str, Dict[int, Dict[JobType, float]]] = {}
    for worker_node_id, by_index in seconds.items():
        means[worker_node_id] = {}
        for index, by_type in by_index.items():
            length = min(bucket_s, window_s - index * bucket_s)
            means[worker_node_id][index] = {job_type: total / length for job_type, total in by_type.items()}
    return means, dict(counts)

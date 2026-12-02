"""The control node's control plane: worker node registry, scheduler and lease manager on one event loop.

The control socket hands it each worker node's Hello and frames, the operator API its
submissions, cancels and drains. Timers run the scheduler, the lease expiry sweep and the
silence sweep (timing.py). Store calls run in worker threads, so the event loop keeps
serving sockets while Postgres works.

A submission's payload is validated with its job type's payload model before it is stored;
an artifact reference gets a structural check only, its content is checked on the worker node.
The job type modules load on the first submission, so the control node starts without them.

Live simulations: observations (observed_jobs.py) sends Observe to the worker nodes of jobs that
browsers observe, again when such a worker node reconnects or accepts the job's lease, and hands the
frames the worker nodes relay to the live channel, which create_live_channel wires to it.

With attach_pipeline the pipeline engine (assurance/pipeline) runs as one more timer on the
same loop; it submits and cancels through this control plane like the operator does. It is
loaded only then, for the same reason. wake_pipeline runs its next tick at once: a new campaign
does, and every lease that ends (a result, a release, an expiry), so the next step of a case is
submitted when its job ends and not at the engine's next tick, while a slot stands free.

With prune_resource_samples another timer deletes the worker nodes' resource samples that fall
outside every entry's run (persistence/stores/resource_sample_store.py).
"""

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime
from functools import partial
from typing import TYPE_CHECKING, Any, List, Optional

import anyio
from pydantic import ValidationError

from scenegems_tool.cluster.control_node.job_activity import JobActivity
from scenegems_tool.cluster.control_node.leases.lease_manager import LeaseManager
from scenegems_tool.cluster.control_node.observed_jobs import ObservedJobs
from scenegems_tool.cluster.control_node.registry.worker_node_registry import WorkerNodeRegistry
from scenegems_tool.cluster.control_node.registry.worker_node_session import ControlSocket, WorkerNodeSession
from scenegems_tool.cluster.control_node.scheduling.fingerprint_policy import ExpectedFingerprints, with_required_fingerprints
from scenegems_tool.cluster.control_node.scheduling.reject_backoff import RejectBackoff
from scenegems_tool.cluster.control_node.scheduling.scheduler import Scheduler
from scenegems_tool.cluster.control_node.scheduling.worker_node_eligibility import ResourceGuard
from scenegems_tool.cluster.control_node.timing import ControlTiming
from scenegems_tool.cluster.protocol.jobs import JobState, JobSubmission, JobType
from scenegems_tool.cluster.protocol.messages import (
    PHASE_READY_TO_START,
    STATUS_PHASE,
    Cancel,
    Heartbeat,
    Hello,
    JobResult,
    JobStatus,
    LeaseAccept,
    LeaseReject,
    LeaseRelease,
    LeaseRenew,
    LogLines,
    ObservationFrames,
    ProtocolError,
    ProtocolErrorCode,
    StartJob,
    Welcome,
    WorkerNodeMessage,
)
from scenegems_tool.persistence.clock import Clock, utc_now
from scenegems_tool.persistence.stores import CancelOutcome, JobRecord, JobStore, ResourceSampleStore, SubmitOutcome, UnknownJob, WorkerNodeRecord, WorkerNodeStore

if TYPE_CHECKING:
    from scenegems_tool.assurance.pipeline.pipeline_engine import PipelineEngine, WorkerNodeAvailability
    from scenegems_tool.persistence.stores import AssuranceStores

logger = logging.getLogger(__name__)


# Worker node frames about a lease that the lease manager handles as they are: frame type to LeaseManager method
_LEASE_STEPS = {LeaseRenew: "renew", LeaseReject: "reject", LeaseRelease: "release", JobResult: "result", JobStatus: "status", LogLines: "logs"}


class FingerprintsUnavailable(RuntimeError):
    """The expected fingerprints are not computed (yet), so a job's requirements cannot be set."""


class InvalidPayload(ValueError):
    """A submission's payload does not match its job type's payload model."""

    def __init__(self, job_type: JobType, error: ValidationError) -> None:
        super().__init__(f"Invalid {job_type.value} payload: {error}")
        self.job_type = job_type
        self.errors: List[Any] = error.errors(include_url=False, include_context=False, include_input=False)


def validate_submission_payload(submission: JobSubmission) -> JobSubmission:
    """The submission with the components its payload needs; raises InvalidPayload unless the payload validates (references are checked for shape only)."""
    from scenegems_tool.cluster.worker_node.jobs.job_types import payload_components

    try:
        components = payload_components(submission.job_type, submission.payload)
    except ValidationError as error:
        raise InvalidPayload(submission.job_type, error) from error
    return submission.model_copy(update={"requirements": submission.requirements.model_copy(update={"components": list(components)})})


@dataclass(frozen=True)
class StartOutcome:
    """What became of an operator's Start: sent to the job's worker node, or why not."""

    started: bool
    reason: str
    job: JobRecord


class ControlPlane:
    def __init__(
        self,
        control_node_id: str,
        worker_node_store: WorkerNodeStore,
        job_store: JobStore,
        expected: ExpectedFingerprints,
        timing: ControlTiming = ControlTiming(),
        guard: ResourceGuard = ResourceGuard(),
        clock: Clock = utc_now,
    ):
        self.control_node_id = control_node_id
        self.timing = timing
        self.expected = expected
        self.jobs = job_store
        self.registry = WorkerNodeRegistry(worker_node_store, timing.worker_node_offline_after_s)
        self.backoff = RejectBackoff(clock=clock)
        self.activity = JobActivity(clock)
        self.scheduler = Scheduler(job_store, self.registry, expected, self.backoff, timing, guard, self.activity)
        self.leases = LeaseManager(job_store, self.registry, self.backoff, self.activity, timing, on_change=self._leases_changed)
        self.observations = ObservedJobs(self.registry)
        self._clock = clock
        self._tasks: List[asyncio.Task] = []
        self.pipeline: Optional["PipelineEngine"] = None
        self.resource_samples: Optional[ResourceSampleStore] = None  # pruned by a timer once set

    # Lifetime

    async def start(self, timers: bool = True) -> None:
        """Rebuilds the reject holds, loads the expected fingerprints and starts the scheduler and the sweeps; without timers a test drives them."""
        await self._restore_reject_holds()
        self._tasks.append(asyncio.create_task(self._load_expected()))
        if timers:
            self._tasks.append(asyncio.create_task(self.scheduler.run()))
            self._tasks.append(asyncio.create_task(self._every(self.timing.expiry_sweep_interval_s, self.leases.sweep_expired)))
            self._tasks.append(asyncio.create_task(self._every(self.timing.offline_sweep_interval_s, self.registry.sweep_silent)))
            if self.pipeline is not None:
                self._tasks.append(asyncio.create_task(self.pipeline.run(self.timing.pipeline_tick_interval_s)))
            if self.resource_samples is not None:
                self._tasks.append(asyncio.create_task(self._every(self.timing.resource_prune_interval_s, self.prune_samples)))

    async def stop(self) -> None:
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()

    async def _load_expected(self) -> None:
        await self.expected.load()
        self.scheduler.wake()

    async def _restore_reject_holds(self) -> None:
        """Replays the recent rejects of unfinished jobs, so a restart does not hand a job straight back to a worker node that keeps refusing it."""
        try:
            rejections = await anyio.to_thread.run_sync(self.jobs.recent_rejections, self.backoff.restore_since())
        except Exception:
            logger.exception("Cannot read the recent rejects; the reject holds start empty")
            return
        kept = self.backoff.restore((event.worker_node_id, event.job_id, event.at) for event in rejections)
        if kept:
            logger.info("Restored %d reject holds from %d rejects", kept, len(rejections))

    @staticmethod
    async def _every(interval_s: float, action) -> None:
        while True:
            await asyncio.sleep(interval_s)
            try:
                await action()
            except Exception:
                logger.exception("%s failed; retrying in %.0f s", getattr(action, "__name__", "timer"), interval_s)

    # Worker nodes

    async def open_session(self, hello: Hello, socket: ControlSocket, connected_at: Optional[datetime] = None) -> WorkerNodeSession:
        """Registers the worker node from its Hello, reconciles the leases it reports and sends Welcome."""
        record = await self.registry.register(hello)
        session = WorkerNodeSession(worker_node_id=hello.worker_node_id, socket=socket, record=record, connected_at=connected_at or self._clock())
        await self.registry.connect(session)
        frames = await self.leases.reconcile(session, hello.running_lease_ids)
        # Nothing awaits between ready and the Welcome taking the socket's send lock, so no offer can go first
        session.ready = True
        await session.send(
            Welcome(
                control_node_id=self.control_node_id,
                instance_number=record.instance_number,
                heartbeat_interval_s=self.timing.heartbeat_interval_s,
                lease_timeout_s=self.timing.lease_timeout_s,
            )
        )
        for frame in frames:
            await session.send(frame)
        self.observations.worker_node_connected(session)
        logger.info("Worker node %s (%s) connected at revision %s", hello.worker_node_id, hello.worker_node_name, hello.software_revision)
        self.scheduler.wake()
        return session

    async def handle_frame(self, session: WorkerNodeSession, frame: WorkerNodeMessage) -> None:
        lease_step = _LEASE_STEPS.get(type(frame))
        if lease_step is not None:
            await getattr(self.leases, lease_step)(session, frame)
        elif isinstance(frame, Heartbeat):
            await self.registry.heartbeat(session, frame)
            self.scheduler.wake()
        elif isinstance(frame, LeaseAccept):
            await self.leases.accept(session, frame)
            if session.owns(frame.lease_id):
                self.observations.lease_accepted(session, session.job_of(frame.lease_id))
        elif isinstance(frame, ObservationFrames):
            self.observations.handle_frames(session, frame)
        elif isinstance(frame, Hello):
            await session.send(ProtocolError(code=ProtocolErrorCode.MALFORMED_FRAME, message="Hello was already received on this connection"))

    async def close_session(self, session: WorkerNodeSession) -> None:
        if session.replaced:
            self.registry.disconnect(session)
            return
        await self.leases.withdraw_offers(session)
        if self.registry.disconnect(session):
            logger.info("Worker node %s disconnected", session.worker_node_id)

    async def drain(self, worker_node_id: str, reason: str) -> Optional[WorkerNodeRecord]:
        return await self.registry.drain(worker_node_id, reason)

    async def resume(self, worker_node_id: str) -> Optional[WorkerNodeRecord]:
        record = await self.registry.resume(worker_node_id)
        self.scheduler.wake()
        return record

    async def remove_worker_node(self, worker_node_id: str) -> Optional[bool]:
        """Forgets an offline worker node, for the operator's clean-up of old machines; None for an unknown worker node, False for one that is not offline."""
        return await self.registry.remove(worker_node_id)

    # Jobs

    async def submit(self, submission: JobSubmission, held: bool = False) -> SubmitOutcome:
        """Queues a job; a held one (a paused campaign's) waits until the pipeline engine releases it, so the scheduler is not woken for it."""
        expected = self.expected.current()
        if expected is None and not submission.requirements.fingerprints:
            raise FingerprintsUnavailable(f"the control node's expected image fingerprints are {self.expected.state.value}" + (f": {self.expected.error}" if self.expected.error else ""))
        submission = await anyio.to_thread.run_sync(validate_submission_payload, submission)
        if expected is not None:
            submission = with_required_fingerprints(submission, expected)
        outcome = await anyio.to_thread.run_sync(partial(self.jobs.submit, submission, held=held))
        self.activity.changed(outcome.job.job_id)
        if not held:
            self.scheduler.wake()
        return outcome

    async def cancel(self, job_id: str, reason: str) -> CancelOutcome:
        outcome = await anyio.to_thread.run_sync(self.jobs.cancel, job_id, reason)
        self.backoff.job_ended(job_id)
        self.activity.changed(job_id)
        if outcome.cancelled and outcome.lease_id is not None:
            session = self.registry.session(outcome.worker_node_id)
            if session is not None:
                session.forget(outcome.lease_id)
                await session.send(Cancel(lease_id=outcome.lease_id, job_id=job_id, reason=reason))
            self.scheduler.wake()
        return outcome

    async def start_job(self, job_id: str) -> "StartOutcome":
        """The operator's Start of an attended simulation that reported it is ready: passed on to the worker node that runs it.

        Raises UnknownJob. A job that is not waiting for a Start, or whose worker node is not connected, is not started.
        """
        job = await anyio.to_thread.run_sync(self.jobs.get, job_id)
        if job is None:
            raise UnknownJob(job_id)
        progress = self.activity.progress(job_id)
        phase = (progress.detail or {}).get(STATUS_PHASE) if progress is not None else None
        if job.state != JobState.RUNNING or phase != PHASE_READY_TO_START:
            waiting = f"it is {phase}" if phase else "it does not wait for a start"
            return StartOutcome(False, f"job {job_id} is {job.state.value} and {waiting}", job)
        session = self.registry.session(job.lease_owner) if job.lease_owner else None
        if session is None:
            return StartOutcome(False, f"the worker node of job {job_id} is not connected", job)
        await session.send(StartJob(job_id=job_id, attempt=job.attempt))
        return StartOutcome(True, "", job)

    # Campaigns

    def attach_pipeline(self, stores: "AssuranceStores") -> "PipelineEngine":
        """Runs the pipeline engine on the campaign stores as a timer of this control plane (from start on)."""
        from scenegems_tool.assurance.pipeline.pipeline_engine import EngineSettings, PipelineEngine

        self.pipeline = PipelineEngine(
            stores,
            self.jobs,
            submit=self.submit,
            cancel=self.cancel,
            expected=self.expected.current,
            worker_nodes=self.worker_node_availability,
            wake=self.scheduler.wake,
            clock=self._clock,
            settings=EngineSettings(stall_after_s=self.timing.campaign_stall_after_s),
        )
        return self.pipeline

    def prune_resource_samples(self, store: ResourceSampleStore) -> None:
        """Prunes the store's resource samples to the entries' runs as a timer of this control plane (from start on)."""
        self.resource_samples = store

    async def prune_samples(self) -> int:
        """One prune of the resource samples, in a worker thread; returns how many were deleted (0 without a store)."""
        if self.resource_samples is None:
            return 0
        deleted = await anyio.to_thread.run_sync(self.resource_samples.prune)
        if deleted:
            logger.info("Pruned %d resource samples outside every entry's run", deleted)
        return deleted

    def wake_pipeline(self) -> None:
        """Runs a pipeline engine tick at once, so a campaign or workbench entry just created starts without waiting; nothing without an engine."""
        if self.pipeline is not None:
            self.pipeline.wake()

    def _leases_changed(self) -> None:
        """A lease ended or went back to the queue: the scheduler has a slot or a job to hand out, and the
        pipeline engine a job's end to act on. Several ends at once are one tick: a wake during a tick runs one more after it."""
        self.scheduler.wake()
        self.wake_pipeline()

    def worker_node_availability(self) -> List["WorkerNodeAvailability"]:
        """The connected worker nodes as the pipeline engine's stall check sees them."""
        from scenegems_tool.assurance.pipeline.pipeline_engine import WorkerNodeAvailability

        return [WorkerNodeAvailability(record=session.record, stale_components=session.stale_components) for session in self.registry.connected()]

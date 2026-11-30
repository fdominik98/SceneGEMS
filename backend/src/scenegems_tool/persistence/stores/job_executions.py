"""The executions of a job, read from its events: who ran each attempt, from when to when, and how it ended.

An execution is one lease of the job that a worker node worked on. It starts with the accepted
event of its attempt and ends with the event that took the job out of that lease: a success, a
failure (the last one or one that queues the job again), an expired lease, a release or a
cancel. An offer that was refused, withdrawn, given back or cancelled before the worker node
accepted it is no execution. A result reported for an offer that was never accepted is one
without a start, so without a runtime.

Pure: the functions take event records and read no database.
"""

from dataclasses import dataclass
from datetime import datetime
from enum import Enum
from typing import Dict, Iterable, List, Optional

from scenegems_tool.cluster.protocol.jobs import JobState
from scenegems_tool.persistence.schema import JobEventKind
from scenegems_tool.persistence.stores.job_records import JobEventRecord


class ExecutionOutcome(str, Enum):
    RUNNING = "running"  # accepted and not ended yet
    SUCCEEDED = "succeeded"
    FAILED = "failed"  # the worker node reported a failure
    EXPIRED = "expired"  # the lease ran out: a timeout or a lost worker node
    RELEASED = "released"  # the worker node gave the job back unfinished
    CANCELLED = "cancelled"

    @property
    def has_ended(self) -> bool:
        return self is not ExecutionOutcome.RUNNING


LEASE_EXPIRED = "the lease expired"

_ACTIVE_STATES = (JobState.LEASED, JobState.RUNNING)
_OUTCOME_OF_KIND = {
    JobEventKind.SUCCEEDED: ExecutionOutcome.SUCCEEDED,
    JobEventKind.FAILED: ExecutionOutcome.FAILED,
    JobEventKind.ATTEMPT_FAILED: ExecutionOutcome.FAILED,
    JobEventKind.EXPIRED: ExecutionOutcome.EXPIRED,
    JobEventKind.RELEASED: ExecutionOutcome.RELEASED,
    JobEventKind.CANCELLED: ExecutionOutcome.CANCELLED,
}
# Ends that make an execution of a lease the worker node never accepted: it reported a result all the same
_RESULT_KINDS = (JobEventKind.SUCCEEDED, JobEventKind.FAILED, JobEventKind.ATTEMPT_FAILED)


@dataclass(frozen=True)
class JobExecution:
    job_id: str
    attempt: int  # the number of the lease, from 1; refused offers take numbers too, so executions may skip some
    worker_node_id: Optional[str]
    started_at: Optional[datetime]  # when the worker node accepted; None for a result of an offer never accepted
    ended_at: Optional[datetime]  # None while it runs
    outcome: ExecutionOutcome
    error: Optional[str]  # a failure's error, or the reason of a release or a cancel

    @property
    def runtime_s(self) -> Optional[float]:
        """Seconds from the start to the end; None while it runs and without a start."""
        if self.started_at is None or self.ended_at is None:
            return None
        return (self.ended_at - self.started_at).total_seconds()

    def runtime_until(self, now: datetime) -> Optional[float]:
        """The runtime, counted up to now while the execution runs."""
        if self.started_at is None:
            return None
        return ((self.ended_at or now) - self.started_at).total_seconds()


def _error_of(event: JobEventRecord, outcome: ExecutionOutcome) -> Optional[str]:
    if outcome is ExecutionOutcome.FAILED:
        return event.detail.get("error")
    if outcome is ExecutionOutcome.EXPIRED:
        return LEASE_EXPIRED
    if outcome in (ExecutionOutcome.RELEASED, ExecutionOutcome.CANCELLED):
        return event.detail.get("reason")
    return None


def _execution_of(job_id: str, attempt: int, events: List[JobEventRecord]) -> Optional[JobExecution]:
    accepted = next((event for event in events if event.kind == JobEventKind.ACCEPTED), None)
    end = next((event for event in events if event.kind in _OUTCOME_OF_KIND and event.from_state in _ACTIVE_STATES), None)
    if accepted is None and (end is None or end.kind not in _RESULT_KINDS):
        return None
    worker_node_id = next((event.worker_node_id for event in events if event.worker_node_id is not None), None)
    outcome = ExecutionOutcome.RUNNING if end is None else _OUTCOME_OF_KIND[end.kind]
    return JobExecution(
        job_id=job_id,
        attempt=attempt,
        worker_node_id=worker_node_id,
        started_at=None if accepted is None else accepted.at,
        ended_at=None if end is None else end.at,
        outcome=outcome,
        error=None if end is None else _error_of(end, outcome),
    )


def executions_of(events: Iterable[JobEventRecord]) -> List[JobExecution]:
    """The executions of one job, oldest first, from its events in the order they were written."""
    by_attempt: Dict[int, List[JobEventRecord]] = {}
    for event in events:
        if event.attempt > 0:
            by_attempt.setdefault(event.attempt, []).append(event)
    executions = []
    for attempt in sorted(by_attempt):
        attempt_events = by_attempt[attempt]
        execution = _execution_of(attempt_events[0].job_id, attempt, attempt_events)
        if execution is not None:
            executions.append(execution)
    return executions


def executions_by_job(events_by_job: Dict[str, List[JobEventRecord]]) -> Dict[str, List[JobExecution]]:
    """The executions of every job of events_by_job (what events_of_jobs returns); a job that never ran has none."""
    return {job_id: executions_of(events) for job_id, events in events_by_job.items()}


def total_runtime_s(executions: Iterable[JobExecution], now: Optional[datetime] = None) -> float:
    """The runtimes of the executions added up; with now, a running one counts up to it."""
    total = 0.0
    for execution in executions:
        runtime = execution.runtime_s if now is None else execution.runtime_until(now)
        total += runtime or 0.0
    return total

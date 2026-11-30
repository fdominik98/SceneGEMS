from datetime import datetime, timedelta, timezone
from itertools import count
from typing import Any, Dict, Optional

from scenegems_tool.cluster.protocol.jobs import JobState
from scenegems_tool.persistence.schema import JobEventKind
from scenegems_tool.persistence.stores.job_executions import LEASE_EXPIRED, ExecutionOutcome, JobExecution, executions_by_job, executions_of, total_runtime_s
from scenegems_tool.persistence.stores.job_records import JobEventRecord

START = datetime(2026, 11, 30, 12, 0, 0, tzinfo=timezone.utc)
QUEUED, LEASED, RUNNING = JobState.QUEUED, JobState.LEASED, JobState.RUNNING


def at(seconds: float) -> datetime:
    return START + timedelta(seconds=seconds)


class Events:
    """Builds the events of one job the way the job store writes them."""

    def __init__(self, job_id: str = "job-1"):
        self.job_id = job_id
        self.events = []
        self._ids = count(1)
        self._attempt = 0
        self._worker_node: Optional[str] = None

    def _add(self, kind: JobEventKind, seconds: float, from_state: Optional[JobState], to_state: JobState, detail: Optional[Dict[str, Any]] = None) -> "Events":
        self.events.append(
            JobEventRecord(
                event_id=next(self._ids),
                job_id=self.job_id,
                at=at(seconds),
                kind=kind,
                from_state=from_state,
                to_state=to_state,
                attempt=self._attempt,
                lease_id=f"lease-{self._attempt}" if self._attempt else None,
                worker_node_id=self._worker_node,
                detail=detail or {},
            )
        )
        return self

    def submitted(self, seconds: float = 0) -> "Events":
        return self._add(JobEventKind.SUBMITTED, seconds, None, QUEUED)

    def leased(self, seconds: float, worker_node: str = "worker-node-a") -> "Events":
        self._attempt += 1
        self._worker_node = worker_node
        return self._add(JobEventKind.LEASED, seconds, QUEUED, LEASED)

    def accepted(self, seconds: float) -> "Events":
        return self._add(JobEventKind.ACCEPTED, seconds, LEASED, RUNNING)

    def succeeded(self, seconds: float, from_state: JobState = RUNNING) -> "Events":
        return self._add(JobEventKind.SUCCEEDED, seconds, from_state, JobState.SUCCEEDED)

    def attempt_failed(self, seconds: float, error: str) -> "Events":
        return self._add(JobEventKind.ATTEMPT_FAILED, seconds, RUNNING, QUEUED, {"error": error, "retryable": True})

    def failed(self, seconds: float, error: str) -> "Events":
        return self._add(JobEventKind.FAILED, seconds, RUNNING, JobState.FAILED, {"error": error, "retryable": False})

    def expired(self, seconds: float, to_state: JobState = QUEUED) -> "Events":
        return self._add(JobEventKind.EXPIRED, seconds, RUNNING, to_state, {"lease_expired_at": at(seconds).isoformat()})

    def rejected(self, seconds: float) -> "Events":
        return self._add(JobEventKind.REJECTED, seconds, LEASED, QUEUED, {"reason": "busy", "hold": True})

    def released(self, seconds: float, from_state: JobState = RUNNING) -> "Events":
        return self._add(JobEventKind.RELEASED, seconds, from_state, QUEUED, {"reason": "draining"})

    def cancelled(self, seconds: float, from_state: JobState) -> "Events":
        return self._add(JobEventKind.CANCELLED, seconds, from_state, JobState.CANCELLED, {"reason": "stopped by the operator"})


def test_a_job_that_never_ran_has_no_execution():
    assert executions_of([]) == []
    assert executions_of(Events().submitted().events) == []


def test_a_successful_execution_has_its_worker_node_start_end_and_runtime():
    events = Events().submitted().leased(2).accepted(3).succeeded(45.5).events
    assert executions_of(events) == [
        JobExecution(job_id="job-1", attempt=1, worker_node_id="worker-node-a", started_at=at(3), ended_at=at(45.5), outcome=ExecutionOutcome.SUCCEEDED, error=None),
    ]
    assert executions_of(events)[0].runtime_s == 42.5


def test_an_accepted_execution_runs_until_its_end():
    (execution,) = executions_of(Events().submitted().leased(2).accepted(3).events)
    assert (execution.outcome, execution.ended_at, execution.runtime_s) == (ExecutionOutcome.RUNNING, None, None)
    assert not execution.outcome.has_ended
    assert execution.runtime_until(at(13)) == 10.0


def test_the_runtime_of_an_ended_execution_does_not_count_on():
    (execution,) = executions_of(Events().submitted().leased(2).accepted(3).succeeded(8).events)
    assert execution.runtime_until(at(100)) == 5.0


def test_every_retried_attempt_is_an_execution_of_its_own():
    events = Events().submitted().leased(1, "worker-node-a").accepted(2).attempt_failed(12, "the solver crashed").leased(20, "worker-node-b").accepted(21).failed(51, "the solver crashed again").events
    first, second = executions_of(events)
    assert (first.attempt, first.worker_node_id, first.outcome, first.error, first.runtime_s) == (1, "worker-node-a", ExecutionOutcome.FAILED, "the solver crashed", 10.0)
    assert (second.attempt, second.worker_node_id, second.outcome, second.error, second.runtime_s) == (2, "worker-node-b", ExecutionOutcome.FAILED, "the solver crashed again", 30.0)


def test_an_expired_lease_ends_its_execution_whether_the_job_goes_on_or_fails():
    events = Events().submitted().leased(1).accepted(2).expired(62).leased(70).accepted(71).expired(131, JobState.FAILED).events
    first, second = executions_of(events)
    assert (first.outcome, first.error, first.runtime_s) == (ExecutionOutcome.EXPIRED, LEASE_EXPIRED, 60.0)
    assert (second.outcome, second.error, second.runtime_s) == (ExecutionOutcome.EXPIRED, LEASE_EXPIRED, 60.0)


def test_a_released_execution_carries_its_reason():
    (execution,) = executions_of(Events().submitted().leased(1).accepted(2).released(9).events)
    assert (execution.outcome, execution.error, execution.runtime_s) == (ExecutionOutcome.RELEASED, "draining", 7.0)


def test_a_cancel_ends_the_running_execution():
    (execution,) = executions_of(Events().submitted().leased(1).accepted(2).cancelled(5, RUNNING).events)
    assert (execution.outcome, execution.error, execution.ended_at) == (ExecutionOutcome.CANCELLED, "stopped by the operator", at(5))


def test_a_refused_offer_is_no_execution_and_keeps_its_attempt_number():
    events = Events().submitted().leased(1, "worker-node-a").rejected(2).leased(3, "worker-node-b").accepted(4).succeeded(10).events
    (execution,) = executions_of(events)
    assert (execution.attempt, execution.worker_node_id, execution.runtime_s) == (2, "worker-node-b", 6.0)


def test_an_offer_given_back_or_cancelled_before_it_was_accepted_is_no_execution():
    assert executions_of(Events().submitted().leased(1).released(2, LEASED).events) == []
    assert executions_of(Events().submitted().leased(1).cancelled(2, LEASED).events) == []


def test_a_cancel_of_a_queued_job_does_not_end_its_last_execution_again():
    # The cancel event of a queued job still carries the number of its last lease
    events = Events().submitted().leased(1).accepted(2).released(9).cancelled(30, QUEUED).events
    (execution,) = executions_of(events)
    assert (execution.outcome, execution.ended_at) == (ExecutionOutcome.RELEASED, at(9))


def test_a_cancel_of_a_job_never_leased_is_no_execution():
    assert executions_of(Events().submitted().cancelled(4, QUEUED).events) == []


def test_a_result_of_an_offer_never_accepted_is_an_execution_without_a_runtime():
    (execution,) = executions_of(Events().submitted().leased(1).succeeded(6, LEASED).events)
    assert (execution.outcome, execution.started_at, execution.ended_at, execution.runtime_s) == (ExecutionOutcome.SUCCEEDED, None, at(6), None)
    assert execution.runtime_until(at(60)) is None


def test_executions_by_job_keeps_jobs_that_never_ran():
    ran = Events("job-a").submitted().leased(1).accepted(2).succeeded(4).events
    waiting = Events("job-b").submitted().events
    by_job = executions_by_job({"job-a": ran, "job-b": waiting, "job-c": []})
    assert {job_id: [execution.outcome for execution in executions] for job_id, executions in by_job.items()} == {"job-a": [ExecutionOutcome.SUCCEEDED], "job-b": [], "job-c": []}
    assert by_job["job-a"][0].job_id == "job-a"


def test_the_total_runtime_adds_up_the_ended_executions():
    events = Events().submitted().leased(1).accepted(2).attempt_failed(12, "crashed").leased(20).accepted(21).events
    executions = executions_of(events)
    assert total_runtime_s(executions) == 10.0
    assert total_runtime_s(executions, now=at(26)) == 15.0
    assert total_runtime_s([]) == 0.0

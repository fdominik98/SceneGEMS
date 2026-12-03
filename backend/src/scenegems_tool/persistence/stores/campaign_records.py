"""Detached snapshots of campaigns, classes, tasks, task outputs, pipeline jobs and the engine's event cursor."""

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Dict, List, Optional, Sequence, Tuple

from scenegems_tool.cluster.protocol.jobs import JobState
from scenegems_tool.persistence.schema import (
    CampaignActualState,
    CampaignClassRow,
    CampaignClassState,
    CampaignConfigVersionRow,
    CampaignDesiredState,
    CampaignEventKind,
    CampaignEventRow,
    CampaignKind,
    CampaignOrigin,
    CampaignRow,
    CampaignTaskRow,
    JobEventKind,
    MonitorImplementation,
    PipelineJobRow,
    PipelineStage,
    StepKind,
    TaskState,
    TaskStep,
    TryOutcome,
    VerdictState,
)

# The classes of a campaign that generates edge cases: the edge case generation itself, and one class per FEC it finds
EDGE_CASE_GENERATION_CLASS_ID = "edge_case_generation"
GENERATED_CLASS_PREFIX = "generated/"
PATH_SEPARATOR = "/"  # between the segments of a task's path, one per step
INDEX_SEPARATOR = "."  # within the segment of an edge case generation (<scope>.<replica>) or a simulation (<run>.<replica>)


def path_segment(replica_index: int, scope_or_run: Optional[int] = None) -> str:
    """A task's own segment of its path: its replica index, after its scope or run when it has one."""
    return str(replica_index) if scope_or_run is None else f"{scope_or_run}{INDEX_SEPARATOR}{replica_index}"


def task_path(parent_path: Optional[str], replica_index: int, scope_or_run: Optional[int] = None) -> str:
    """The path of a task: its parent's path and its own segment (2/1/0.3); a root's is its segment alone."""
    segment = path_segment(replica_index, scope_or_run)
    return segment if parent_path is None else f"{parent_path}{PATH_SEPARATOR}{segment}"


def path_key(path: str) -> Tuple[int, ...]:
    """The numbers of a path in order (2/1/0.3 is (2, 1, 0, 3)): the key tasks sort by in tree order."""
    return tuple(int(number) for segment in path.split(PATH_SEPARATOR) for number in segment.split(INDEX_SEPARATOR))


@dataclass(frozen=True)
class ClassSpec:
    """A class as a new campaign takes it: from the catalog, with the replicas of its first step (the root tasks it starts; per scope for the edge case generation)."""

    class_id: str
    content_hash: str
    vessel_count: int
    obstacle_count: int
    replicas: int
    found_by: Optional[Tuple[Dict[str, Any], ...]] = None  # a generated FEC: the edge case generation task that found it


@dataclass(frozen=True)
class CampaignRecord:
    campaign_id: str
    name: str
    desired_state: CampaignDesiredState
    actual_state: CampaignActualState
    state_reason: Optional[str]
    config_version: int
    pinned_fingerprints: Dict[str, str]
    created_at: datetime
    updated_at: datetime
    started_at: Optional[datetime]
    finished_at: Optional[datetime]
    kind: CampaignKind = CampaignKind.CAMPAIGN
    origin: Optional[CampaignOrigin] = None  # None for campaigns made before Phase 6

    @classmethod
    def from_row(cls, row: CampaignRow) -> "CampaignRecord":
        return cls(
            campaign_id=row.id,
            name=row.name,
            desired_state=row.desired_state,
            actual_state=row.actual_state,
            state_reason=row.state_reason,
            config_version=row.config_version,
            pinned_fingerprints=dict(row.pinned_fingerprints),
            created_at=row.created_at,
            updated_at=row.updated_at,
            started_at=row.started_at,
            finished_at=row.finished_at,
            kind=row.kind,
            origin=row.origin,
        )


@dataclass(frozen=True)
class CampaignTotals:
    """What a campaign list row shows without a detail call: its tasks by step and state and its verdicts by step and state."""

    tasks: Dict[TaskStep, Dict[TaskState, int]] = field(default_factory=dict)
    verdicts: Dict[StepKind, Dict[VerdictState, int]] = field(default_factory=dict)


@dataclass(frozen=True)
class ConfigVersionRecord:
    campaign_id: str
    version: int
    config: Dict[str, Any]
    config_hash: str
    created_at: datetime

    @classmethod
    def from_row(cls, row: CampaignConfigVersionRow) -> "ConfigVersionRecord":
        return cls(campaign_id=row.campaign_id, version=row.version, config=dict(row.config), config_hash=row.config_hash, created_at=row.created_at)


@dataclass(frozen=True)
class ClassRecord:
    campaign_id: str
    class_id: str
    content_hash: str
    vessel_count: int
    obstacle_count: int
    replicas: int  # the root tasks it starts (per scope, for the edge case generation class)
    complete_count: int  # complete tasks of every step
    dropped_count: int  # dropped and failed tasks
    in_flight_count: int  # active tasks
    state: CampaignClassState
    state_reason: Optional[str]
    created_at: datetime
    updated_at: datetime
    finished_at: Optional[datetime]
    found_by: Optional[Tuple[Dict[str, Any], ...]] = None  # a generated FEC: the edge case generation task that found it (every one, for a campaign from before 2026-12)

    @classmethod
    def from_row(cls, row: CampaignClassRow) -> "ClassRecord":
        return cls(
            campaign_id=row.campaign_id,
            class_id=row.class_id,
            content_hash=row.content_hash,
            vessel_count=row.vessel_count,
            obstacle_count=row.obstacle_count,
            replicas=row.replicas,
            complete_count=row.complete_count,
            dropped_count=row.dropped_count,
            in_flight_count=row.in_flight_count,
            state=row.state,
            state_reason=row.state_reason,
            created_at=row.created_at,
            updated_at=row.updated_at,
            finished_at=row.finished_at,
            found_by=None if row.found_by is None else tuple(dict(entry) for entry in row.found_by),
        )


@dataclass(frozen=True)
class ClassCounts:
    """Task counts of one class; as stored on the class, or counted from its tasks."""

    complete: int = 0
    dropped: int = 0
    in_flight: int = 0


@dataclass(frozen=True)
class CampaignEventRecord:
    event_id: int
    campaign_id: str
    at: datetime
    kind: CampaignEventKind
    class_id: Optional[str]
    detail: Dict[str, Any]

    @classmethod
    def from_row(cls, row: CampaignEventRow) -> "CampaignEventRecord":
        return cls(event_id=row.id, campaign_id=row.campaign_id, at=row.at, kind=row.kind, class_id=row.class_id, detail=dict(row.detail))


@dataclass(frozen=True)
class TaskRecord:
    task_id: int
    campaign_id: str
    class_id: str
    step: TaskStep
    parent_id: Optional[int]
    path: str
    replica_index: int
    scope_index: Optional[int]
    run_index: Optional[int]
    seed: int
    config_version: int
    stage: PipelineStage
    state: TaskState
    version: int  # pass it back to move_task for an optimistic update
    output_artifact: Optional[str]
    output_complete: Optional[bool]
    progress: Dict[str, Any]
    reason: Optional[str]
    created_at: datetime
    updated_at: datetime
    finished_at: Optional[datetime]
    input_artifact: Optional[str] = None  # what a root task's step took; None for catalog classes and later tasks
    input_source: Optional[Dict[str, Any]] = None  # {campaign_id, task_id (case_id before format 4), step} or {file}

    @property
    def is_root(self) -> bool:
        return self.parent_id is None

    @property
    def path_key(self) -> Tuple[int, ...]:
        return path_key(self.path)

    @property
    def root_replica(self) -> int:
        """The replica index of the root task the task descends from (its own for a root)."""
        return int(self.path.split(PATH_SEPARATOR)[0].split(INDEX_SEPARATOR)[-1])

    @classmethod
    def from_row(cls, row: CampaignTaskRow) -> "TaskRecord":
        return cls(
            task_id=row.id,
            campaign_id=row.campaign_id,
            class_id=row.class_id,
            step=row.step,
            parent_id=row.parent_id,
            path=row.path,
            replica_index=row.replica_index,
            scope_index=row.scope_index,
            run_index=row.run_index,
            seed=row.seed,
            config_version=row.config_version,
            stage=row.stage,
            state=row.state,
            version=row.version,
            output_artifact=row.output_artifact,
            output_complete=row.output_complete,
            progress=dict(row.progress),
            reason=row.reason,
            created_at=row.created_at,
            updated_at=row.updated_at,
            finished_at=row.finished_at,
            input_artifact=row.input_artifact,
            input_source=None if row.input_source is None else dict(row.input_source),
        )


@dataclass(frozen=True)
class NewTask:
    """A task to create: its class and step, its parent (None for a root), its replica (and scope or run) and seed, and a root's input."""

    class_id: str
    step: TaskStep
    replica_index: int
    seed: int
    parent_id: Optional[int] = None
    parent_path: Optional[str] = None  # the parent's path; None for a root
    scope_index: Optional[int] = None
    run_index: Optional[int] = None
    config_version: int = 1
    stage: PipelineStage = PipelineStage.GENERATE_SCENE
    input_artifact: Optional[str] = None  # sha256 of a functional scenario, a scene or trajectories
    input_source: Optional[Dict[str, Any]] = None

    @property
    def path(self) -> str:
        return task_path(self.parent_path, self.replica_index, self.scope_index if self.scope_index is not None else self.run_index)


@dataclass(frozen=True)
class OutputArtifact:
    """The artifact an output row points at; size, kind and media type are None once the artifact record is gone."""

    sha256: str
    size_bytes: Optional[int]
    kind: Optional[str]
    media_type: Optional[str]
    pointer: Optional[str] = None  # JSON pointer into the document, such as /trajectories


@dataclass(frozen=True)
class TaskOutputRecord:
    """A task as a step's list shows it: the task, its output and its verdict in short.

    The output is the task's scene or trajectories, or for a simulation task the state log of its
    first repeat (the run its verdict judges; run_record_id). An edge case generation task has no output
    artifact: the FECs it found are listed with the FECs (found_by). valid says the task gave a
    usable output: the output exists and the task did not drop. complete is the trajectories' (or a
    run's) completeness, None for scenes. verdict_state, failed_rules, first_failure_time_s,
    encounters and encounter_roles are the task's verdict, None while it has none (or its step is
    not monitored).
    """

    task: TaskRecord
    artifact: Optional[OutputArtifact]
    valid: bool
    complete: Optional[bool]
    run_record_id: Optional[int]
    repeats: int  # the run records of a simulation task; 0 for the other steps
    verdict_state: Optional[VerdictState]
    failed_rules: Tuple[str, ...]
    first_failure_time_s: Optional[float] = None
    encounters: Optional[Dict[str, List[str]]] = None
    encounter_roles: Optional[Dict[str, Dict[str, Dict[str, List[str]]]]] = None
    verdict_monitor: Optional[MonitorImplementation] = None
    sensitive: Optional[bool] = None  # the verdict's; None without a verdict
    early_stop_time_s: Optional[float] = None
    margin: Optional[float] = None
    tries: int = 0  # the tries of the step's own job that exist: 0 before its first job, 1 without a new try
    last_try: int = 0  # the index of the newest try
    started_at: Optional[datetime] = None  # the first start of a job of those tries
    finished_at: Optional[datetime] = None  # their last end
    runtime_s: Optional[float] = None  # finished_at minus started_at once the task has ended

    @property
    def retried(self) -> bool:
        return self.last_try > 0


@dataclass(frozen=True)
class GeneratedFecRecord:
    """A FEC an edge case generation found: its class, functional scenario artifact and the edge case generation task that found it."""

    record: "ClassRecord"
    artifact: OutputArtifact
    found_by: Sequence[Dict[str, Any]] = ()


@dataclass(frozen=True)
class PipelineJobRecord:
    """One try of a job of a task: try 0 has the job's idempotency key, try t its key with :try:<t>."""

    pipeline_job_id: int
    idempotency_key: str
    campaign_id: str
    task_id: int
    stage: PipelineStage
    run_index: Optional[int]
    repeat_index: Optional[int]
    submission: Optional[Dict[str, Any]]  # kept until the job is linked
    job_id: Optional[str]  # None while it is an intent
    created_at: datetime
    submitted_at: Optional[datetime]
    try_index: int = 0
    outcome: Optional[TryOutcome] = None  # how the engine judged the try once its job ended
    outcome_reason: Optional[str] = None

    @property
    def is_intent(self) -> bool:
        return self.job_id is None

    @classmethod
    def from_row(cls, row: PipelineJobRow) -> "PipelineJobRecord":
        return cls(
            pipeline_job_id=row.id,
            idempotency_key=row.idempotency_key,
            campaign_id=row.campaign_id,
            task_id=row.task_id,
            stage=row.stage,
            run_index=row.run_index,
            repeat_index=row.repeat_index,
            submission=None if row.submission is None else dict(row.submission),
            job_id=row.job_id,
            created_at=row.created_at,
            submitted_at=row.submitted_at,
            try_index=row.try_index,
            outcome=row.outcome,
            outcome_reason=row.outcome_reason,
        )


@dataclass(frozen=True)
class IntentOutcome:
    pipeline_job: PipelineJobRecord
    created: bool  # False when an intent with the same idempotency key existed


@dataclass(frozen=True, order=True)
class CursorPosition:
    """A position in the job events: (transaction id, event id) of the last event processed."""

    tx_id: int = 0
    event_id: int = 0


START_OF_EVENTS = CursorPosition()


@dataclass(frozen=True)
class PipelineJobEvent:
    """A job event of a pipeline job, with the job's state, result and error at reading time."""

    position: CursorPosition
    event_id: int
    job_id: str
    at: datetime
    kind: JobEventKind
    attempt: int
    worker_node_id: Optional[str]
    detail: Dict[str, Any]
    pipeline_job: PipelineJobRecord
    job_state: JobState
    job_result: Optional[Dict[str, Any]]
    job_error: Optional[str]


@dataclass(frozen=True)
class EventBatch:
    """Events after a cursor, and the position to advance the cursor to once they are processed.

    The position may lie beyond the last event returned: events of other jobs or of other
    kinds in between need no processing, so the cursor skips them.
    """

    events: Tuple[PipelineJobEvent, ...]
    position: CursorPosition

"""Transactional primitives the control node's worker node registry, scheduler, lease manager and pipeline engine call.

Every store method returns detached snapshots (records), never ORM rows. Which worker node gets
which job, and when, is the scheduler's policy (P3.3), and how tasks advance is the pipeline
engine's (P4.4); the stores only guarantee that each step is atomic and safe under
concurrency. The worker node and job stores run each method in its own transaction; the campaign
stores take an optional session, so several calls commit together (store_session).

    worker_node_records.py       snapshots of a worker node and its capabilities
    worker_node_store.py         register from Hello, heartbeats, status, silent worker nodes offline
    job_records.py        snapshots of a job, a lease and the outcome of each primitive
    job_lifecycle.py      pure rules: when a lease is current, retries and their backoff, result idempotency
    job_claim.py          what a worker node can take, and the SKIP LOCKED query that finds it
    job_event_log.py      the append-only history of each job
    job_store.py          submit, claim, accept, renew, release, result, cancel, expire, hold
    store_session.py      the caller's session or a transaction of the method's own
    campaign_records.py   snapshots of campaigns, classes, tasks and their paths, task outputs, pipeline jobs, cursor positions
    campaign_store.py     campaigns with config versions and classes, kinds, states, events, totals, deletion
    task_store.py         classes with their counts and states, trees of tasks and their optimistic moves, task outputs, generated FECs
    pipeline_store.py     intents and links of a task's jobs (one per try), how each try ended, the cursor over the job events
    result_records.py     run records, verdicts, coverage and findings
    result_store.py       run records and task verdicts, written once, queries, coverage per class and step, findings per step
    artifact_records.py   artifact records and references, expiring uploads, unreferenced artifacts for the sweep
    calibration_store.py  calibration results by stack, fingerprints and environment
    setting_stores.py     the cluster's domain configuration and its saved campaign presets
    resource_sample_store.py  the worker nodes' resource samples per time bucket with an entry's jobs on each, and their pruning
    assurance_stores.py   all campaign and setting stores on one session factory, with a shared transaction
"""

from scenegems_tool.persistence.stores.artifact_records import UPLOAD_ROLE, ArtifactInsert, ArtifactMismatch, ArtifactRecord, ArtifactRecordStore, ArtifactReference, UnknownArtifact
from scenegems_tool.persistence.stores.assurance_stores import AssuranceStores
from scenegems_tool.persistence.stores.calibration_store import CalibrationResult, CalibrationStore, NewCalibrationResult
from scenegems_tool.persistence.stores.campaign_records import (
    EDGE_CASE_GENERATION_CLASS_ID,
    GENERATED_CLASS_PREFIX,
    START_OF_EVENTS,
    CampaignEventRecord,
    CampaignRecord,
    CampaignTotals,
    ClassCounts,
    ClassRecord,
    ClassSpec,
    ConfigVersionRecord,
    CursorPosition,
    EventBatch,
    GeneratedFecRecord,
    IntentOutcome,
    NewTask,
    OutputArtifact,
    PipelineJobEvent,
    PipelineJobRecord,
    TaskOutputRecord,
    TaskRecord,
    path_key,
    task_path,
)
from scenegems_tool.persistence.stores.campaign_store import CampaignStateConflict, CampaignStore, UnknownCampaign
from scenegems_tool.persistence.stores.job_records import CancelOutcome, ExpiredLease, JobEventRecord, JobRecord, Lease, ResultReport, ResultStatus, SubmitOutcome
from scenegems_tool.persistence.stores.job_store import IdempotencyKeyMismatch, JobStore, UnknownJob, UnknownWorkerNode
from scenegems_tool.persistence.stores.pipeline_store import ENGINE_CURSOR, TERMINAL_EVENT_KINDS, CursorConflict, PipelineJobConflict, PipelineStore, UnknownPipelineJob
from scenegems_tool.persistence.stores.resource_sample_store import MachineUse, ResourceBucket, ResourceSampleStore, WorkerNodeUse
from scenegems_tool.persistence.stores.result_records import ClassCoverage, ClassFindings, NewRunRecord, NewVerdict, RuleFindings, RunRecord, StepFindings, VerdictRecord
from scenegems_tool.persistence.stores.result_store import ResultStore
from scenegems_tool.persistence.stores.setting_stores import CampaignPresetStore, ClusterDomain, DomainStore, PresetNameTaken, SavedPreset, UnknownPreset
from scenegems_tool.persistence.stores.task_store import UNSET, ClassStateConflict, TaskConflict, TaskStore, UnknownClass, UnknownTask
from scenegems_tool.persistence.stores.worker_node_records import SlotState, WorkerNodeRecord
from scenegems_tool.persistence.stores.worker_node_store import WorkerNodeStore

__all__ = [
    "ENGINE_CURSOR",
    "EDGE_CASE_GENERATION_CLASS_ID",
    "GENERATED_CLASS_PREFIX",
    "START_OF_EVENTS",
    "TERMINAL_EVENT_KINDS",
    "UNSET",
    "UPLOAD_ROLE",
    "ArtifactInsert",
    "ArtifactMismatch",
    "ArtifactRecord",
    "ArtifactRecordStore",
    "ArtifactReference",
    "AssuranceStores",
    "CalibrationResult",
    "CalibrationStore",
    "CampaignEventRecord",
    "CampaignPresetStore",
    "CampaignRecord",
    "CampaignStateConflict",
    "CampaignStore",
    "CampaignTotals",
    "CancelOutcome",
    "SlotState",
    "ClassCounts",
    "ClassCoverage",
    "ClassFindings",
    "ClassRecord",
    "ClassSpec",
    "ClassStateConflict",
    "ClusterDomain",
    "ConfigVersionRecord",
    "CursorConflict",
    "CursorPosition",
    "DomainStore",
    "EventBatch",
    "GeneratedFecRecord",
    "ExpiredLease",
    "IdempotencyKeyMismatch",
    "IntentOutcome",
    "JobEventRecord",
    "JobRecord",
    "JobStore",
    "Lease",
    "MachineUse",
    "NewCalibrationResult",
    "NewTask",
    "NewRunRecord",
    "NewVerdict",
    "WorkerNodeRecord",
    "WorkerNodeStore",
    "WorkerNodeUse",
    "OutputArtifact",
    "PipelineJobConflict",
    "PipelineJobEvent",
    "PipelineJobRecord",
    "PipelineStore",
    "PresetNameTaken",
    "ResultReport",
    "ResultStatus",
    "ResultStore",
    "ResourceBucket",
    "ResourceSampleStore",
    "RuleFindings",
    "RunRecord",
    "SavedPreset",
    "StepFindings",
    "SubmitOutcome",
    "TaskConflict",
    "TaskOutputRecord",
    "TaskRecord",
    "TaskStore",
    "UnknownArtifact",
    "UnknownCampaign",
    "UnknownClass",
    "UnknownJob",
    "UnknownWorkerNode",
    "UnknownPipelineJob",
    "UnknownPreset",
    "UnknownTask",
    "VerdictRecord",
    "path_key",
    "task_path",
]

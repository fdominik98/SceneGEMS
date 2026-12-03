"""JSON views of campaigns and their FECs, tasks, jobs, results and events for the operator API.

Plain dictionaries with ISO times (UTC, as stored), in the style of views.py. Enum values
are their wire strings, and a verdict count map is keyed by the run index as a string.

The API calls what the stores call a class a FEC (functional equivalence class): fec_id,
fecs, fecs_open and so on, and the event kinds fec_complete, fec_partial and fec_abandoned
(stored as class_complete, class_partial and class_abandoned). A FEC runs a tree of tasks: its
replicas of the first step as roots, and per task the next step's replicas. It is complete when
every planned task of every step completed, partial when no task is active any more and some
were lost, abandoned when the campaign stopped first. A FEC view counts its tasks per step
(planned, complete, lost, in flight, not reached); planned_tasks reads the plan from the stored
config JSON. A task is named by its path in its FEC (2/1/0.3: scene replica 2, trajectories
replica 1, run 0 replica 3).

A list row (campaign_row_view) also says what the campaign's config says: the steps it runs, its input
and the campaigns its items came from, read from the stored config JSON so that this module needs no
config model (which pulls in numpy and the job type modules the control node keeps out of its startup).
"""

import json
from datetime import datetime
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Set

from scenegems_tool.persistence.stores import (
    EDGE_CASE_GENERATION_CLASS_ID,
    CampaignEventRecord,
    CampaignRecord,
    CampaignTotals,
    ClassCoverage,
    ClassRecord,
    ConfigVersionRecord,
    JobRecord,
    MachineUse,
    PipelineJobRecord,
    ResourceBucket,
    RunRecord,
    StepFindings,
    TaskOutputRecord,
    TaskRecord,
    VerdictRecord,
    WorkerNodeUse,
)
from scenegems_tool.persistence.stores.job_executions import JobExecution

EDGE_CASE_GENERATION_STEP_NAME = "edge_case_generation"  # the first step: its outputs are the FECs it found, and no monitor judges it
DEFAULT_STEP_NAMES = ("scene_generation", "trajectory_generation", "simulation")  # the steps of a config that names none
STEP_NAMES = (EDGE_CASE_GENERATION_STEP_NAME,) + DEFAULT_STEP_NAMES  # the chain, as the config and the API name its steps

# The config section of each step, where its replicas are (format 4)
STEP_SECTIONS = {"edge_case_generation": "edge_case_generation", "scene_generation": "scene_generation", "trajectory_generation": "trajectories", "simulation": "execution"}
TASK_STATES = ("active", "complete", "dropped", "failed", "cancelled")
LOST_STATES = ("dropped", "failed")

VERDICT_COLUMNS = (
    "verdict_id",
    "fec_id",
    "task_id",
    "path",
    "replica_index",
    "step",
    "run_index",
    "state",
    "monitor",
    "failed_rules",
    "first_failure_time_s",
    "margin",
    "sensitive",
    "early_stop_time_s",
    "encounters",
    "created_at",
)


def iso(value: Optional[datetime]) -> Optional[str]:
    return None if value is None else value.isoformat()


def campaign_view(campaign: CampaignRecord) -> Dict[str, Any]:
    return {
        "campaign_id": campaign.campaign_id,
        "name": campaign.name,
        "desired_state": campaign.desired_state.value,
        "actual_state": campaign.actual_state.value,
        "state_reason": campaign.state_reason,
        "kind": campaign.kind.value,
        "origin": None if campaign.origin is None else campaign.origin.value,  # None for campaigns made before Phase 6
        "config_version": campaign.config_version,
        "pinned_fingerprints": campaign.pinned_fingerprints,
        "created_at": iso(campaign.created_at),
        "updated_at": iso(campaign.updated_at),
        "started_at": iso(campaign.started_at),
        "finished_at": iso(campaign.finished_at),
    }


def config_steps(config: Mapping[str, Any]) -> List[str]:
    """The steps a stored config runs; a format 1 config, which stores none, runs scene generation, trajectory generation and simulation."""
    return list(config.get("steps") or DEFAULT_STEP_NAMES)


def config_input(config: Mapping[str, Any]) -> Dict[str, Any]:
    """The first step and how many items the config's input names: the items of a later start and the functional scenarios given as content."""
    given = config.get("input") or {}
    return {"first_step": config_steps(config)[0], "item_count": len(given.get("items") or []) + len(given.get("functional_scenarios") or [])}


def config_made_from(config: Mapping[str, Any]) -> List[str]:
    """The campaigns the config's items came from, in the order of the items, each once."""
    ids: List[str] = []
    for item in (config.get("input") or {}).get("items") or []:
        campaign_id = (item.get("source") or {}).get("campaign_id")
        if campaign_id is not None and campaign_id not in ids:
            ids.append(campaign_id)
    return ids


def config_monitored(config: Mapping[str, Any], step: str) -> bool:
    """Whether the config monitors a step. A generation step is monitored when its monitor is not empty (a format 1 config stores none); the simulation when any run's is; the edge case generation never."""
    if step == EDGE_CASE_GENERATION_STEP_NAME:
        return False
    if step == "scene_generation":
        return (config.get("scene_generation") or {}).get("monitor", "empty") != "empty"
    if step == "trajectory_generation":
        return (config.get("trajectories") or {}).get("monitor", "empty") != "empty"
    return any(run.get("monitor", "post_hoc") != "empty" for run in (config.get("execution") or {}).get("runs") or [])


def config_view(config: Mapping[str, Any]) -> Dict[str, Any]:
    """What a list row and a detail say about the campaign's config: steps, input and made_from."""
    return {"steps": config_steps(config), "input": config_input(config), "made_from": config_made_from(config)}


def config_replicas(config: Mapping[str, Any], step: str) -> int:
    """A step's replicas as the stored config has them: its section's from format 4 on, 1 before (a stored campaign is a chain)."""
    if int(config.get("format") or 1) < 4:
        return 1
    return int((config.get(STEP_SECTIONS[step]) or {}).get("replicas") or 1)


def planned_tasks(config: Mapping[str, Any], replicas: int, fec_id: str) -> Dict[str, int]:
    """The tasks a FEC plans per step once every task succeeds, read from the stored config JSON (as the engine's StageGraph.planned has them).

    The edge case generation class plans its replicas per scope; any other FEC its replicas of the first step
    a scenario runs (per run config for a first simulation), and per task of a step the next step's
    replicas (per run config for the simulation).
    """
    steps = config_steps(config)
    runs = len((config.get("execution") or {}).get("runs") or [{}]) if "simulation" in steps else 0
    if fec_id == EDGE_CASE_GENERATION_CLASS_ID and EDGE_CASE_GENERATION_STEP_NAME in steps:
        section = config.get("edge_case_generation") or {}
        scopes = len(section.get("scopes") or []) or 1
        return {EDGE_CASE_GENERATION_STEP_NAME: replicas * scopes}
    planned: Dict[str, int] = {}
    count = 0
    for position, step in enumerate(step for step in steps if step != EDGE_CASE_GENERATION_STEP_NAME):
        per_parent = replicas if position == 0 else config_replicas(config, step)
        count = per_parent * (runs if step == "simulation" else 1) * (1 if position == 0 else count)
        planned[step] = count
    return planned


def coverage_of_steps(planned: Mapping[str, int], tasks: Mapping[str, Mapping[str, int]]) -> Dict[str, Dict[str, int]]:
    """Per step a FEC plans: planned, complete, lost (dropped or failed), in flight, cancelled, and not reached (planned but never started)."""
    view = {}
    for step, count in planned.items():
        states = tasks.get(step, {})
        started = sum(states.values())
        view[step] = {
            "planned": count,
            "complete": states.get("complete", 0),
            "lost": sum(states.get(state, 0) for state in LOST_STATES),
            "in_flight": states.get("active", 0),
            "cancelled": states.get("cancelled", 0),
            "not_reached": max(0, count - started),
        }
    return view


def totals_view(totals: CampaignTotals) -> Dict[str, Any]:
    """Tasks by step and state and verdicts by step and state, with the enum values as keys."""
    return {
        "tasks": {step.value: {state.value: count for state, count in states.items()} for step, states in totals.tasks.items()},
        "verdicts": {step.value: {state.value: count for state, count in states.items()} for step, states in totals.verdicts.items()},
    }


def campaign_row_view(campaign: CampaignRecord, config: Optional[Mapping[str, Any]], totals: CampaignTotals) -> Dict[str, Any]:
    """A list row: the summary with the config's steps, input and made_from, and the totals, so the list needs no detail call per row."""
    return {**campaign_view(campaign), **config_view(config or {}), "totals": totals_view(totals)}


def verdict_counts(coverage: ClassCoverage) -> Dict[str, Dict[str, int]]:
    return {str(run_index): {state.value: count for state, count in states.items()} for run_index, states in coverage.verdicts.items()}


def class_view(record: ClassRecord, coverage: Optional[ClassCoverage] = None, config: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
    """A FEC with its replicas, task counts (in all; per step and state in tasks; per step planned, complete, lost, in flight and not reached
    in steps, given the stored config), simulation verdicts per run and, for a generated FEC, the edge case generation task that found it
    (every task, for a campaign from before 2026-12)."""
    tasks = {} if coverage is None else {step.value: {state.value: count for state, count in states.items()} for step, states in coverage.tasks.items()}
    return {
        "fec_id": record.class_id,
        "state": record.state.value,
        "state_reason": record.state_reason,
        "content_hash": record.content_hash,
        "vessel_count": record.vessel_count,
        "obstacle_count": record.obstacle_count,
        "replicas": record.replicas,
        "complete": record.complete_count,
        "dropped": record.dropped_count,
        "in_flight": record.in_flight_count,
        "tasks": tasks,
        "steps": {} if config is None else coverage_of_steps(planned_tasks(config, record.replicas, record.class_id), tasks),
        "found_by": None if record.found_by is None else [dict(entry) for entry in record.found_by],
        "verdicts": {} if coverage is None else verdict_counts(coverage),
        "created_at": iso(record.created_at),
        "updated_at": iso(record.updated_at),
        "finished_at": iso(record.finished_at),
    }


def classes_view(records: Sequence[ClassRecord], coverage: Iterable[ClassCoverage], config: Optional[Mapping[str, Any]] = None) -> List[Dict[str, Any]]:
    by_class = {entry.class_id: entry for entry in coverage}
    return [class_view(record, by_class.get(record.class_id), config) for record in records]


def campaign_detail_view(campaign: CampaignRecord, classes: List[Dict[str, Any]], config: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
    """The campaign with its FECs (counts and verdicts per run and state) and their totals; given its config, also steps, input and made_from.

    The totals count the scenarios' FECs and their tasks: the class of an edge case generation, with its edge case generation tasks, is
    listed among the FECs and left out of the totals.
    """
    counted = [entry for entry in classes if entry["fec_id"] != EDGE_CASE_GENERATION_CLASS_ID]
    verdicts: Dict[str, int] = {}
    for entry in counted:
        for states in entry["verdicts"].values():
            for state, count in states.items():
                verdicts[state] = verdicts.get(state, 0) + count
    view = campaign_view(campaign)
    if config is not None:
        view.update(config_view(config))
    view["totals"] = {
        "fecs": len(counted),
        "fecs_open": sum(1 for entry in counted if entry["state"] == "open"),
        "fecs_complete": sum(1 for entry in counted if entry["state"] == "complete"),
        "fecs_partial": sum(1 for entry in counted if entry["state"] == "partial"),
        "fecs_abandoned": sum(1 for entry in counted if entry["state"] == "abandoned"),
        "replicas": sum(entry["replicas"] for entry in counted),
        "complete": sum(entry["complete"] for entry in counted),
        "dropped": sum(entry["dropped"] for entry in counted),
        "in_flight": sum(entry["in_flight"] for entry in counted),
        "verdicts": verdicts,
    }
    view["fecs"] = classes
    return view


def task_view(task: TaskRecord) -> Dict[str, Any]:
    """A task: its FEC, step, place in the tree (parent, path, replica, scope or run), seed, stage, state, output and input."""
    return {
        "task_id": task.task_id,
        "campaign_id": task.campaign_id,
        "fec_id": task.class_id,
        "step": task.step.value,
        "parent_id": task.parent_id,
        "path": task.path,
        "replica_index": task.replica_index,
        "scope_index": task.scope_index,
        "run_index": task.run_index,
        "seed": task.seed,
        "config_version": task.config_version,
        "stage": task.stage.value,
        "state": task.state.value,
        "output_artifact": task.output_artifact,
        "output_complete": task.output_complete,
        "input_artifact": task.input_artifact,
        "input_source": task.input_source,
        "reason": task.reason,
        "created_at": iso(task.created_at),
        "updated_at": iso(task.updated_at),
        "finished_at": iso(task.finished_at),
    }


def execution_view(execution: JobExecution) -> Dict[str, Any]:
    """One execution of a job: the attempt a worker node worked on, from when to when, and how it ended."""
    return {
        "attempt": execution.attempt,
        "worker_node_id": execution.worker_node_id,
        "started_at": iso(execution.started_at),
        "ended_at": iso(execution.ended_at),
        "runtime_s": execution.runtime_s,
        "outcome": execution.outcome.value,
        "error": execution.error,
    }


def task_job_view(pipeline_job: PipelineJobRecord, job: Optional[JobRecord], executions: Sequence[JobExecution] = ()) -> Dict[str, Any]:
    """One try of a task's job: the pipeline link with its try and how the engine judged it, the seed and time limit it ran with, its executions (one per attempt
    a worker node worked on) and the job's state without its payload and result (GET /cluster/jobs/<id> has those)."""
    payload = {} if job is None else job.payload
    view: Dict[str, Any] = {
        "seed": payload.get("seed", payload.get("random_seed")),
        "timeout_s": payload.get("timeout_s"),
        "executions": [execution_view(execution) for execution in executions],
        "stage": pipeline_job.stage.value,
        "run_index": pipeline_job.run_index,
        "repeat_index": pipeline_job.repeat_index,
        "try_index": pipeline_job.try_index,
        "outcome": None if pipeline_job.outcome is None else pipeline_job.outcome.value,
        "outcome_reason": pipeline_job.outcome_reason,
        "idempotency_key": pipeline_job.idempotency_key,
        "job_id": pipeline_job.job_id,
        "intent": pipeline_job.is_intent,
        "created_at": iso(pipeline_job.created_at),
        "submitted_at": iso(pipeline_job.submitted_at),
        "job": None,
    }
    if job is not None:
        view["job"] = {
            "job_type": job.job_type.value,
            "state": job.state.value,
            "priority": job.priority,
            "attempt": job.attempt,
            "failed_attempts": job.failed_attempts,
            "max_attempts": job.max_attempts,
            "lease_owner": job.lease_owner,
            "available_at": iso(job.available_at),
            "started_at": iso(job.started_at),
            "finished_at": iso(job.finished_at),
            "error": job.error,
        }
    return view


def run_record_view(record: RunRecord) -> Dict[str, Any]:
    return {
        "run_record_id": record.run_record_id,
        "task_id": record.task_id,
        "path": record.path,
        "replica_index": record.replica_index,
        "campaign_id": record.campaign_id,
        "fec_id": record.class_id,
        "run_index": record.run_index,
        "repeat_index": record.repeat_index,
        "trajectory_generator": None if record.trajectory_generator is None else record.trajectory_generator.value,  # None for a recorded live session
        "source": record.source.value,
        "trajectories_complete": record.trajectories_complete,
        "stack": record.stack,
        "repeatability_tier": record.repeatability_tier,
        "environment": record.environment,
        "seed": record.seed,
        "dt": record.dt,
        "steps": record.steps,
        "state_digest": record.state_digest,
        "artifacts": record.artifacts,
        "job_id": record.job_id,
        "worker_node_id": record.worker_node_id,
        "fingerprints": record.fingerprints,
        "durations_s": record.durations_s,
        "created_at": iso(record.created_at),
    }


def verdict_view(verdict: VerdictRecord) -> Dict[str, Any]:
    return {
        "verdict_id": verdict.verdict_id,
        "task_id": verdict.task_id,
        "path": verdict.path,
        "replica_index": verdict.replica_index,
        "campaign_id": verdict.campaign_id,
        "fec_id": verdict.class_id,
        "step": verdict.step.value,
        "run_index": verdict.run_index,
        "run_record_id": verdict.run_record_id,
        "state": verdict.state.value,
        "monitor": verdict.monitor.value,
        "rule_outcomes": verdict.rule_outcomes,
        "failed_rules": list(verdict.failed_rules),
        "first_failure_time_s": verdict.first_failure_time_s,
        "margin": verdict.margin,
        "sensitive": verdict.sensitive,
        "early_stop_time_s": verdict.early_stop_time_s,
        "encounters": verdict.encounters,
        "encounter_roles": verdict.encounter_roles,
        "created_at": iso(verdict.created_at),
    }


def verdict_row(verdict: VerdictRecord) -> List[Any]:
    """The verdict as a CSV row in VERDICT_COLUMNS order: failed rules joined with a semicolon, encounters as compact JSON, empty cells for nulls."""
    values = verdict_view(verdict)
    values["failed_rules"] = ";".join(verdict.failed_rules)
    if verdict.encounters is not None:
        values["encounters"] = json.dumps(verdict.encounters, separators=(",", ":"))
    return ["" if values[column] is None else values[column] for column in VERDICT_COLUMNS]


# Event kinds and detail keys the API names after FECs; the stored ones keep their names
EVENT_KIND_NAMES = {"class_complete": "fec_complete", "class_partial": "fec_partial", "class_abandoned": "fec_abandoned"}
EVENT_DETAIL_KEYS = {"classes": "fecs"}


def event_view(event: CampaignEventRecord) -> Dict[str, Any]:
    detail = {EVENT_DETAIL_KEYS.get(key, key): value for key, value in event.detail.items()} if isinstance(event.detail, Mapping) else event.detail
    return {"event_id": event.event_id, "at": iso(event.at), "kind": EVENT_KIND_NAMES.get(event.kind.value, event.kind.value), "fec_id": event.class_id, "detail": detail}


def output_verdict_view(output: TaskOutputRecord) -> Optional[Dict[str, Any]]:
    """The task's verdict, in short: enough for the monitor result summary of a row, the rule outcomes stay with the verdict route."""
    if output.verdict_state is None:
        return None
    return {
        "state": output.verdict_state.value,
        "failed_rules": list(output.failed_rules),
        "first_failure_time_s": output.first_failure_time_s,
        "encounters": output.encounters,
        "encounter_roles": output.encounter_roles,
        "monitor": None if output.verdict_monitor is None else output.verdict_monitor.value,
        "sensitive": output.sensitive,
        "early_stop_time_s": output.early_stop_time_s,
        "margin": output.margin,
    }


def _source_view(source: Optional[Dict[str, Any]], source_exists: Callable[[str], bool]) -> Optional[Dict[str, Any]]:
    """An input source; one whose campaign was deleted since reads as {}."""
    if source is not None and source.get("campaign_id") is not None and not source_exists(source["campaign_id"]):
        return {}
    return source


def task_row_view(task: TaskRecord, source_exists: Callable[[str], bool] = lambda campaign_id: True) -> Dict[str, Any]:
    """A task as a row of the task list: its input source reads {} once the campaign it names was deleted."""
    return {**task_view(task), "input_source": _source_view(task.input_source, source_exists)}


def config_timeout_s(config: Mapping[str, Any], step: str) -> Optional[float]:
    """The time limit of each try of a step's own job as the stored config has it; None where the config names none (a run without one takes its stack's default)."""
    if step == "scene_generation" and int(config.get("format") or 1) < 4:
        return (config.get("domain") or {}).get("scene_generation_timeout_s")
    return (config.get(STEP_SECTIONS[step]) or {}).get("timeout_s")


def task_output_view(
    output: TaskOutputRecord,
    source_exists: Callable[[str], bool] = lambda campaign_id: True,
    try_seed: Optional[int] = None,
    timeout_s: Optional[float] = None,
    total_runtime_s: Optional[float] = None,
) -> Dict[str, Any]:
    """A task of a step with its output, verdict, tries and runtimes. The artifact is None while the task has none or once its record is gone.

    A simulation task's output is the state log of its first repeat (run_record_id), the run its verdict judges; repeats counts its run records.
    tries counts the tries of the step's own job, try_seed is the seed of the newest one and timeout_s the time limit of each (both given by the caller);
    runtime_s is the time from the first start to the last end of those jobs once the task has ended, total_runtime_s what the worker nodes spent on
    every job of the task in executions that ended (given by the caller from the job events).
    """
    artifact = output.artifact
    reference = None
    if artifact is not None and artifact.size_bytes is not None and artifact.kind is not None:
        reference = {"sha256": artifact.sha256, "size_bytes": artifact.size_bytes, "kind": artifact.kind, "media_type": artifact.media_type, "pointer": artifact.pointer}
    view = task_view(output.task)
    view.update(
        input_source=_source_view(output.task.input_source, source_exists),
        artifact=reference,
        valid=output.valid,
        complete=output.complete,
        run_record_id=output.run_record_id,
        repeats=output.repeats,
        verdict=output_verdict_view(output),
        tries=output.tries,
        retried=output.retried,
        try_seed=try_seed,
        timeout_s=timeout_s,
        started_at=iso(output.started_at),
        finished_at=iso(output.finished_at),
        runtime_s=output.runtime_s,
        total_runtime_s=total_runtime_s,
    )
    return view


def source_campaigns(tasks: Iterable[TaskRecord]) -> Set[str]:
    """The campaigns the tasks' input sources name."""
    return {task.input_source["campaign_id"] for task in tasks if task.input_source is not None and task.input_source.get("campaign_id") is not None}


def findings_view(step: str, findings: StepFindings) -> Dict[str, Any]:
    """The findings of a step, which echo the step as the API names it (scene_generation, not scene)."""
    verdicts = {state.value: count for state, count in findings.verdicts.items()}
    return {
        "step": step,
        "monitored": findings.monitored,
        "tasks": {state.value: count for state, count in findings.tasks.items()},
        "outputs": {"count": findings.outputs_count, "valid": findings.outputs_valid, "complete": findings.outputs_complete},
        "verdicts": {"passed": verdicts.get("passed", 0), "failed": verdicts.get("failed", 0), "unmonitored": verdicts.get("unmonitored", 0)},
        "failed_rules": [
            {"rule": rule.rule, "count": rule.count, "first_failure_time_s": {"min": rule.first_failure_time_min_s, "median": rule.first_failure_time_median_s}, "scope": rule.scope}
            for rule in findings.failed_rules
        ],
        "encounter_types": findings.encounter_types,
        "fecs": [{"fec_id": entry.class_id, "tasks": entry.tasks, "passed": entry.passed, "failed": entry.failed} for entry in findings.classes],
        "durations_s": {"median": findings.duration_median_s, "p90": findings.duration_p90_s},
        "tries": {"count": findings.tries, "tasks_retried": findings.tasks_retried},
    }


def validated_campaign_view(validated: Any) -> Dict[str, Any]:
    """What validating a config found: its hash, the FECs it selects with their replicas, the tasks it plans per step and the runs (a ValidatedCampaign; nothing is stored)."""
    return {
        "valid": True,
        "name": validated.config.name,
        "config_hash": validated.config_hash,
        "fecs": [
            {
                "fec_id": spec.class_id,
                "content_hash": spec.content_hash,
                "vessel_count": spec.vessel_count,
                "obstacle_count": spec.obstacle_count,
                "replicas": spec.replicas,
            }
            for spec in validated.classes
        ],
        "tasks_planned": {step.value: count for step, count in validated.tasks_planned.items()},
        "runs": [
            {"run_index": stacks.run_index, "name": validated.config.execution.runs[stacks.run_index].name, "repeatability_tier": stacks.repeatability_tier, "warnings": list(stacks.warnings)}
            for stacks in validated.runs
        ],
    }


def config_version_view(version: ConfigVersionRecord) -> Dict[str, Any]:
    return {"version": version.version, "config_hash": version.config_hash, "created_at": iso(version.created_at), "config": version.config}


def resource_usage_view(use: Optional[MachineUse]) -> Dict[str, Any]:
    """The machine use over an entry's run: per worker node, its samples per bucket with t in seconds from the start. An entry that never started has none."""
    if use is None:
        return {"start": None, "end": None, "live": False, "bucket_s": None, "worker_nodes": []}
    return {
        "start": iso(use.start),
        "end": iso(use.end),
        "live": use.live,
        "bucket_s": use.bucket_s,
        "worker_nodes": [_worker_node_use_view(worker_node, use.start) for worker_node in use.worker_nodes],
    }


def _per_job_type(counts: Mapping[Any, Any]) -> Dict[str, Any]:
    return {job_type.value: count for job_type, count in sorted(counts.items(), key=lambda item: item[0].value)}


def _worker_node_use_view(worker_node: WorkerNodeUse, start: datetime) -> Dict[str, Any]:
    """A worker node's samples, with its most CPUs, memory and slots per job type over the run (what a chart scales to)."""
    buckets = worker_node.buckets
    slots: Dict[Any, int] = {}
    for bucket in buckets:
        for job_type, count in bucket.slots.items():
            slots[job_type] = max(count, slots.get(job_type, 0))
    return {
        "worker_node_id": worker_node.worker_node_id,
        "name": worker_node.name,
        "machine": worker_node.machine,
        "cpus": max((bucket.cpus for bucket in buckets), default=None),
        "memory_mb": max((bucket.memory_mb for bucket in buckets), default=None),
        "slots": _per_job_type(slots),
        "campaign_executions": worker_node.campaign_executions,
        "samples": [_bucket_view(bucket, start) for bucket in buckets],
    }


def _bucket_view(bucket: ResourceBucket, start: datetime) -> Dict[str, Any]:
    return {
        "t": round((bucket.start - start).total_seconds(), 3),
        "cpu_usage": bucket.cpu_usage,
        "load": bucket.load_average,
        "memory_used_mb": bucket.memory_used_mb,
        "memory_mb": bucket.memory_mb,
        "free_disk_mb": bucket.free_disk_mb,
        "slots": _per_job_type(bucket.slots),
        "slots_in_use": None if bucket.slots_in_use is None else _per_job_type(bucket.slots_in_use),
        "campaign_jobs": _per_job_type(bucket.campaign_jobs),
    }

"""The export of a whole campaign as one ZIP file, streamed.

The archive holds what Campaign History shows of the campaign, as files a spreadsheet or a script
reads:

    config.yaml            the current config (config_v<n>.yaml: each earlier version)
    summary.md             the campaign in a few lines: states, steps, tasks per step, FECs
    fecs.csv               one row per FEC: state, replicas, and per step planned, complete, lost
    tasks.csv              one row per task: step, FEC, path, parent, seed, state, tries, runtimes,
                           output, monitor result
    tries.csv              one row per execution of a try of a task's job (a try that never ran: one row)
    run_records.csv        one row per run record
    monitor_results.csv    one row per verdict (the columns of the verdict CSV route)
    rule_outcomes.csv      one row per rule outcome of a verdict
    events.csv             the campaign's events
    outputs.csv            (with outputs) one row per output the campaign holds, with its file in the archive
    outputs/<FEC>/<path>/<role>.json.gz    (with outputs) each output as the artifact store keeps it

The archive is written as it is read: every list comes from its store a page at a time and every
output from the artifact store in chunks, so a campaign of any size streams in bounded memory.
Each list is read once: tries.csv is written from the pages that tasks.csv reads, and
rule_outcomes.csv from those of monitor_results.csv. As a ZIP holds one file after the other, the
rows of the second file wait in a Spool (in memory up to SPOOL_MEMORY bytes, in a temporary file
beyond) until the first is written. The ZIP is written to a stream that cannot seek, so its
members carry data descriptors and zip64 sizes; the outputs are stored as they are (gzip), not
compressed again. An output whose file the artifact sweep has removed is listed in outputs.csv
without a file.

The row functions are pure; CampaignExport reads the stores.
"""

import csv
import io
import json
import tempfile
import zipfile
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Dict, Iterable, Iterator, List, Mapping, Optional, Sequence, Tuple

import yaml

from scenegems_tool.cluster.control_node.api.campaign_views import VERDICT_COLUMNS, classes_view, config_steps, config_timeout_s, iso, verdict_row
from scenegems_tool.persistence.artifacts.artifact_store import ArtifactNotFound
from scenegems_tool.persistence.schema import ArtifactHolderKind, TaskStep
from scenegems_tool.persistence.stores import AssuranceStores, CampaignEventRecord, CampaignRecord, PipelineJobRecord, RunRecord, TaskOutputRecord, VerdictRecord
from scenegems_tool.persistence.stores.artifact_records import ArtifactReference
from scenegems_tool.persistence.stores.job_executions import JobExecution, executions_by_job, total_runtime_s

PAGE = 500  # rows read from a store at once
ARTIFACT_CHUNK = 1 << 16  # bytes read from an output's file at once
SPOOL_MEMORY = 8 << 20  # bytes of a spooled file kept in memory; a larger one moves to a temporary file
STEP_ORDER = ("edge_case_generation", "scene_generation", "trajectory_generation", "simulation")
COVERAGE_COLUMNS = ("planned", "complete", "lost", "in_flight", "cancelled", "not_reached")

FEC_COLUMNS = ("fec_id", "state", "state_reason", "content_hash", "vessel_count", "obstacle_count", "replicas", "complete", "dropped", "in_flight", "found_by") + tuple(
    f"{step}_{column}" for step in STEP_ORDER for column in COVERAGE_COLUMNS
)
TASK_COLUMNS = (
    "task_id",
    "step",
    "fec_id",
    "path",
    "parent_id",
    "replica_index",
    "run_index",
    "scope_index",
    "seed",
    "state",
    "reason",
    "tries",
    "retried",
    "timeout_s",
    "started_at",
    "finished_at",
    "runtime_s",
    "total_runtime_s",
    "output",
    "output_valid",
    "output_complete",
    "monitor_result",
    "failed_rules",
    "first_failure_time_s",
)
TRY_COLUMNS = (
    "task_id",
    "step",
    "fec_id",
    "path",
    "stage",
    "run_index",
    "repeat_index",
    "try_index",
    "try_outcome",
    "try_reason",
    "job_id",
    "attempt",
    "worker_node_id",
    "started_at",
    "ended_at",
    "runtime_s",
    "outcome",
    "error",
)
RUN_RECORD_COLUMNS = (
    "run_record_id",
    "task_id",
    "fec_id",
    "path",
    "run_index",
    "repeat_index",
    "source",
    "trajectory_generator",
    "trajectories_complete",
    "repeatability_tier",
    "seed",
    "dt",
    "steps",
    "state_digest",
    "job_id",
    "worker_node_id",
    "stack",
    "environment",
    "artifacts",
    "durations_s",
    "created_at",
)
RULE_OUTCOME_COLUMNS = ("verdict_id", "task_id", "fec_id", "path", "step", "run_index", "relation", "rule", "outcome", "time_s")
EVENT_COLUMNS = ("event_id", "at", "kind", "fec_id", "detail")
OUTPUT_COLUMNS = ("holder", "holder_id", "task_id", "fec_id", "path", "role", "sha256", "kind", "media_type", "size_bytes", "file")


def compact(value: Any) -> str:
    """A JSON value in one CSV cell."""
    return json.dumps(value, separators=(",", ":"), sort_keys=True)


def cell(value: Any) -> Any:
    """A value as a CSV cell: empty for None, ISO for a time, the wire string of an enum."""
    if value is None:
        return ""
    if isinstance(value, datetime):
        return iso(value)
    return getattr(value, "value", value)


# Rows


def fec_row(view: Mapping[str, Any]) -> List[Any]:
    """A FEC view (campaign_views.class_view with its config) as a row: the counts of each step it plans, empty for a step it does not."""
    steps = view.get("steps") or {}
    row = [cell(view.get(column)) for column in FEC_COLUMNS[:10]]
    row.append("" if view.get("found_by") is None else compact(view["found_by"]))
    for step in STEP_ORDER:
        coverage = steps.get(step)
        row.extend("" if coverage is None else coverage[column] for column in COVERAGE_COLUMNS)
    return row


def task_row(output: TaskOutputRecord, timeout_s: Optional[float], spent_s: Optional[float]) -> List[Any]:
    task = output.task
    values = {
        "task_id": task.task_id,
        "step": task.step,
        "fec_id": task.class_id,
        "path": task.path,
        "parent_id": task.parent_id,
        "replica_index": task.replica_index,
        "run_index": task.run_index,
        "scope_index": task.scope_index,
        "seed": task.seed,
        "state": task.state,
        "reason": task.reason,
        "tries": output.tries,
        "retried": output.retried,
        "timeout_s": timeout_s,
        "started_at": output.started_at,
        "finished_at": output.finished_at,
        "runtime_s": output.runtime_s,
        "total_runtime_s": spent_s,
        "output": None if output.artifact is None else output.artifact.sha256,
        "output_valid": output.valid,
        "output_complete": output.complete,
        "monitor_result": output.verdict_state,
        "failed_rules": ";".join(output.failed_rules),
        "first_failure_time_s": output.first_failure_time_s,
    }
    return [cell(values[column]) for column in TASK_COLUMNS]


def try_rows(output: TaskOutputRecord, tries: Sequence[PipelineJobRecord], executions: Mapping[str, Sequence[JobExecution]]) -> List[List[Any]]:
    """One row per execution of each try of the task's jobs (every stage); a try whose job never ran, or was never submitted, has one row without an execution."""
    task = output.task
    rows = []
    for attempt in tries:
        head = [
            task.task_id,
            cell(task.step),
            task.class_id,
            task.path,
            cell(attempt.stage),
            cell(attempt.run_index),
            cell(attempt.repeat_index),
            attempt.try_index,
            cell(attempt.outcome),
            cell(attempt.outcome_reason),
            cell(attempt.job_id),
        ]
        ran = executions.get(attempt.job_id, ()) if attempt.job_id is not None else ()
        if not ran:
            rows.append(head + [""] * 7)
        for execution in ran:
            rows.append(
                head
                + [execution.attempt, cell(execution.worker_node_id), cell(execution.started_at), cell(execution.ended_at), cell(execution.runtime_s), cell(execution.outcome), cell(execution.error)]
            )
    return rows


def run_record_row(record: RunRecord) -> List[Any]:
    values = {
        "run_record_id": record.run_record_id,
        "task_id": record.task_id,
        "fec_id": record.class_id,
        "path": record.path,
        "run_index": record.run_index,
        "repeat_index": record.repeat_index,
        "source": record.source,
        "trajectory_generator": record.trajectory_generator,
        "trajectories_complete": record.trajectories_complete,
        "repeatability_tier": record.repeatability_tier,
        "seed": record.seed,
        "dt": record.dt,
        "steps": record.steps,
        "state_digest": record.state_digest,
        "job_id": record.job_id,
        "worker_node_id": record.worker_node_id,
        "stack": compact(record.stack),
        "environment": compact(record.environment),
        "artifacts": compact(record.artifacts),
        "durations_s": compact(record.durations_s),
        "created_at": record.created_at,
    }
    return [cell(values[column]) for column in RUN_RECORD_COLUMNS]


def rule_outcome_rows(verdict: VerdictRecord) -> List[List[Any]]:
    """One row per outcome of a rule for a relation: rule_outcomes is {relation: {rule: {outcome: time in seconds}}}; a rule stored another way is one row with its value as the outcome."""
    head = [verdict.verdict_id, verdict.task_id, verdict.class_id, cell(verdict.path), cell(verdict.step), verdict.run_index]
    rows = []
    for relation, rules in sorted((verdict.rule_outcomes or {}).items()):
        if not isinstance(rules, Mapping):
            rows.append(head + [relation, "", compact(rules), ""])
            continue
        for rule, outcomes in sorted(rules.items()):
            if not isinstance(outcomes, Mapping):
                rows.append(head + [relation, rule, compact(outcomes), ""])
                continue
            for outcome, at in sorted(outcomes.items()):
                rows.append(head + [relation, rule, outcome, cell(at) if isinstance(at, (int, float)) and not isinstance(at, bool) else compact(at)])
    return rows


def event_row(event: CampaignEventRecord) -> List[Any]:
    return [event.event_id, iso(event.at), cell(event.kind), cell(event.class_id), compact(event.detail)]


def output_file_name(class_id: str, path: str, role: str, media_type: Optional[str], repeat_index: Optional[int] = None) -> str:
    """Where an output is in the archive: outputs/<FEC>/<path>/<role>, under repeat_<n> for a run's; gzip as stored, named by its media type."""
    extension = "json" if media_type is None or "json" in media_type else "txt"
    safe_role = role.replace(":", "_").replace("/", "_")
    folder = f"outputs/{class_id}/{path}" + ("" if repeat_index is None else f"/repeat_{repeat_index}")
    return f"{folder}/{safe_role}.{extension}.gz"


def summary_text(campaign: CampaignRecord, config: Mapping[str, Any], fecs: Sequence[Mapping[str, Any]], with_outputs: bool) -> str:
    """The campaign in a few lines, as Markdown."""
    steps = config_steps(config)
    lines = [
        f"# {campaign.name}",
        "",
        f"- Campaign: `{campaign.campaign_id}` ({campaign.kind.value}{'' if campaign.origin is None else ', made by ' + campaign.origin.value.replace('_', ' ')})",
        f"- State: {campaign.actual_state.value}" + (f" ({campaign.state_reason})" if campaign.state_reason else ""),
        f"- Created: {iso(campaign.created_at)}; started: {iso(campaign.started_at) or 'not yet'}; finished: {iso(campaign.finished_at) or 'not yet'}",
        f"- Config: version {campaign.config_version}, format {config.get('format') or 1}",
        f"- Steps: {', '.join(step.replace('_', ' ') for step in steps)}",
        f"- Outputs in this archive: {'yes (outputs.csv lists them)' if with_outputs else 'no'}",
        "",
        "## FECs",
        "",
    ]
    states: Dict[str, int] = {}
    for fec in fecs:
        states[fec["state"]] = states.get(fec["state"], 0) + 1
    lines.append(f"{len(fecs)} in all: " + (", ".join(f"{count} {state}" for state, count in sorted(states.items())) or "none"))
    lines += ["", "## Tasks per step", "", "| Step | Planned | Complete | Lost | In flight | Cancelled | Not reached |", "| --- | --- | --- | --- | --- | --- | --- |"]
    for step in STEP_ORDER:
        totals = {column: 0 for column in COVERAGE_COLUMNS}
        seen = False
        for fec in fecs:
            coverage = (fec.get("steps") or {}).get(step)
            if coverage is not None:
                seen = True
                for column in COVERAGE_COLUMNS:
                    totals[column] += coverage[column]
        if seen:
            lines.append(f"| {step.replace('_', ' ')} | " + " | ".join(str(totals[column]) for column in COVERAGE_COLUMNS) + " |")
    lines += ["", "The CSV files of this archive hold one row per FEC, task, try, run record, monitor result, rule outcome and event.", ""]
    return "\n".join(lines)


# The ZIP stream


@dataclass(frozen=True)
class Member:
    """One file of the archive: its name and its content in chunks; stored members (the gzip outputs) are not compressed again."""

    name: str
    chunks: Iterable[bytes]
    stored: bool = False


class _Sink:
    """A write-only stream that cannot seek: zipfile then writes data descriptors, and what it wrote is taken out piece by piece."""

    def __init__(self) -> None:
        self._parts: List[bytes] = []
        self._position = 0

    def write(self, data: bytes) -> int:
        self._parts.append(bytes(data))
        self._position += len(data)
        return len(data)

    def tell(self) -> int:
        return self._position

    def flush(self) -> None:
        return None

    def take(self) -> bytes:
        data = b"".join(self._parts)
        self._parts.clear()
        return data


def zip_stream(members: Iterable[Member], modified: Optional[datetime] = None) -> Iterator[bytes]:
    """The ZIP of the members, piece by piece as they are read; every member may exceed 4 GiB (zip64)."""
    sink = _Sink()
    stamp = (modified or datetime(1980, 1, 1)).timetuple()[:6]
    with zipfile.ZipFile(sink, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as archive:  # type: ignore[arg-type]
        for member in members:
            info = zipfile.ZipInfo(member.name, date_time=max(stamp, (1980, 1, 1, 0, 0, 0)))
            info.compress_type = zipfile.ZIP_STORED if member.stored else zipfile.ZIP_DEFLATED
            with archive.open(info, "w", force_zip64=True) as target:
                for chunk in member.chunks:
                    target.write(chunk)
                    data = sink.take()
                    if data:
                        yield data
            data = sink.take()
            if data:
                yield data
    data = sink.take()
    if data:
        yield data


def csv_chunks(columns: Sequence[str], pages: Iterable[Iterable[Sequence[Any]]]) -> Iterator[bytes]:
    """A CSV file as bytes: the header, then each page of rows as one chunk."""
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(columns)
    for page in pages:
        writer.writerows(page)
        yield buffer.getvalue().encode("utf-8")
        buffer.seek(0)
        buffer.truncate()
    if buffer.tell():
        yield buffer.getvalue().encode("utf-8")


class Spool:
    """The rows of a CSV file that come up while another file of the archive is read: written as they come, read back as that file's content.

    complete says that every row is in. A closed spool takes no more rows and stays incomplete,
    so whoever would read it reads the stores instead (spooled_chunks).
    """

    def __init__(self, columns: Sequence[str], memory: int = SPOOL_MEMORY):
        self._file: Optional[Any] = tempfile.SpooledTemporaryFile(max_size=memory)
        self.complete = False
        self.add([columns])

    def add(self, rows: Iterable[Sequence[Any]]) -> None:
        if self._file is None:
            return
        buffer = io.StringIO()
        csv.writer(buffer, lineterminator="\n").writerows(rows)
        self._file.write(buffer.getvalue().encode("utf-8"))

    def finish(self) -> None:
        self.complete = self._file is not None

    def chunks(self) -> Iterator[bytes]:
        """What was written, in chunks; the spool is closed after the last."""
        source = self._file
        try:
            if source is not None:
                source.seek(0)
                while True:
                    chunk = source.read(ARTIFACT_CHUNK)
                    if not chunk:
                        return
                    yield chunk
        finally:
            self.close()

    def close(self) -> None:
        if self._file is not None:
            self._file.close()
            self._file = None
            self.complete = False


def spooled_chunks(spool: Spool, read: Callable[[], Iterable[bytes]]) -> Iterator[bytes]:
    """The spooled file when it is complete as its member is reached, which it is when the members are read in their order; what read() gives otherwise."""
    yield from spool.chunks() if spool.complete else read()


@dataclass
class RunIndex:
    """The task and the repeat of each run record, noted while run_records.csv is read; complete once every page went by."""

    of_record: Dict[int, Tuple[int, int]] = field(default_factory=dict)
    complete: bool = False


def paged(read: Callable[[int, int], Sequence[Any]], page: int = PAGE) -> Iterator[Sequence[Any]]:
    """The pages of read(limit, offset) until a short one."""
    offset = 0
    while True:
        rows = read(page, offset)
        if rows:
            yield rows
        if len(rows) < page:
            return
        offset += len(rows)


# The export


class CampaignExport:
    """Reads a campaign from the stores as the members of its archive.

    jobs is the job store (events_of_jobs), artifacts the artifact store (open(sha256, compressed=True)
    and record(sha256)); without one the archive has no outputs.
    """

    def __init__(self, stores: AssuranceStores, jobs: Any, artifacts: Any = None, page: int = PAGE):
        self.stores = stores
        self.jobs = jobs
        self.artifacts = artifacts
        self.page = page

    def file_name(self, campaign: CampaignRecord) -> str:
        safe = "".join(character if character.isalnum() or character in "-_" else "_" for character in campaign.name).strip("_")[:60] or "campaign"
        return f"{safe}-{campaign.campaign_id[:8]}.zip"

    def size(self, campaign_id: str) -> Dict[str, int]:
        """How many outputs the campaign holds and how many bytes their files take, for the choice to export them."""
        references, artifacts, stored = self.stores.artifacts.campaign_reference_totals(campaign_id)
        return {"outputs": references, "artifacts": artifacts, "stored_bytes": stored}

    def members(self, campaign: CampaignRecord, with_outputs: bool = False) -> Iterator[Member]:
        campaign_id = campaign.campaign_id
        versions = self.stores.campaigns.config_versions(campaign_id)
        current = next((version for version in versions if version.version == campaign.config_version), versions[-1] if versions else None)
        config: Dict[str, Any] = {} if current is None else dict(current.config)
        records = self.stores.tasks.list_classes(campaign_id)
        fecs = classes_view(records, self.stores.results.coverage(campaign_id, classes=records), config)
        steps = [TaskStep(step) for step in config_steps(config)]
        tries, outcomes = Spool(TRY_COLUMNS), Spool(RULE_OUTCOME_COLUMNS)
        runs = RunIndex()

        try:
            yield Member("config.yaml", [yaml.safe_dump(config, sort_keys=False, allow_unicode=True).encode("utf-8")])
            for version in versions:
                if current is None or version.version != current.version:
                    yield Member(f"config_v{version.version}.yaml", [yaml.safe_dump(dict(version.config), sort_keys=False, allow_unicode=True).encode("utf-8")])
            yield Member("summary.md", [summary_text(campaign, config, fecs, with_outputs and self.artifacts is not None).encode("utf-8")])
            yield Member("fecs.csv", csv_chunks(FEC_COLUMNS, [[fec_row(fec) for fec in fecs]]))
            yield Member("tasks.csv", csv_chunks(TASK_COLUMNS, self._task_pages(campaign_id, steps, config, tries)))
            yield Member("tries.csv", spooled_chunks(tries, lambda: csv_chunks(TRY_COLUMNS, self._try_pages(campaign_id, steps))))
            yield Member("run_records.csv", csv_chunks(RUN_RECORD_COLUMNS, self._run_record_rows(campaign_id, runs)))
            yield Member("monitor_results.csv", csv_chunks(VERDICT_COLUMNS, self._verdict_rows(campaign_id, outcomes)))
            yield Member("rule_outcomes.csv", spooled_chunks(outcomes, lambda: csv_chunks(RULE_OUTCOME_COLUMNS, self._rule_outcome_pages(campaign_id))))
            yield Member("events.csv", csv_chunks(EVENT_COLUMNS, ([event_row(event) for event in page] for page in self._event_pages(campaign_id))))
            if with_outputs and self.artifacts is not None:
                listed: List[List[Any]] = []
                yield from self._output_members(campaign_id, listed, runs)
                yield Member("outputs.csv", csv_chunks(OUTPUT_COLUMNS, [listed]))
        finally:
            tries.close()
            outcomes.close()

    # Pages

    def _step_outputs(self, campaign_id: str, steps: Sequence[TaskStep]) -> Iterator[Tuple[Sequence[TaskOutputRecord], Dict[int, List[PipelineJobRecord]], Dict[str, List[JobExecution]]]]:
        """Per page of each step's tasks: the tasks, the tries of their jobs by task and the executions of those jobs."""
        for step in steps:
            for outputs in paged(lambda limit, offset, step=step: self.stores.tasks.list_task_outputs(campaign_id, step, limit=limit, offset=offset), self.page):
                tries = self.stores.pipeline.tries_of_tasks([output.task.task_id for output in outputs])
                executions = executions_by_job(self.jobs.events_of_jobs([attempt.job_id for attempt in tries if attempt.job_id is not None]))
                of_task: Dict[int, List[PipelineJobRecord]] = {}
                for attempt in tries:
                    of_task.setdefault(attempt.task_id, []).append(attempt)
                yield outputs, of_task, executions

    def _task_pages(self, campaign_id: str, steps: Sequence[TaskStep], config: Mapping[str, Any], tries: Optional[Spool] = None) -> Iterator[List[List[Any]]]:
        """The rows of tasks.csv; tries takes those of tries.csv, which the same pages give."""
        for outputs, of_task, executions in self._step_outputs(campaign_id, steps):
            rows = []
            for output in outputs:
                attempts = of_task.get(output.task.task_id, ())
                ran = [execution for attempt in attempts if attempt.job_id is not None for execution in executions.get(attempt.job_id, [])]
                rows.append(task_row(output, config_timeout_s(config, output.task.step.value), total_runtime_s(ran) if ran else None))
            if tries is not None:
                tries.add(row for output in outputs for row in try_rows(output, of_task.get(output.task.task_id, ()), executions))
            yield rows
        if tries is not None:
            tries.finish()

    def _try_pages(self, campaign_id: str, steps: Sequence[TaskStep]) -> Iterator[List[List[Any]]]:
        for outputs, of_task, executions in self._step_outputs(campaign_id, steps):
            yield [row for output in outputs for row in try_rows(output, of_task.get(output.task.task_id, ()), executions)]

    def _run_record_pages(self, campaign_id: str) -> Iterator[Sequence[RunRecord]]:
        return paged(lambda limit, offset: self.stores.results.list_run_records(campaign_id, limit=limit, offset=offset), self.page)

    def _run_record_rows(self, campaign_id: str, runs: RunIndex) -> Iterator[List[List[Any]]]:
        """The rows of run_records.csv; runs notes the task and repeat of each record, which the outputs need."""
        for page in self._run_record_pages(campaign_id):
            runs.of_record.update((record.run_record_id, (record.task_id, record.repeat_index)) for record in page)
            yield [run_record_row(record) for record in page]
        runs.complete = True

    def _verdict_pages(self, campaign_id: str) -> Iterator[Sequence[VerdictRecord]]:
        return paged(lambda limit, offset: self.stores.results.list_verdicts(campaign_id, limit=limit, offset=offset, step=None), self.page)

    def _verdict_rows(self, campaign_id: str, outcomes: Spool) -> Iterator[List[List[Any]]]:
        """The rows of monitor_results.csv; outcomes takes those of rule_outcomes.csv, which the same pages give."""
        for page in self._verdict_pages(campaign_id):
            outcomes.add(row for verdict in page for row in rule_outcome_rows(verdict))
            yield [verdict_row(verdict) for verdict in page]
        outcomes.finish()

    def _rule_outcome_pages(self, campaign_id: str) -> Iterator[List[List[Any]]]:
        return ([row for verdict in page for row in rule_outcome_rows(verdict)] for page in self._verdict_pages(campaign_id))

    def _event_pages(self, campaign_id: str) -> Iterator[Sequence[CampaignEventRecord]]:
        last = 0
        while True:
            events = self.stores.campaigns.list_events(campaign_id, after_event_id=last, limit=self.page)
            if events:
                yield events
                last = events[-1].event_id
            if len(events) < self.page:
                return

    # Outputs

    def _output_members(self, campaign_id: str, listed: List[List[Any]], known_runs: Optional[RunIndex] = None) -> Iterator[Member]:
        """Each output the campaign's tasks and runs hold, as its stored file; listed takes its outputs.csv row.

        known_runs is what run_records.csv noted of the run records; they are read here when it is not complete.
        """
        tasks = self.stores.tasks.task_names(campaign_id)
        if known_runs is not None and known_runs.complete:
            runs = known_runs.of_record
        else:
            runs = {record.run_record_id: (record.task_id, record.repeat_index) for page in self._run_record_pages(campaign_id) for record in page}
        names = set()
        for references in paged(lambda limit, offset: self.stores.artifacts.references_of_campaign(campaign_id, limit, offset), self.page):
            for reference in references:
                task_id, repeat_index = self._holder_task(reference, runs)
                if task_id is None or task_id not in tasks:
                    continue  # a reference of something else of the campaign (an upload it took over): not a task's output
                class_id, path, _step = tasks[task_id]
                record = self.artifacts.record(reference.artifact_hash)
                name = output_file_name(class_id, path, reference.role, None if record is None else record.media_type, repeat_index)
                stream = None if name in names else self._open(reference.artifact_hash)
                names.add(name)
                listed.append(
                    [
                        reference.holder_kind.value,
                        reference.holder_id,
                        task_id,
                        class_id,
                        path,
                        reference.role,
                        reference.artifact_hash,
                        "" if record is None else record.kind,
                        "" if record is None else record.media_type,
                        "" if record is None else record.size_bytes,
                        "" if stream is None else name,
                    ]
                )
                if stream is not None:
                    yield Member(name, _file_chunks(stream), stored=True)

    @staticmethod
    def _holder_task(reference: ArtifactReference, runs: Mapping[int, Tuple[int, int]]) -> Tuple[Optional[int], Optional[int]]:
        """The task that holds the output and, for a run's, its repeat."""
        if not reference.holder_id.isdigit():
            return None, None
        if reference.holder_kind == ArtifactHolderKind.TASK:
            return int(reference.holder_id), None
        if reference.holder_kind == ArtifactHolderKind.RUN:
            return runs.get(int(reference.holder_id), (None, None))
        return None, None

    def _open(self, sha256: str) -> Any:
        try:
            return self.artifacts.open(sha256, compressed=True)
        except ArtifactNotFound:
            return None


def _file_chunks(stream: Any) -> Iterator[bytes]:
    with stream:
        while True:
            chunk = stream.read(ARTIFACT_CHUNK)
            if not chunk:
                return
            yield chunk

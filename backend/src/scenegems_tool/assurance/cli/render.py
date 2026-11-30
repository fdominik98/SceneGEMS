"""Plain text tables and summaries for the campaign CLI."""

from typing import Any, Dict, List, Optional, Sequence


def table(headers: Sequence[str], rows: Sequence[Sequence[Any]]) -> str:
    """Left aligned columns separated by two spaces; numbers are right aligned."""
    cells = [[_text(value) for value in row] for row in rows]
    widths = [max([len(header)] + [len(row[column]) for row in cells]) for column, header in enumerate(headers)]
    numeric = [bool(rows) and all(isinstance(row[column], (int, float)) and not isinstance(row[column], bool) for row in rows) for column in range(len(headers))]

    def line(values: Sequence[str]) -> str:
        return "  ".join(value.rjust(width) if right else value.ljust(width) for value, width, right in zip(values, widths, numeric)).rstrip()

    return "\n".join([line(list(headers))] + [line(row) for row in cells])


def _text(value: Any) -> str:
    return "-" if value is None else str(value)


def verdicts_of(entry: Dict[str, Any]) -> Dict[str, int]:
    """A FEC's verdict counts per state, summed over its runs."""
    counts: Dict[str, int] = {}
    for states in entry["verdicts"].values():
        for state, count in states.items():
            counts[state] = counts.get(state, 0) + count
    return counts


def campaign_row(campaign: Dict[str, Any]) -> List[Any]:
    """A line of the campaign list; a control node before Phase 6 sends no kind, origin or steps."""
    steps = ",".join(campaign["steps"]) if campaign.get("steps") else None
    return [campaign["campaign_id"], campaign["name"], campaign.get("kind"), campaign.get("origin"), steps, campaign["desired_state"], campaign["actual_state"], campaign["created_at"]]


def campaign_summary(campaign: Dict[str, Any]) -> str:
    lines = [
        f"campaign {campaign['name']} ({campaign['campaign_id']})",
        f"desired {campaign['desired_state']}, actual {campaign['actual_state']}" + (f" ({campaign['state_reason']})" if campaign.get("state_reason") else ""),
        f"config version {campaign['config_version']}, created {campaign['created_at']}"
        + (f", started {campaign['started_at']}" if campaign.get("started_at") else "")
        + (f", finished {campaign['finished_at']}" if campaign.get("finished_at") else ""),
    ]
    totals = campaign.get("totals")
    if totals:
        verdicts = ", ".join(f"{state} {count}" for state, count in sorted(totals["verdicts"].items())) or "none yet"
        partial = totals.get("fecs_partial", 0)  # absent from an older control node
        lines.append(f"FECs {totals['fecs']}: open {totals['fecs_open']}, complete {totals['fecs_complete']}, partial {partial}, abandoned {totals['fecs_abandoned']}")
        lines.append(f"tasks: {totals['complete']} complete, {totals['dropped']} lost, {totals['in_flight']} in flight; {totals['replicas']} first-step replicas")
        lines.append(f"monitor result summaries: {verdicts}")
    return "\n".join(lines)


OUTPUT_HEADERS = ["FEC", "task", "path", "seed", "state", "valid", "complete", "repeats", "monitor result summary", "artifact", "from"]
TASK_HEADERS = ["FEC", "task", "step", "path", "seed", "stage", "state", "reason"]


def _short(sha256: Optional[str]) -> Optional[str]:
    return None if sha256 is None else sha256[:12]


def _source(source: Optional[Dict[str, Any]]) -> Optional[str]:
    """Where a task's input came from: campaign and task (case before format 4), the file, or a deleted entry."""
    if source is None:
        return None
    if "campaign_id" in source:
        maker = source.get("task_id", source.get("case_id"))
        return f"{source['campaign_id']}#{maker}"
    return source.get("file", "deleted")


def _verdict_text(verdict: Optional[Dict[str, Any]]) -> Optional[str]:
    return None if verdict is None else verdict["state"] + (f" ({';'.join(verdict['failed_rules'])})" if verdict["failed_rules"] else "")


def task_row(task: Dict[str, Any]) -> List[Any]:
    return [task["fec_id"], task["task_id"], task["step"], task["path"], task["seed"], task["stage"], task["state"], task["reason"]]


def output_row(output: Dict[str, Any]) -> List[Any]:
    """A task of a step with its output and monitor result."""
    artifact = output.get("artifact")
    return [
        output["fec_id"],
        output["task_id"],
        output["path"],
        output["seed"],
        output["state"],
        output["valid"],
        output["complete"],
        output.get("repeats"),
        _verdict_text(output.get("verdict")),
        _short(None if artifact is None else artifact["sha256"]),
        _source(output.get("input_source")),
    ]


def task_summary(task: Dict[str, Any]) -> str:
    """One task as text: where it sits, its state, its tries, its monitor result and its children."""
    chain = " / ".join(f"{parent['step']} {parent['path']}" for parent in task.get("parents") or [])
    lines = [
        f"task {task['task_id']}: {task['step']} {task['path']} of FEC {task['fec_id']}, seed {task['seed']}",
        f"state {task['state']} at {task['stage']}" + (f" ({task['reason']})" if task.get("reason") else ""),
    ]
    if chain:
        lines.append(f"parents: {chain}")
    jobs = task.get("jobs") or []
    if jobs:
        rows = [[job["stage"], job["run_index"], job["repeat_index"], job["try_index"], job["outcome"], (job.get("job") or {}).get("state"), job["outcome_reason"]] for job in jobs]
        lines += ["", table(["stage", "run", "repeat", "try", "outcome", "job state", "reason"], rows)]
    verdict = task.get("verdict")
    if verdict is not None:
        lines += ["", f"monitor result: {_verdict_text(verdict)}"]
    children = task.get("children") or []
    if children:
        lines += ["", table(TASK_HEADERS, [task_row(child) for child in children])]
    return "\n".join(lines)


def findings_summary(findings: Dict[str, Any]) -> str:
    """The findings of one step as text: tasks, outputs, verdicts, failed rules, FECs and durations."""
    tasks = ", ".join(f"{state} {count}" for state, count in sorted(findings["tasks"].items())) or "none"
    outputs = findings["outputs"]
    lines = [
        f"{findings['step']}: {'monitored' if findings['monitored'] else 'not monitored (statistics only)'}",
        f"tasks: {tasks}",
        f"outputs: {outputs['count']}, valid {outputs['valid']}, complete {outputs['complete']}",
    ]
    if findings["monitored"]:
        verdicts = findings["verdicts"]
        lines.append(f"monitor result summaries: passed {verdicts['passed']}, failed {verdicts['failed']}, unmonitored {verdicts['unmonitored']}")
    durations = findings["durations_s"]
    if durations["median"] is not None:
        lines.append(f"job duration s: median {durations['median']:.1f}, p90 {durations['p90']:.1f}")
    if findings.get("encounter_types"):  # absent from an older control node
        lines.append("encounters (vessel pairs by first type): " + ", ".join(f"{name} {count}" for name, count in findings["encounter_types"].items()))
    if findings["failed_rules"]:
        lines.append("")
        lines.append(
            table(
                ["failed rule", "count", "first failure s (min)", "first failure s (median)"],
                [[r["rule"], r["count"], r["first_failure_time_s"]["min"], r["first_failure_time_s"]["median"]] for r in findings["failed_rules"]],
            )
        )
    if findings["fecs"]:
        lines.append("")
        lines.append(table(["FEC", "tasks", "passed", "failed"], [[c["fec_id"], c["tasks"], c["passed"], c["failed"]] for c in findings["fecs"]]))
    return "\n".join(lines)


def coverage_table(classes: List[Dict[str, Any]]) -> str:
    states = sorted({state for entry in classes for state in verdicts_of(entry)})
    headers = ["FEC", "state", "replicas", "complete", "lost", "in flight"] + states
    rows = []
    for entry in classes:
        counts = verdicts_of(entry)
        rows.append([entry["fec_id"], entry["state"], entry["replicas"], entry["complete"], entry["dropped"], entry["in_flight"]] + [counts.get(state, 0) for state in states])
    return table(headers, rows)

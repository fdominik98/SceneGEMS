import type { TaskJob, TaskState, TaskView } from "../../../domain/cluster/schemas";
import type { Tone } from "../campaignModel";

/** What the task view shows of a task, as pure functions: its tries as lines and its children by state. */

/** One try of a job as a line: when it started, how long it ran, how it ended and where. */
export interface TryLine {
  key: string;
  jobId: string | null;
  stage: TaskJob["stage"];
  /** Counted from 1. */
  tryNumber: number;
  startedAt: string | null;
  runtimeS: number | null;
  /** How the engine judged the try, else the state of its job. */
  outcome: string;
  tone: Tone;
  workerNode: string | null;
  seed: number | null;
  timeoutS: number | null;
  /** Why it ended as it did: the engine's reason, else the job's error. */
  reason: string | null;
  /** How often a worker node took the job up; more than once after a lost lease or a failed attempt. */
  executions: number;
}

const OUTCOME_TONES: Record<string, Tone> = { succeeded: "ok", accepted: "ok", complete: "ok", failed: "bad", timed_out: "bad", lost: "bad", cancelled: "idle", retried: "warn", rejected: "warn", dropped: "warn" };

/** The tries of a task's jobs in the order they ran: by stage as the task went through them, each stage's tries from the first. */
export function tryLines(jobs: readonly TaskJob[]): TryLine[] {
  return [...jobs]
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.try_index - b.try_index)
    .map((entry) => {
      const executions = entry.executions ?? [];
      const first = executions[0];
      const last = executions[executions.length - 1];
      const ended = executions.filter((execution) => execution.runtime_s !== null);
      const outcome = entry.outcome ?? entry.job?.state ?? (entry.intent ? "intended" : "not submitted");
      return {
        key: entry.idempotency_key,
        jobId: entry.job_id,
        stage: entry.stage,
        tryNumber: entry.try_index + 1,
        startedAt: first?.started_at ?? entry.job?.started_at ?? null,
        runtimeS: ended.length > 0 ? ended.reduce((sum, execution) => sum + (execution.runtime_s ?? 0), 0) : null,
        outcome,
        tone: OUTCOME_TONES[outcome] ?? "info",
        workerNode: last?.worker_node_id ?? entry.job?.lease_owner ?? null,
        seed: entry.seed ?? null,
        timeoutS: entry.timeout_s ?? null,
        reason: entry.outcome_reason ?? entry.job?.error ?? last?.error ?? null,
        executions: executions.length,
      };
    });
}

/** The children of a task by state, the states in the order a reader looks for them: what is off first. */
export function childrenByState(children: readonly TaskView[]): { state: TaskState; tasks: TaskView[] }[] {
  const order: TaskState[] = ["failed", "dropped", "active", "cancelled", "complete"];
  return order
    .map((state) => ({ state, tasks: children.filter((child) => child.state === state).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true })) }))
    .filter((group) => group.tasks.length > 0);
}

import { useState } from "react";
import { saveBlob } from "../../../components/saveBlob";
import { pathLabel } from "../../../domain/cluster/historyApi";
import { describeOperatorError, type OperatorClient } from "../../../domain/cluster/operatorApi";
import type { TaskDetail, TaskRunRecord, TaskView as TaskViewData } from "../../../domain/cluster/schemas";
import { formatDateTime, plural } from "../../campaigns/campaignFormat";
import { useOperatorClient } from "../../campaigns/useCampaignData";
import { openInWorkbench } from "../../workbench/pages/workbenchTarget";
import { EmptyState, ToneBadge } from "../campaignParts";
import { inputSourceLabel, outputTarget, STAGE_LABELS, STEP_LABELS, STEP_OUTPUT_NOUNS, TASK_STATE_LABELS, TASK_STATE_TONES, taskTitle } from "../historyModel";
import { useTask } from "../useHistoryData";
import { TaskTries } from "./TaskTries";
import { artifactFileName, describeStack, shortHash, sortedArtifacts } from "./taskFormat";
import { childrenByState } from "./taskModel";
import { VerdictCard } from "./VerdictCard";

/** The role a task's own output is downloaded under, per step. */
const OUTPUT_ROLES: Record<TaskDetail["step"], string> = {
  design_space_exploration: "exploration",
  scene_generation: "scene",
  trajectory_generation: "trajectory_data",
  simulation: "run",
};

/**
 * Downloads an artifact through the operator client and saves it as a file. The operator API is
 * another origin, where a link's `download` is ignored and the link would navigate the console away.
 */
export function ArtifactDownload({ client, role, sha256 }: { client: Pick<OperatorClient, "getArtifactBlob">; role: string; sha256: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const download = async () => {
    setBusy(true);
    setError(null);
    try {
      const blob = await client.getArtifactBlob(sha256);
      saveBlob(blob, artifactFileName(role, sha256, blob.type));
    } catch (caught) {
      setError(`Cannot download it: ${describeOperatorError(caught)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="history-artifact-download">
      {error && (
        <span className="meta warning" role="alert">
          {error}
        </span>
      )}
      <button type="button" onClick={() => void download()} disabled={busy} aria-label={`${busy ? "Downloading" : "Download"} ${role.replace(/_/g, " ")}`}>
        {busy ? "Downloading" : "Download"}
      </button>
    </span>
  );
}

function ArtifactList({ client, artifacts }: { client: OperatorClient | null; artifacts: readonly (readonly [string, string])[] }) {
  return (
    <ul className="history-artifacts">
      {artifacts.map(([role, sha256]) => (
        <li key={role}>
          <span>{role.replace(/_/g, " ")}</span>
          <code title={sha256}>{shortHash(sha256, 10)}</code>
          {client && <ArtifactDownload client={client} role={role} sha256={sha256} />}
        </li>
      ))}
    </ul>
  );
}

function RunRecordOutputs({ client, record, repeats }: { client: OperatorClient | null; record: TaskRunRecord; repeats: number }) {
  const artifacts = sortedArtifacts(record.artifacts);
  const durations = Object.entries(record.durations_s);
  return (
    <div className="history-run-record">
      <p className="history-entry-line">
        {repeats > 1 && <strong>Repeat {record.repeat_index + 1}. </strong>}
        {describeStack(record.stack)}, seed <span className="mono">{record.seed}</span>
        {record.steps !== null ? `, ${plural(record.steps, "step")}${record.dt !== null ? ` at ${record.dt} s` : ""}` : ""}
        {record.worker_node_id ? `, on ${record.worker_node_id}` : ""}
        {durations.length > 0 ? `, ${durations.map(([name, value]) => `${name} ${Number(value.toFixed(2))} s`).join(", ")}` : ""}
        {record.repeatability_tier ? `, ${record.repeatability_tier}` : ""}
      </p>
      {artifacts.length > 0 ? <ArtifactList client={client} artifacts={artifacts} /> : <p className="meta">The run kept no artifacts (retention may have removed them).</p>}
    </div>
  );
}

function TaskLink({ task, onOpenTask }: { task: TaskViewData; onOpenTask: (taskId: number) => void }) {
  return (
    <button type="button" className="camp-link" onClick={() => onOpenTask(task.task_id)} title={`Task ${task.task_id}`}>
      {STEP_LABELS[task.step].toLowerCase()} {pathLabel(task.path, task.step)}
    </button>
  );
}

export interface TaskViewProps {
  campaignId: string;
  taskId: number;
  onBack: () => void;
  onOpenTask: (taskId: number) => void;
  onOpenEntry: (campaignId: string) => void;
}

/**
 * One task of an entry: where it stands in its FEC's tree (its parents, root first), what it is
 * and how it ended, one line per try of its jobs, its monitor result with every rule's outcome,
 * its outputs with downloads and the way onto its workbench page, and its children by state.
 */
export function TaskView({ campaignId, taskId, onBack, onOpenTask, onOpenEntry }: TaskViewProps) {
  const client = useOperatorClient();
  const query = useTask(campaignId, taskId);
  const detail = query.data;
  const back = (
    <button type="button" className="camp-back" onClick={onBack}>
      Back to the entry
    </button>
  );
  if (query.isLoading) {
    return (
      <div className="camp-detail">
        {back}
        <p className="meta" role="status">Loading the task...</p>
      </div>
    );
  }
  if (!detail) {
    return (
      <div className="camp-detail">
        {back}
        <EmptyState title="The task did not load" tone="error">
          <p className="meta">{query.error ? describeOperatorError(query.error) : `No task ${taskId} in this entry.`}</p>
          <div>
            <button type="button" onClick={() => void query.refetch()}>
              Try again
            </button>
          </div>
        </EmptyState>
      </div>
    );
  }

  const name = taskTitle(detail);
  const source = inputSourceLabel(detail.input_source);
  const records = [...detail.run_records].sort((a, b) => a.repeat_index - b.repeat_index);
  const firstRecord = records[0];
  const hasOutput = detail.output_artifact !== null || records.length > 0;
  const groups = childrenByState(detail.children);
  const target = outputTarget(campaignId, { task_id: detail.task_id, path: detail.path, step: detail.step, run_record_id: firstRecord?.run_record_id ?? null }, detail.state === "active" && !hasOutput);
  const nouns = STEP_OUTPUT_NOUNS[detail.step];

  return (
    <div className="camp-detail history-task">
      <div className="camp-detail-head panel">
        <div className="camp-detail-title">
          {back}
          <h3 title={detail.fec_id}>
            {name.fec}: {STEP_LABELS[detail.step].toLowerCase()} {name.title}
          </h3>
          <ToneBadge tone={TASK_STATE_TONES[detail.state]}>{TASK_STATE_LABELS[detail.state]}</ToneBadge>
          {detail.state === "active" && <span className="meta">in {STAGE_LABELS[detail.stage]}</span>}
        </div>
        {detail.parents.length > 0 && (
          <p className="history-entry-line history-task-chain" aria-label="Parents of the task">
            <span className="meta">Made from</span>
            {detail.parents.map((parent) => (
              <span key={parent.task_id} className="history-task-parent">
                <TaskLink task={parent} onOpenTask={onOpenTask} />
                <ToneBadge tone={TASK_STATE_TONES[parent.state]}>{TASK_STATE_LABELS[parent.state]}</ToneBadge>
              </span>
            ))}
          </p>
        )}
        {detail.reason && (
          <p className={`camp-state-reason${detail.state === "failed" || detail.state === "dropped" ? " camp-state-reason--stalled" : ""}`} role="status">
            <strong>Reason.</strong> {detail.reason}
          </p>
        )}
        <dl className="camp-facts">
          <div>
            <dt>FEC</dt>
            <dd className="mono">{detail.fec_id}</dd>
          </div>
          <div title="The seed the task was planned with; a new try runs with a seed derived from it">
            <dt>Seed</dt>
            <dd className="mono">{detail.seed}</dd>
          </div>
          <div>
            <dt>Task id</dt>
            <dd className="mono">{detail.task_id}</dd>
          </div>
          <div>
            <dt>Config</dt>
            <dd>version {detail.config_version}</dd>
          </div>
          <div>
            <dt>Created</dt>
            <dd>{formatDateTime(detail.created_at)}</dd>
          </div>
          <div>
            <dt>Finished</dt>
            <dd>{detail.finished_at ? formatDateTime(detail.finished_at) : "not finished"}</dd>
          </div>
          {source !== null && (
            <div>
              <dt>Input from</dt>
              <dd>
                {source.kind === "entry" ? (
                  <button type="button" className="camp-link" onClick={() => onOpenEntry(source.campaignId)}>
                    {source.text}
                  </button>
                ) : (
                  source.text
                )}
              </dd>
            </div>
          )}
        </dl>
      </div>
      {query.error ? <p className="meta warning">The task may be stale: {describeOperatorError(query.error)}</p> : null}

      <section className="panel" aria-label="Tries of the task">
        <div className="camp-section-head">
          <h3>Tries</h3>
          <span className="meta">{plural(detail.jobs.length, "job")}, every stage and try</span>
        </div>
        <TaskTries jobs={detail.jobs} />
      </section>

      {detail.verdict && (
        <section className="panel" aria-label="Monitor result of the task">
          <div className="camp-section-head">
            <h3>Monitor result</h3>
          </div>
          <VerdictCard verdict={detail.verdict} />
        </section>
      )}

      <section className="panel" aria-label="Outputs of the task">
        <div className="camp-section-head">
          <h3>Outputs</h3>
          <button
            type="button"
            disabled={!hasOutput && detail.state !== "active"}
            onClick={() => openInWorkbench(target)}
            title={hasOutput ? `Load this ${nouns.one} on the ${STEP_LABELS[detail.step].toLowerCase()} page` : detail.state === "active" ? "Follow the running job on its workbench page" : "This task has no output"}
          >
            {hasOutput || detail.state !== "active" ? "Open in workbench" : "Watch live"}
          </button>
        </div>
        {!hasOutput ? (
          <p className="meta">{detail.step === "design_space_exploration" ? "The FECs an exploration task found are among the entry's FECs." : `The task has no ${nouns.one}${detail.state === "active" ? " yet" : ""}.`}</p>
        ) : (
          <>
            {detail.output_artifact !== null && (
              <ArtifactList client={client} artifacts={[[OUTPUT_ROLES[detail.step], detail.output_artifact]]} />
            )}
            {detail.output_complete === false && <p className="meta warning">The output is incomplete.</p>}
            {records.map((record) => (
              <RunRecordOutputs key={record.run_record_id} client={client} record={record} repeats={records.length} />
            ))}
          </>
        )}
      </section>

      {groups.length > 0 && (
        <section className="panel" aria-label="Children of the task">
          <div className="camp-section-head">
            <h3>Children</h3>
            <span className="meta">{plural(detail.children.length, "task")} of the next step</span>
          </div>
          {groups.map((group) => (
            <div key={group.state} className="history-task-children">
              <ToneBadge tone={TASK_STATE_TONES[group.state]}>
                {group.tasks.length} {TASK_STATE_LABELS[group.state]}
              </ToneBadge>
              {group.tasks.map((child) => (
                <TaskLink key={child.task_id} task={child} onOpenTask={onOpenTask} />
              ))}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

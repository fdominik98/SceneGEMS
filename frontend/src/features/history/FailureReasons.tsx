import { describeOperatorError } from "../../domain/cluster/operatorApi";
import { plural } from "../campaigns/campaignFormat";
import { ToneBadge } from "./campaignParts";
import { failureGroups, STAGE_LABELS, type FailureGroup } from "./historyModel";
import { FAILURE_TASKS_READ, useTaskFailures } from "./useHistoryData";

/** How many reasons are listed before the rest is summed up in one line. */
const REASONS_SHOWN = 5;

function ReasonRow({ group, onOpenTask }: { group: FailureGroup; onOpenTask: (taskId: number) => void }) {
  const failed = group.state === "failed";
  return (
    <li className="history-failure">
      <ToneBadge tone={failed ? "bad" : "warn"} title={failed ? "A job of the task failed on every try: a fault of the system, not of the output" : "The step gave no output a later step can use"}>
        {group.count} {group.state}
      </ToneBadge>
      <span className="history-failure-stage">in {STAGE_LABELS[group.stage]}</span>
      <span className="history-failure-reason" title={group.reason}>
        {group.reason}
      </span>
      <button type="button" className="camp-link" onClick={() => onOpenTask(group.taskId)} title="Open one of these tasks, with its tries and their logs">
        Open a task
      </button>
    </li>
  );
}

export interface FailureReasonsProps {
  campaignId: string;
  /** Tasks the entry reports as dropped or failed; the panel is not shown without any. */
  count: number;
  running: boolean;
  onOpenTask: (taskId: number) => void;
}

/**
 * Why tasks did not complete: the dropped and failed tasks of an entry by the stage they stopped at
 * and the reason they share, the most frequent first. One line then says what twenty rows of the
 * task table say one by one.
 */
export function FailureReasons({ campaignId, count, running, onOpenTask }: FailureReasonsProps) {
  const query = useTaskFailures(campaignId, count > 0, running);
  if (count <= 0) {
    return null;
  }
  const groups = failureGroups(query.data?.tasks ?? []);
  const read = query.data?.tasks.length ?? 0;
  const total = query.data?.total ?? 0;
  const hidden = groups.slice(REASONS_SHOWN);
  return (
    <section className="panel history-failures" aria-label="Why tasks did not complete">
      <div className="camp-section-head">
        <h3>Why tasks did not complete</h3>
        <span className="meta">
          {query.data ? `${plural(total, "task")}, the most frequent reason first` : null}
          {query.data && total > read ? ` (read from the first ${read}; at most ${FAILURE_TASKS_READ} dropped and ${FAILURE_TASKS_READ} failed)` : null}
        </span>
      </div>
      {query.isLoading ? (
        <p className="meta" role="status">Reading the reasons...</p>
      ) : query.error && !query.data ? (
        <p className="meta warning">The reasons did not load: {describeOperatorError(query.error)}</p>
      ) : groups.length === 0 ? (
        <p className="meta">The control node lists no dropped or failed task any more.</p>
      ) : (
        <ul className="history-failure-list">
          {groups.slice(0, REASONS_SHOWN).map((group) => (
            <ReasonRow key={`${group.state}/${group.stage}/${group.reason}`} group={group} onOpenTask={onOpenTask} />
          ))}
          {hidden.length > 0 && (
            <li className="meta">
              and {plural(hidden.reduce((sum, group) => sum + group.count, 0), "task")} for {plural(hidden.length, "other reason")}
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

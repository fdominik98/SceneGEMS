import type { TaskRow } from "../../domain/cluster/historyApi";
import { describeOperatorError, OperatorApiError } from "../../domain/cluster/operatorApi";
import type { ClassView } from "../../domain/cluster/schemas";
import { plural } from "../campaigns/campaignFormat";
import { useOperatorClient } from "../campaigns/useCampaignData";
import { artifactText } from "../workbench/pages/inputSpecification";
import { sendToScenePage } from "../workbench/pages/sceneSpecificationHandoff";
import { openInWorkbench } from "../workbench/pages/workbenchTarget";
import { EmptyState, ToneBadge } from "./campaignParts";
import { generatedFecs, generatedFecTarget, fecsFoundByTask, finderLabel, OUTPUT_PAGE_SIZE, outputTarget, runtimeText, TASK_STATE_LABELS, TASK_STATE_TONES } from "./historyModel";
import { DEFAULT_STEP_TASK_QUERY, useStepTasks } from "./useHistoryData";

const STEP = "edge_case_generation";

function EdgeCaseGenerationTasks({ campaignId, rows, found, onOpenTask }: { campaignId: string; rows: readonly TaskRow[]; found: Map<number, number>; onOpenTask: (taskId: number) => void }) {
  const showTries = rows.some((row) => row.tries !== undefined);
  return (
    <div className="camp-table-wrap">
      <table className="camp-table camp-table--dense" aria-label="Edge case generation tasks">
        <thead>
          <tr>
            <th>Scope</th>
            <th>Replica</th>
            <th>Seed</th>
            <th>State</th>
            {showTries && <th>Tries</th>}
            {showTries && <th>Runtime</th>}
            <th>FECs found</th>
            <th>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.task_id}>
              <td className="camp-num">{(row.scope_index ?? 0) + 1}</td>
              <td className="camp-num">
                <button type="button" className="camp-link" onClick={() => onOpenTask(row.task_id)} title={`Task ${row.task_id}: its tries and their logs`} aria-label={`Open edge case generation task scope ${(row.scope_index ?? 0) + 1}, replica ${row.replica_index + 1}`}>
                  {row.replica_index + 1}
                </button>
              </td>
              <td className="mono camp-num">{row.seed}</td>
              <td>
                <ToneBadge tone={TASK_STATE_TONES[row.state]}>{TASK_STATE_LABELS[row.state]}</ToneBadge>
                {/* An edge case generation task's reason says why it stopped: its limit of FECs, its time limit or the end of its scope */}
                {row.reason && <span className="camp-reason">{row.reason}</span>}
              </td>
              {showTries && <td className="camp-num">{row.tries ?? ""}</td>}
              {showTries && <td className="camp-num">{runtimeText(row.runtime_s)}</td>}
              <td className="camp-num">{row.state === "active" ? "" : (found.get(row.task_id) ?? 0)}</td>
              <td className="history-cell-actions">
                <button type="button" onClick={() => openInWorkbench(outputTarget(campaignId, row, row.state === "active"))} title="Show this edge case generation on the Edge Case Generation page">
                  {row.state === "active" ? "Watch live" : "Open in workbench"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface GeneratedFecOutputsProps {
  campaignId: string;
  /** The entry's FECs: the generated ones name the edge case generation tasks that found them. */
  fecs: readonly ClassView[];
  running: boolean;
  onOpenTask: (taskId: number) => void;
}

/**
 * The edge case generation of an entry: its edge case generation tasks (one per scope and replica, with
 * seed, tries, the FECs each found and why it stopped) and the FECs they found in one list, each
 * with the task that found it (every one, for an entry from before 2026-12, whose FECs were
 * merged) and the way onto the edge case generation page (the FEC selected) and the scene page (its text in
 * the specification editor). The step has no monitor.
 */
export function GeneratedFecOutputs({ campaignId, fecs, running, onOpenTask }: GeneratedFecOutputsProps) {
  const client = useOperatorClient();
  const query = useStepTasks(campaignId, STEP, 0, OUTPUT_PAGE_SIZE, DEFAULT_STEP_TASK_QUERY, running);
  const rows = query.data?.items ?? [];
  const generated = generatedFecs(fecs);
  const found = fecsFoundByTask(fecs);

  if (query.isLoading) {
    return (
      <p className="meta" role="status">
        Loading the edge case generation...
      </p>
    );
  }
  if (query.error && !query.data) {
    const missing = query.error instanceof OperatorApiError && query.error.status === 404;
    return (
      <EmptyState title={missing ? "This control node lists no tasks" : "The edge case generation did not load"} tone="error">
        <p className="meta">{missing ? "Update the control node to browse the tasks of an edge case generation." : describeOperatorError(query.error)}</p>
        <div>
          <button type="button" onClick={() => void query.refetch()} disabled={query.isFetching}>
            Try again
          </button>
        </div>
      </EmptyState>
    );
  }

  const total = query.data?.total ?? rows.length;
  const toScenePage = (fec: ClassView) => {
    if (client === null) {
      return;
    }
    sendToScenePage({ label: fec.fec_id, text: () => artifactText(client, fec.content_hash) });
  };
  return (
    <div className="history-outputs">
      {query.error ? <p className="meta warning">The edge case generation may be stale: {describeOperatorError(query.error)}</p> : null}
      {rows.length === 0 ? (
        <p className="meta">{running ? "The edge case generation tasks appear here once they are planned." : "The entry has no edge case generation task."}</p>
      ) : (
        <>
          <EdgeCaseGenerationTasks campaignId={campaignId} rows={rows} found={found} onOpenTask={onOpenTask} />
          {total > rows.length && <p className="meta">The first {rows.length} of {plural(total, "edge case generation task")}.</p>}
        </>
      )}
      <h4 className="history-step-title">FECs found: {generated.length}</h4>
      {generated.length === 0 ? (
        <EmptyState title="No FECs yet">
          <p className="meta">{running ? "They appear here as edge case generation tasks end." : "The edge case generation found no FEC."}</p>
        </EmptyState>
      ) : (
        <div className="camp-table-wrap camp-coverage-scroll">
          <table className="camp-table camp-table--dense" aria-label="FECs found">
            <thead>
              <tr>
                <th>FEC</th>
                <th>Vessels</th>
                <th>Obstacles</th>
                <th title="The edge case generation task that found the FEC; one found by several tasks is a FEC of each">Found by</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {generated.map((fec) => {
                const finders = fec.found_by ?? [];
                return (
                  <tr key={fec.fec_id}>
                    <td>
                      <span className="camp-class-name mono">{fec.fec_id}</span>
                    </td>
                    <td className="camp-num">{fec.vessel_count}</td>
                    <td className="camp-num">{fec.obstacle_count}</td>
                    <td>
                      {finders.length === 0 ? (
                        <span className="meta">not reported</span>
                      ) : (
                        <span className="history-flags">
                          {finders.map((finder) => (
                            <button key={finder.task_id} type="button" className="camp-link" onClick={() => onOpenTask(finder.task_id)} title={`Task ${finder.task_id}`}>
                              {finderLabel(finder)}
                            </button>
                          ))}
                        </span>
                      )}
                    </td>
                    <td className="history-cell-actions">
                      <button
                        type="button"
                        disabled={finders.length === 0}
                        onClick={() => finders[0] && openInWorkbench(generatedFecTarget(campaignId, finders[0]))}
                        title="Show the edge case generation on the Edge Case Generation page with this FEC selected"
                      >
                        Open in workbench
                      </button>
                      <button type="button" disabled={client === null} onClick={() => toScenePage(fec)} title="Put this FEC into the Scene Generation page's editor">
                        To scene generation
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

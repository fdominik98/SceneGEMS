import { useMemo, useState } from "react";
import type { CampaignStep, ClassView } from "../../domain/cluster/schemas";
import { plural, splitClassId } from "../campaigns/campaignFormat";
import {
  classProgress,
  closedWithoutCases,
  countByState,
  COVERAGE_PAGE,
  fecStepCounts,
  filterAndSortClasses,
  hasClassBudgets,
  NOT_STARTED_HINT,
  plannedOf,
  runIndexes,
  runVerdicts,
  type ClassFilter,
  type CoverageSortKey,
  type StepCounts,
  type Tone,
} from "./campaignModel";
import { ProgressBar, ToneBadge } from "./campaignParts";
import { STEP_LABELS } from "./historyModel";

const CLASS_STATE_TONE: Record<ClassView["state"], Tone> = { open: "info", complete: "ok", partial: "warn", abandoned: "bad" };
const CLASS_STATE_LABEL: Record<ClassView["state"], string> = { open: "Open", complete: "Complete", partial: "Partial", abandoned: "Abandoned" };

const COLUMNS: { key: CoverageSortKey; label: string; title: string }[] = [
  { key: "class", label: "FEC", title: "Catalog order" },
  { key: "state", label: "State", title: "Open, complete, partial (every task ended, fewer than planned complete) or abandoned" },
  { key: "progress", label: "Complete of planned", title: "The complete tasks of every step, against the tasks the FEC's steps plan" },
  { key: "dropped", label: "Lost", title: "Tasks that were dropped or failed after their last try" },
  { key: "budget", label: "Budget left", title: "Failure budget left before the FEC is abandoned" },
];

function Verdicts({ entry, run }: { entry: ClassView; run: number }) {
  const counts = runVerdicts(entry, run);
  if (counts.passed + counts.failed + counts.unmonitored === 0) {
    return <span className="camp-verdict camp-verdict--none">none</span>;
  }
  return (
    <span className="camp-verdicts">
      {counts.passed > 0 && <span className="camp-verdict camp-verdict--passed" title="passed">{counts.passed} passed</span>}
      {counts.failed > 0 && <span className="camp-verdict camp-verdict--failed" title="failed">{counts.failed} failed</span>}
      {counts.unmonitored > 0 && <span className="camp-verdict camp-verdict--unmonitored" title="unmonitored">{counts.unmonitored} unmonitored</span>}
    </span>
  );
}

/** A FEC's tasks of one step against the plan: complete of planned, and what is queued or running, waits, was lost or is never reached. */
function StepCell({ coverage }: { coverage: StepCounts | undefined }) {
  if (!coverage || coverage.planned === 0) {
    return <td className="camp-num meta">none</td>;
  }
  return (
    <td className="camp-num" title={`${coverage.planned} planned, ${coverage.complete} complete, ${coverage.lost} lost, ${coverage.in_flight} queued or running, ${coverage.cancelled} cancelled, ${coverage.waiting} waiting, ${coverage.not_reached} not reached`}>
      {coverage.complete} <span className="camp-num-of">of {coverage.planned}</span>
      {coverage.in_flight > 0 && <span className="camp-step-note">{coverage.in_flight} queued or running</span>}
      {coverage.waiting > 0 && <span className="camp-step-note">{coverage.waiting} waiting</span>}
      {coverage.lost > 0 && <span className="camp-step-note camp-num--warn">{coverage.lost} lost</span>}
      {coverage.not_reached > 0 && <span className="camp-step-note">{coverage.not_reached} not reached</span>}
    </td>
  );
}

/**
 * The coverage of each FEC: its state, the complete tasks against the planned ones, per step what is planned,
 * complete, in flight, waiting, lost and not reached, and the monitor results per run. Nothing waits once the entry
 * has ended. A control node that reports no steps per FEC gets the lost tasks and those in flight as columns of their own.
 */
export function CoverageTable({
  classes,
  runNames,
  steps = [],
  ended = false,
}: {
  classes: readonly ClassView[];
  runNames: readonly string[];
  steps?: readonly CampaignStep[];
  ended?: boolean;
}) {
  const [state, setState] = useState<ClassFilter>("all");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<CoverageSortKey>("class");
  const [descending, setDescending] = useState(false);
  const [limit, setLimit] = useState(COVERAGE_PAGE);

  const runs = useMemo(() => runIndexes(classes, runNames.length), [classes, runNames.length]);
  const counts = useMemo(() => countByState(classes), [classes]);
  const rows = useMemo(() => filterAndSortClasses(classes, { state, search }, sort, descending), [classes, state, search, sort, descending]);

  const sortBy = (key: CoverageSortKey) => {
    if (key === sort) {
      setDescending((value) => !value);
    } else {
      setSort(key);
      setDescending(key !== "class" && key !== "state");
    }
  };

  const visible = rows.slice(0, limit);
  // A control node with failure budgets per step sends no budget of cases per FEC: no column for it then
  const budgets = hasClassBudgets(classes);
  // A control node before campaign tasks reports no steps per FEC: no columns for them then
  const stepColumns = classes.some((entry) => entry.steps !== undefined) ? steps : [];
  // The step columns say what was lost and is in flight, step by step: no columns for the sums then
  const perStep = stepColumns.length > 0;
  const columns = COLUMNS.filter((column) => (column.key !== "budget" || budgets) && (column.key !== "dropped" || !perStep));

  return (
    <div className="camp-coverage">
      <div className="camp-filters" role="group" aria-label="Filter FECs by state">
        {(["all", "open", "complete", "partial", "abandoned"] as const)
          .filter((key) => key === "all" || key === state || counts[key] > 0)
          .map((key) => (
            <button key={key} type="button" className={`camp-chip${state === key ? " camp-chip--on" : ""}`} aria-pressed={state === key} onClick={() => setState(key)}>
              {key === "all" ? "All" : CLASS_STATE_LABEL[key]} {counts[key]}
            </button>
          ))}
        <input type="search" className="camp-search" placeholder="Find a FEC" aria-label="Find a FEC" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>
      {classes.length === 0 ? (
        <p className="meta">This campaign has no FECs.</p>
      ) : rows.length === 0 ? (
        <p className="meta">No FEC matches the filter.</p>
      ) : (
        <div className="camp-table-wrap camp-coverage-scroll">
          <table className="camp-table camp-table--dense">
            <thead>
              <tr>
                {columns.map((column) => (
                  <th key={column.key} title={column.title} aria-sort={sort === column.key ? (descending ? "descending" : "ascending") : "none"}>
                    <button type="button" className="camp-sort" onClick={() => sortBy(column.key)}>
                      {column.label}
                      {sort === column.key && <span aria-hidden="true">{descending ? " v" : " ^"}</span>}
                    </button>
                  </th>
                ))}
                {stepColumns.map((step) => (
                  <th key={step} title={`The FEC's tasks of this step: complete of planned, queued or running, waiting, lost and not reached. ${NOT_STARTED_HINT}`}>
                    {STEP_LABELS[step]}
                  </th>
                ))}
                {!perStep && <th title="Tasks that are being worked on">In flight</th>}
                {runs.map((run) => (
                  <th key={run} title="Monitor result summaries of this run by state">
                    {runNames[run] ?? `Run ${run + 1}`}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((entry) => {
                const id = splitClassId(entry.fec_id);
                const stepCounts = fecStepCounts(entry, ended);
                return (
                  <tr key={entry.fec_id} className={`camp-class camp-class--${entry.state}`}>
                    <td className="camp-cell-class" title={entry.fec_id}>
                      <span className="camp-class-name">{id.name}</span>
                      <span className="camp-class-folder">{id.folder}</span>
                      <span className="camp-class-counts">
                        {entry.vessel_count} vessels, {plural(entry.obstacle_count, "obstacle")}
                      </span>
                    </td>
                    <td>
                      <ToneBadge tone={CLASS_STATE_TONE[entry.state]} title={entry.state_reason ?? undefined}>
                        {CLASS_STATE_LABEL[entry.state]}
                      </ToneBadge>
                      {/* A complete FEC needs no reason on the page (it is in the badge's tooltip); an open or abandoned one does */}
                      {entry.state_reason && entry.state !== "complete" && <span className="camp-reason">{entry.state_reason}</span>}
                    </td>
                    <td className="camp-cell-progress">
                      <ProgressBar
                        compact
                        fraction={classProgress(entry)}
                        tone={entry.state === "complete" ? "ok" : entry.state === "abandoned" ? "bad" : entry.state === "partial" ? "warn" : "info"}
                        label={
                          closedWithoutCases(entry) ? (
                            "no tasks needed"
                          ) : (
                            <>
                              <strong>{entry.complete}</strong> of {plannedOf(entry)}
                            </>
                          )
                        }
                      />
                    </td>
                    {!perStep && <td className={`camp-num${entry.dropped > 0 ? " camp-num--warn" : ""}`}>{entry.dropped}</td>}
                    {!budgets ? null : entry.failure_budget === null || entry.failure_budget_left === null || entry.failure_budget === undefined || entry.failure_budget_left === undefined ? (
                      <td className="camp-num" title="Never abandoned">
                        unlimited
                      </td>
                    ) : (
                      // The control node counts below zero for the loss that abandoned the FEC: nothing is left then, not "-1"
                      <td className={`camp-num${entry.failure_budget_left <= 0 && (entry.failure_budget > 0 || entry.state === "abandoned") ? " camp-num--bad" : ""}`}>
                        {Math.max(0, entry.failure_budget_left)} <span className="camp-num-of">of {entry.failure_budget}</span>
                      </td>
                    )}
                    {stepColumns.map((step) => (
                      <StepCell key={step} coverage={stepCounts[step]} />
                    ))}
                    {!perStep && <td className="camp-num">{entry.in_flight}</td>}
                    {runs.map((run) => (
                      <td key={run}>
                        <Verdicts entry={entry} run={run} />
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > visible.length && (
        <div className="camp-more">
          <span className="meta">
            Showing {visible.length} of {plural(rows.length, "FEC")}.
          </span>
          <button type="button" onClick={() => setLimit((value) => value + COVERAGE_PAGE)}>
            Show {Math.min(COVERAGE_PAGE, rows.length - visible.length)} more
          </button>
        </div>
      )}
    </div>
  );
}

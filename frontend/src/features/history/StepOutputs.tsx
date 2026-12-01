import { useState } from "react";
import type { RuleFilter, TaskRow } from "../../domain/cluster/historyApi";
import { describeOperatorError, OperatorApiError } from "../../domain/cluster/operatorApi";
import type { CampaignStep } from "../../domain/cluster/schemas";
import type { VesselRole } from "../workbench/monitor/encounterPairs";
import { openInWorkbench } from "../workbench/pages/workbenchTarget";
import { plural } from "../campaigns/campaignFormat";
import type { Tone } from "./campaignModel";
import { EmptyState, ToneBadge } from "./campaignParts";
import {
  canOpenOutput,
  inputSourceLabel,
  isOutputRunning,
  monitorSummary,
  OUTPUT_PAGE_SIZE,
  outputProblemFlags,
  outputTarget,
  runtimeText,
  showsMonitorSummary,
  STEP_LABELS,
  STEP_OUTPUT_NOUNS,
  TASK_STATE_LABELS,
  TASK_STATE_TONES,
  taskFlags,
  taskTitle,
  type MonitorEncounter,
} from "./historyModel";
import { OutputFilters } from "./OutputFilters";
import { failedRulePicked, NO_RULE_FILTER, ruleChoices, ruleFilterIgnored, toggleChipCondition, vesselChoices } from "./ruleFilter";
import { StepFindings } from "./StepFindings";
import { DEFAULT_STEP_TASK_QUERY, isDefaultTaskQuery, useStepFindings, useStepTasks, type StepTaskQuery } from "./useHistoryData";

/** How many failed rules a list shows; the rest are in the tooltip of its last line, and all of them in the task's view. */
const FAILED_RULES_SHOWN = 3;

const ROLE_TONES: Record<VesselRole, Tone> = {
  "give-way": "warn",
  "stand-on": "info",
};

export interface StepOutputsProps {
  campaignId: string;
  step: CampaignStep;
  /** The entry still runs: the page is read again every few seconds. */
  running: boolean;
  /** Whether the entry's config monitors the step; null while the config is not known. */
  monitored: boolean | null;
  onOpenEntry: (campaignId: string) => void;
  /** Shows a task with its parents, tries, monitor result and children. */
  onOpenTask: (taskId: number) => void;
}

/** A list of failed rules; those the table's rule filter looks for come first and stand out, so "and N more" never hides them. */
function FailedRules({ rules, isChosen }: { rules: readonly string[]; isChosen: (rule: string) => boolean }) {
  if (rules.length === 0) {
    return null;
  }
  const ordered = [...rules.filter(isChosen), ...rules.filter((rule) => !isChosen(rule))];
  const hidden = ordered.slice(FAILED_RULES_SHOWN);
  return (
    <ul className="history-monitor-rules">
      {ordered.slice(0, FAILED_RULES_SHOWN).map((rule) => (
        <li key={rule} className={isChosen(rule) ? "history-monitor-rule--chosen" : undefined}>
          {rule}
        </li>
      ))}
      {hidden.length > 0 && (
        <li className="history-monitor-more" title={hidden.join("\n")}>
          and {hidden.length} more
        </li>
      )}
    </ul>
  );
}

function EncounterLine({ encounter }: { encounter: MonitorEncounter }) {
  return (
    <span className="history-monitor-encounter">
      <span className="history-monitor-type">{encounter.label}</span>
      {encounter.roles === null ? (
        <span className="meta" title="The monitor that wrote this summary did not record the roles of the vessels.">
          roles not recorded
        </span>
      ) : (
        <span className="history-monitor-roles">
          {encounter.roles.map(({ vessel, role }) => (
            <ToneBadge key={vessel} tone={ROLE_TONES[role]} title={`${vessel} is the ${role} vessel`}>
              {vessel} {role}
            </ToneBadge>
          ))}
        </span>
      )}
    </span>
  );
}

/**
 * The monitor result summary of a task, very brief: passed or failed and, per vessel pair, the encounter types, the
 * vessels' roles and the rules that failed, those a "failed" condition of the table's rule filter looks for first.
 */
export function MonitorSummaryCell({ row, ruleFilter = NO_RULE_FILTER }: { row: Pick<TaskRow, "verdict" | "state">; ruleFilter?: RuleFilter }) {
  if (row.verdict === null) {
    return <span className="meta">{row.state === "active" ? "no monitor result summary yet" : "no monitor result summary"}</span>;
  }
  const summary = monitorSummary(row.verdict);
  // A pair's rule is listed without the pair, a vessel's own without its self relation; a rule of no listed pair keeps its relation
  const picked = new Set(row.verdict.failed_rules.filter((text) => failedRulePicked(ruleFilter, text)));
  const pickedOther = new Set([...picked].flatMap((text) => (text.includes(": ") ? [text, text.slice(text.indexOf(": ") + 2)] : [text])));
  if (summary.headline === null) {
    return <span className="camp-verdict camp-verdict--unmonitored">not monitored</span>;
  }
  return (
    <div className="history-monitor">
      <div className="history-monitor-head">
        <span className={`camp-verdict camp-verdict--${summary.state}`}>{summary.state}</span>
        <span className="meta">{summary.headline}</span>
      </div>
      {summary.pairs.map((pair) => (
        <div key={pair.relation} className={`history-monitor-pair${pair.failedRules.length > 0 ? " history-monitor-pair--failed" : ""}`}>
          <span className="history-monitor-relation">{pair.relation}</span>
          {pair.encounters.length === 0 ? <span className="meta">no encounter</span> : pair.encounters.map((encounter) => <EncounterLine key={encounter.type} encounter={encounter} />)}
          <FailedRules rules={pair.failedRules} isChosen={(rule) => picked.has(`${pair.relation}: ${rule}`)} />
        </div>
      ))}
      <FailedRules rules={summary.otherFailedRules} isChosen={(rule) => pickedOther.has(rule)} />
      {summary.quietPairs > 0 && <span className="meta">{plural(summary.quietPairs, "pair")} without an encounter</span>}
    </div>
  );
}

function TaskRowView({
  campaignId,
  row,
  showMonitor,
  showSource,
  showTries,
  ruleFilter,
  onOpenEntry,
  onOpenTask,
}: {
  campaignId: string;
  row: TaskRow;
  showMonitor: boolean;
  ruleFilter: RuleFilter;
  showSource: boolean;
  showTries: boolean;
  onOpenEntry: (campaignId: string) => void;
  onOpenTask: (taskId: number) => void;
}) {
  const name = taskTitle(row);
  const source = inputSourceLabel(row.input_source);
  const flags = [...outputProblemFlags(row), ...taskFlags(row)];
  const running = isOutputRunning(row);
  const openable = canOpenOutput(row);
  const step = row.step;
  return (
    <tr>
      <td>
        <span className="camp-class-name" title={row.fec_id}>
          {name.fec}
        </span>
        {name.detail && <span className="camp-class-folder">{name.detail}</span>}
      </td>
      <td>
        <button type="button" className="camp-link" onClick={() => onOpenTask(row.task_id)} title={`Task ${row.task_id}: its parents, tries, monitor result and children`} aria-label={`Open task ${name.title} of ${name.fec}`}>
          {name.title}
        </button>
        {row.repeats > 1 && <span className="meta history-run">{row.repeats} repeats</span>}
      </td>
      <td className="mono camp-num" title={row.try_seed !== undefined && row.try_seed !== null && row.try_seed !== row.seed ? `The task's seed; its newest try ran with ${row.try_seed}` : "The task's seed"}>
        {row.seed}
      </td>
      <td>
        <span className="history-flags">
          <ToneBadge tone={TASK_STATE_TONES[row.state]}>{TASK_STATE_LABELS[row.state]}</ToneBadge>
          {flags.map((flag) => (
            <ToneBadge key={flag.label} tone={flag.tone} title={flag.title}>
              {flag.label}
            </ToneBadge>
          ))}
        </span>
        {row.reason && <span className="camp-reason">{row.reason}</span>}
      </td>
      {showTries && (
        <>
          <td className="camp-num">{row.tries ?? ""}</td>
          <td
            className="camp-num"
            title={row.total_runtime_s !== null && row.total_runtime_s !== undefined ? `From its first start to its last end; the worker nodes spent ${runtimeText(row.total_runtime_s)} on its jobs` : undefined}
          >
            {runtimeText(row.runtime_s)}
          </td>
        </>
      )}
      {showMonitor && (
        <td>
          <MonitorSummaryCell row={row} ruleFilter={ruleFilter} />
        </td>
      )}
      {showSource && (
        <td>
          {source === null ? (
            <span className="meta">none</span>
          ) : source.kind === "entry" ? (
            <button type="button" className="camp-link" title={`Open entry ${source.campaignId}`} onClick={() => onOpenEntry(source.campaignId)}>
              {source.text}
            </button>
          ) : (
            <span>{source.text}</span>
          )}
        </td>
      )}
      <td className="history-cell-actions">
        {running ? (
          <button type="button" onClick={() => openInWorkbench(outputTarget(campaignId, row, true))} title={`Follow the running job on the ${STEP_LABELS[step].toLowerCase()} page`}>
            Watch live
          </button>
        ) : (
          <button
            type="button"
            disabled={!openable}
            onClick={() => openInWorkbench(outputTarget(campaignId, row))}
            title={openable ? `Load this ${STEP_OUTPUT_NOUNS[step].one} on the ${STEP_LABELS[step].toLowerCase()} page` : "This task has no output"}
          >
            Open in workbench
          </button>
        )}
      </td>
    </tr>
  );
}

/**
 * The tasks of one executed step, a page at a time: a line of findings, a filter bar and one table
 * with each task's FEC, path, seed, state and what is off about it, its tries and runtime, the
 * monitor result summary of a monitored step and the way onto its workbench page. A column with
 * nothing to say is left out. The rules to pick in the rule filter are the rules the step's findings list.
 */
export function StepOutputs({ campaignId, step, running, monitored, onOpenEntry, onOpenTask }: StepOutputsProps) {
  const [page, setPage] = useState(0);
  const [taskQuery, setTaskQuery] = useState<StepTaskQuery>(DEFAULT_STEP_TASK_QUERY);
  const query = useStepTasks(campaignId, step, page, taskQuery, running);
  const findings = useStepFindings(campaignId, step, running).data;
  const failedRules = findings?.monitored ? findings.failed_rules : [];
  const picked = taskQuery.ruleFilter.conditions.flatMap((condition) => condition.rules);
  const total = query.data?.total ?? null;
  const rows = query.data?.items ?? [];
  const nouns = STEP_OUTPUT_NOUNS[step];
  const narrow = (next: StepTaskQuery) => {
    setTaskQuery(next);
    setPage(0);
  };
  const head = (
    <>
      <StepFindings
        campaignId={campaignId}
        step={step}
        running={running}
        ruleFilter={taskQuery.ruleFilter}
        onToggleRule={(rule) => narrow({ ...taskQuery, ruleFilter: toggleChipCondition(taskQuery.ruleFilter, rule) })}
      />
      <OutputFilters
        query={taskQuery}
        onChange={narrow}
        monitored={monitored !== false}
        ruleChoices={ruleChoices(failedRules, picked)}
        vessels={vesselChoices(failedRules, taskQuery.ruleFilter)}
      />
    </>
  );

  if (query.isLoading) {
    return <p className="meta" role="status">Loading the {nouns.many}...</p>;
  }
  if (query.error && !query.data) {
    const missing = query.error instanceof OperatorApiError && query.error.status === 404;
    return (
      <EmptyState title={missing ? "This control node lists no tasks" : `The ${nouns.many} did not load`} tone="error">
        <p className="meta">{missing ? "Campaign History reads the tasks of each step; update the control node to browse them." : describeOperatorError(query.error)}</p>
        <div>
          <button type="button" onClick={() => void query.refetch()} disabled={query.isFetching}>
            Try again
          </button>
        </div>
      </EmptyState>
    );
  }
  if (rows.length === 0 && page > 0) {
    return (
      <EmptyState title="This page is past the end" action={<button type="button" onClick={() => setPage(0)}>Back to the first page</button>}>
        <p className="meta">The step has fewer {nouns.many} than when the page was chosen.</p>
      </EmptyState>
    );
  }
  if (rows.length === 0 && !isDefaultTaskQuery(taskQuery)) {
    return (
      <div className="history-outputs">
        {head}
        <p className="meta">No task of this step fits the filters.</p>
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <EmptyState title={`No ${nouns.many} yet`}>
        <p className="meta">{running ? `They appear here as tasks reach ${STEP_LABELS[step].toLowerCase()}.` : `No task reached ${STEP_LABELS[step].toLowerCase()}.`}</p>
      </EmptyState>
    );
  }

  const known = total ?? page * OUTPUT_PAGE_SIZE + rows.length;
  const pages = Math.max(1, Math.ceil(known / OUTPUT_PAGE_SIZE));
  const showMonitor = showsMonitorSummary(monitored, rows);
  // An entry that starts from its own input has no source to name: the column would say "none" in every row
  const showSource = rows.some((row) => row.input_source !== null);
  // A control node without tries and runtimes in its task API sends none: the two columns would be empty
  const showTries = rows.some((row) => row.tries !== undefined);
  return (
    <div className="history-outputs">
      {head}
      {query.error ? <p className="meta warning">The tasks may be stale: {describeOperatorError(query.error)}</p> : null}
      {ruleFilterIgnored(rows, taskQuery.ruleFilter) && (
        <p className="meta warning" role="status">
          The control node did not narrow the tasks by the rule filter: the table also shows tasks that do not meet it. Update the control node to use this filter.
        </p>
      )}
      <div className="camp-table-wrap">
        <table className="camp-table camp-table--dense">
          <thead>
            <tr>
              <th>FEC</th>
              <th>Task</th>
              <th>Seed</th>
              <th>State</th>
              {showTries && <th>Tries</th>}
              {showTries && <th>Runtime</th>}
              {showMonitor && <th>Monitor result summary</th>}
              {showSource && <th>Input from</th>}
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <TaskRowView
                key={row.task_id}
                campaignId={campaignId}
                row={row}
                showMonitor={showMonitor}
                showSource={showSource}
                showTries={showTries}
                ruleFilter={taskQuery.ruleFilter}
                onOpenEntry={onOpenEntry}
                onOpenTask={onOpenTask}
              />
            ))}
          </tbody>
        </table>
      </div>
      <div className="camp-paging">
        <span className="meta">
          {page * OUTPUT_PAGE_SIZE + 1} to {page * OUTPUT_PAGE_SIZE + rows.length} of {plural(known, "task")}
        </span>
        <span className="camp-paging-controls">
          <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>
            Previous
          </button>
          <span className="meta">
            Page {page + 1} of {pages}
          </span>
          <button type="button" disabled={(page + 1) * OUTPUT_PAGE_SIZE >= known} onClick={() => setPage(page + 1)}>
            Next
          </button>
        </span>
      </div>
    </div>
  );
}

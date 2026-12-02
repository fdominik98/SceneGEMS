import { useEffect, useMemo } from "react";
import { Pagination } from "../../components/Pagination";
import type { RuleFilter, TaskRow } from "../../domain/cluster/historyApi";
import { describeOperatorError, OperatorApiError } from "../../domain/cluster/operatorApi";
import type { CampaignStep } from "../../domain/cluster/schemas";
import type { VesselRole } from "../workbench/monitor/encounterPairs";
import { openInWorkbench } from "../workbench/pages/workbenchTarget";
import { plural } from "../campaigns/campaignFormat";
import type { RunInfo, Tone } from "./campaignModel";
import { EmptyState, ToneBadge } from "./campaignParts";
import {
  canOpenOutput,
  inputSourceLabel,
  isOutputRunning,
  monitorSummary,
  outputProblemFlags,
  outputTarget,
  runCell,
  runtimeText,
  showsMonitorSummary,
  STEP_LABELS,
  STEP_OUTPUT_NOUNS,
  TASK_PAGE_SIZES,
  TASK_STATE_LABELS,
  TASK_STATE_TONES,
  taskFlags,
  taskTitle,
  type MonitorEncounter,
} from "./historyModel";
import { readTaskTableView, taskTableKey, useHistoryStore, type TaskTableView } from "./historyStore";
import { OutputFilters } from "./OutputFilters";
import { failedRulePicked, NO_RULE_FILTER, ruleChoices, ruleFilterIgnored, toggleChipCondition, vesselChoices } from "./ruleFilter";
import { StepFindings } from "./StepFindings";
import { isDefaultTaskQuery, useStepFindings, useStepTasks, type StepTaskQuery } from "./useHistoryData";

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
  /** The runs of the entry's config, to name a simulation task's run (empty while the config is not known). */
  runs?: readonly RunInfo[];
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
  runs,
  showRun,
  showMonitor,
  showSource,
  showTries,
  ruleFilter,
  onOpenEntry,
  onOpenTask,
}: {
  campaignId: string;
  row: TaskRow;
  runs: readonly RunInfo[];
  showRun: boolean;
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
  const run = showRun ? runCell(row.run_index, runs) : null;
  return (
    <tr>
      <td className="history-cell-fec">
        <span className="camp-class-name" title={row.fec_id}>
          {name.fec}
        </span>
        {name.detail && <span className="camp-class-folder">{name.detail}</span>}
      </td>
      <td className="history-cell-task">
        <button type="button" className="camp-link" onClick={() => onOpenTask(row.task_id)} title={`Task ${row.task_id}: its parents, tries, monitor result and children`} aria-label={`Open task ${name.title} of ${name.fec}`}>
          {name.title}
        </button>
        {row.repeats > 1 && <span className="meta history-run">{row.repeats} repeats</span>}
      </td>
      {showRun && (
        <td className="history-cell-run">
          {run && (
            <>
              <span className="camp-class-name" title={run.title}>
                {run.text}
              </span>
              {run.detail && <span className="camp-class-folder">{run.detail}</span>}
            </>
          )}
        </td>
      )}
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

const NO_RUNS: readonly RunInfo[] = [];

/**
 * The tasks of one executed step, a page at a time: a line of findings, a filter bar and one table
 * with each task's FEC, path, run (of a simulation task), seed, state and what is off about it, its tries and runtime,
 * the monitor result summary of a monitored step and the way onto its workbench page. A column with
 * nothing to say is left out. The rules to pick in the rule filter are the rules the step's findings list.
 * The filters, order and page are kept per entry and step in the history store, the rows per page for every table,
 * so a task opened and closed, another tab or a reload come back to the same view.
 */
export function StepOutputs({ campaignId, step, running, monitored, runs = NO_RUNS, onOpenEntry, onOpenTask }: StepOutputsProps) {
  const key = taskTableKey(campaignId, step);
  const stored = useHistoryStore((state) => state.taskTableViews[key]);
  const pageSize = useHistoryStore((state) => state.taskPageSize);
  const setTaskPageSize = useHistoryStore((state) => state.setTaskPageSize);
  const setTaskTableView = useHistoryStore((state) => state.setTaskTableView);
  const recentRuleFilters = useHistoryStore((state) => state.recentRuleFilters);
  const rememberRuleFilter = useHistoryStore((state) => state.rememberRuleFilter);
  const { query: taskQuery, page } = useMemo(() => readTaskTableView(stored), [stored]);
  const setView = (view: TaskTableView) => setTaskTableView(key, view);
  const setPage = (next: number) => setView({ query: taskQuery, page: Math.max(0, next) });
  const query = useStepTasks(campaignId, step, page, pageSize, taskQuery, running);
  const findings = useStepFindings(campaignId, step, running).data;
  const failedRules = findings?.monitored ? findings.failed_rules : [];
  const picked = taskQuery.ruleFilter.conditions.flatMap((condition) => condition.rules);
  const total = query.data?.total ?? null;
  const rows = query.data?.items ?? [];
  const nouns = STEP_OUTPUT_NOUNS[step];
  const narrow = (next: StepTaskQuery) => setView({ query: next, page: 0 });

  // A remembered page past the end (the step has fewer tasks now, or the rows per page grew): go to the last page
  const pastEnd = !query.isPlaceholderData && query.data !== undefined && rows.length === 0 && page > 0 && total !== null;
  const lastPage = total === null ? 0 : Math.max(0, Math.ceil(total / pageSize) - 1);
  useEffect(() => {
    if (pastEnd && lastPage < page) {
      setTaskTableView(key, { query: taskQuery, page: lastPage });
    }
  }, [pastEnd, lastPage, page, key, taskQuery, setTaskTableView]);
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
        recentRuleFilters={recentRuleFilters}
        onRuleFilterApplied={rememberRuleFilter}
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
    if (pastEnd && lastPage < page) {
      return <p className="meta" role="status">Going to the last page...</p>;
    }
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

  const showRun = step === "simulation" && rows.some((row) => row.run_index !== null);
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
              {showRun && <th title="The run of the entry's config the task runs">Run</th>}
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
                runs={runs}
                showRun={showRun}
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
      <Pagination
        label="Pages of the tasks"
        page={page}
        pageSize={pageSize}
        pageSizes={TASK_PAGE_SIZES}
        shown={rows.length}
        total={total}
        count={(count) => plural(count, "task")}
        onPage={setPage}
        onPageSize={(size, next) => {
          setTaskPageSize(size);
          setView({ query: taskQuery, page: next });
        }}
      />
    </div>
  );
}

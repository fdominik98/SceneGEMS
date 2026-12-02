import { useState } from "react";
import { TASK_SORTS, type MonitorResultFilter, type RuleFilter, type TaskSort } from "../../domain/cluster/historyApi";
import type { TaskState } from "../../domain/cluster/schemas";
import { NO_RULE_FILTER, ruleFilterButtonLabel, ruleFilterText, type RuleChoice } from "./ruleFilter";
import { RuleFilterDialog } from "./RuleFilterDialog";
import { DEFAULT_STEP_TASK_QUERY, isDefaultTaskQuery, type StepTaskQuery } from "./useHistoryData";

const STATE_OPTIONS: readonly (TaskState | "any")[] = ["any", "active", "complete", "dropped", "failed", "cancelled"];
const STATE_LABELS: Record<TaskState | "any", string> = { any: "Any state", active: "In progress", complete: "Complete", dropped: "Dropped", failed: "Failed", cancelled: "Cancelled" };
const RESULT_OPTIONS: readonly (MonitorResultFilter | "any")[] = ["any", "passed", "failed", "unmonitored", "none"];
const RESULT_LABELS: Record<MonitorResultFilter | "any", string> = { any: "Any monitor result", passed: "Passed", failed: "Failed", unmonitored: "Not monitored", none: "No monitor result" };
const SORT_LABELS: Record<TaskSort, string> = { path: "Task", runtime: "Runtime", tries: "Tries", first_failure: "First failure", monitor_result: "Monitor result" };

export interface OutputFiltersProps {
  query: StepTaskQuery;
  onChange: (query: StepTaskQuery) => void;
  /** The step has a monitor: without one the monitor result and rule filters have nothing to narrow by. */
  monitored: boolean;
  /** The rules to pick in the rule filter, from the step's findings. */
  ruleChoices: readonly RuleChoice[];
  /** The vessels to name one by one in the rule filter. */
  vessels: readonly string[];
  /** The rule filters applied last, newest first, offered again in the dialog. */
  recentRuleFilters?: readonly RuleFilter[];
  /** Hears a rule filter applied in the dialog, to offer it again. */
  onRuleFilterApplied?: (filter: RuleFilter) => void;
}

/**
 * The filter bar of a step's task table: state, monitor result, the rule filter (a dialog, its conditions in words
 * below the bar), retried tasks only, and the order. A control node without tries and runtimes ignores what it does not know.
 */
export function OutputFilters({ query, onChange, monitored, ruleChoices, vessels, recentRuleFilters = [], onRuleFilterApplied }: OutputFiltersProps) {
  const [editing, setEditing] = useState(false);
  const set = (change: Partial<StepTaskQuery>) => onChange({ ...query, ...change });
  const rules = query.ruleFilter;
  return (
    <>
      <div className="history-task-filters" role="group" aria-label="Narrow and sort the tasks">
        <select aria-label="State" value={query.state} onChange={(event) => set({ state: event.target.value as StepTaskQuery["state"] })}>
          {STATE_OPTIONS.map((state) => (
            <option key={state} value={state}>
              {STATE_LABELS[state]}
            </option>
          ))}
        </select>
        {monitored && (
          <select aria-label="Monitor result" value={query.monitorResult} onChange={(event) => set({ monitorResult: event.target.value as StepTaskQuery["monitorResult"] })}>
            {RESULT_OPTIONS.map((result) => (
              <option key={result} value={result}>
                {RESULT_LABELS[result]}
              </option>
            ))}
          </select>
        )}
        {monitored && (
          <button
            type="button"
            className={rules.conditions.length > 0 ? "history-rule-filter-button history-rule-filter-button--on" : "history-rule-filter-button"}
            aria-haspopup="dialog"
            title="Narrow the tasks by which vessel failed or passed which rules"
            onClick={() => setEditing(true)}
          >
            {ruleFilterButtonLabel(rules)}
          </button>
        )}
        <label className="history-filter-check" title="Only the tasks whose job started over at least once">
          <input type="checkbox" checked={query.retried} onChange={(event) => set({ retried: event.target.checked })} /> Retried
        </label>
        <label className="history-filter-sort">
          <span className="meta">Sort by</span>
          <select aria-label="Sort by" value={query.sort} onChange={(event) => set({ sort: event.target.value as TaskSort })}>
            {TASK_SORTS.map((sort) => (
              <option key={sort} value={sort}>
                {SORT_LABELS[sort]}
              </option>
            ))}
          </select>
        </label>
        <button type="button" aria-pressed={query.descending} onClick={() => set({ descending: !query.descending })} title="Turn the order around; tasks without the value stay last">
          {query.descending ? "Descending" : "Ascending"}
        </button>
        {!isDefaultTaskQuery(query) && (
          <button type="button" className="camp-link" onClick={() => onChange(DEFAULT_STEP_TASK_QUERY)}>
            Show all
          </button>
        )}
      </div>
      {monitored && rules.conditions.length > 0 && (
        <p className="history-rule-filter-line" aria-label="Rule filter">
          <span className="meta">Rule filter:</span> the tasks where {ruleFilterText(rules)}.{" "}
          <button type="button" className="camp-link" onClick={() => setEditing(true)}>
            Change
          </button>{" "}
          <button type="button" className="camp-link" onClick={() => set({ ruleFilter: NO_RULE_FILTER })}>
            Remove
          </button>
        </p>
      )}
      {editing && (
        <RuleFilterDialog
          filter={rules}
          choices={ruleChoices}
          vessels={vessels}
          recent={recentRuleFilters}
          onApply={(ruleFilter) => {
            set({ ruleFilter });
            onRuleFilterApplied?.(ruleFilter);
            setEditing(false);
          }}
          onClose={() => setEditing(false)}
        />
      )}
    </>
  );
}

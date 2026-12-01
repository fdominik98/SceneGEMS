import { TASK_SORTS, type MonitorResultFilter, type TaskSort } from "../../domain/cluster/historyApi";
import type { TaskState } from "../../domain/cluster/schemas";
import { FailedRuleFilter } from "./FailedRuleFilter";
import type { RuleFilterOption } from "./historyModel";
import { DEFAULT_STEP_TASK_QUERY, isDefaultTaskQuery, toggleFailedRule, type StepTaskQuery } from "./useHistoryData";

const STATE_OPTIONS: readonly (TaskState | "any")[] = ["any", "active", "complete", "dropped", "failed", "cancelled"];
const STATE_LABELS: Record<TaskState | "any", string> = { any: "Any state", active: "In progress", complete: "Complete", dropped: "Dropped", failed: "Failed", cancelled: "Cancelled" };
const RESULT_OPTIONS: readonly (MonitorResultFilter | "any")[] = ["any", "passed", "failed", "unmonitored", "none"];
const RESULT_LABELS: Record<MonitorResultFilter | "any", string> = { any: "Any monitor result", passed: "Passed", failed: "Failed", unmonitored: "Not monitored", none: "No monitor result" };
const SORT_LABELS: Record<TaskSort, string> = { path: "Task", runtime: "Runtime", tries: "Tries", first_failure: "First failure", monitor_result: "Monitor result" };

export interface OutputFiltersProps {
  query: StepTaskQuery;
  onChange: (query: StepTaskQuery) => void;
  /** The step has a monitor: without one the monitor result and failed rule filters have nothing to narrow by. */
  monitored: boolean;
  /** The rules the step's tasks failed, from its findings; without any the failed rule filter is left out. */
  ruleOptions: readonly RuleFilterOption[];
}

/**
 * The filter bar of a step's task table: state, monitor result, failed rules (every or any ticked one), retried tasks
 * only, and the order. A control node without tries and runtimes ignores what it does not know.
 */
export function OutputFilters({ query, onChange, monitored, ruleOptions }: OutputFiltersProps) {
  const set = (change: Partial<StepTaskQuery>) => onChange({ ...query, ...change });
  return (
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
      {monitored && ruleOptions.length > 0 && (
        <FailedRuleFilter
          options={ruleOptions}
          chosen={query.failedRules}
          match={query.ruleMatch}
          onToggle={(rule) => onChange(toggleFailedRule(query, rule))}
          onMatch={(ruleMatch) => set({ ruleMatch })}
          onClear={() => set({ failedRules: [] })}
        />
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
  );
}

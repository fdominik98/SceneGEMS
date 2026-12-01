import { useId } from "react";
import { PopoverMenu } from "../../components/PopoverMenu";
import type { FailedRuleMatch } from "../../domain/cluster/historyApi";
import { plural } from "../campaigns/campaignFormat";
import { ruleFilterLabel, type RuleFilterOption } from "./historyModel";

export interface FailedRuleFilterProps {
  /** The rules to choose from: those the step's findings list, then chosen rules they do not. */
  options: readonly RuleFilterOption[];
  chosen: readonly string[];
  match: FailedRuleMatch;
  onToggle: (rule: string) => void;
  onMatch: (match: FailedRuleMatch) => void;
  onClear: () => void;
}

/**
 * The failed rule filter of a step's tasks: a button that opens the rules the step's tasks failed, each with the
 * number of tasks that failed it, to tick, and whether a task has to fail every ticked rule or one of them.
 */
export function FailedRuleFilter({ options, chosen, match, onToggle, onMatch, onClear }: FailedRuleFilterProps) {
  const matchName = useId();
  const ticked = new Set(chosen);
  return (
    <PopoverMenu label={ruleFilterLabel(chosen, match)} ariaLabel="Failed rules" className="history-rule-filter">
      <fieldset className="history-rule-match">
        <legend>Show the tasks that failed</legend>
        <label>
          <input type="radio" name={matchName} checked={match === "all"} onChange={() => onMatch("all")} /> every ticked rule
        </label>
        <label>
          <input type="radio" name={matchName} checked={match === "any"} onChange={() => onMatch("any")} /> any ticked rule
        </label>
      </fieldset>
      <ul className="history-rule-options" aria-label="Rules the tasks of this step failed">
        {options.map(({ rule, count }) => (
          <li key={rule}>
            <label title={count === null ? "No task of this step failed this rule" : `${plural(count, "task")} of this step failed this rule`}>
              <input type="checkbox" checked={ticked.has(rule)} onChange={() => onToggle(rule)} />
              <span className="history-rule-name">{rule}</span>
              <span className="meta history-rule-count" aria-hidden="true">
                {count ?? 0}
              </span>
              <span className="sr-only">, failed in {plural(count ?? 0, "task")}</span>
            </label>
          </li>
        ))}
      </ul>
      <button type="button" className="camp-link history-rule-clear" disabled={chosen.length === 0} onClick={onClear}>
        Clear the rules
      </button>
    </PopoverMenu>
  );
}

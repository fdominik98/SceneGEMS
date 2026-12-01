import type { RuleFilter } from "../../domain/cluster/historyApi";
import type { CampaignStep } from "../../domain/cluster/schemas";
import { encounterTypeLabel } from "../../domain/simulation/encounterTypes";
import { plural } from "../campaigns/campaignFormat";
import { findingsParts } from "./historyModel";
import { hasChipCondition, NO_RULE_FILTER } from "./ruleFilter";
import { useStepFindings } from "./useHistoryData";

/** How many failed rules and encounter types the line names; the rest are counted. */
const RULES_SHOWN = 3;
const TYPES_SHOWN = 4;

export interface StepFindingsProps {
  campaignId: string;
  step: CampaignStep;
  running: boolean;
  /** The table's rule filter: a chip whose condition it holds shows as pressed. */
  ruleFilter?: RuleFilter;
  /** Adds the chip's condition (its vessel failed the rule) to the table's rule filter, or takes it out when it is in. */
  onToggleRule?: (rule: string) => void;
}

/**
 * One line above a step's tasks: how many there are by state, how many were retried, how long a try
 * runs, what the monitor found, the rules that failed most (each a switch of a condition of the
 * table's rule filter) and the encounter types met. It takes the place of the Results section's findings panel.
 */
export function StepFindings({ campaignId, step, running, ruleFilter = NO_RULE_FILTER, onToggleRule }: StepFindingsProps) {
  const query = useStepFindings(campaignId, step, running);
  const findings = query.data;
  if (!findings) {
    return null;
  }
  const rules = findings.failed_rules;
  const types = Object.entries(findings.encounter_types ?? {});
  return (
    <div className="history-findings" aria-label="Findings of the step">
      <p className="history-findings-line">{findingsParts(findings).join("; ")}</p>
      {rules.length > 0 && (
        <p className="history-findings-line">
          <span className="meta">Failed most:</span>{" "}
          {rules.slice(0, RULES_SHOWN).map((rule) => {
            const chosen = hasChipCondition(ruleFilter, rule.rule);
            return (
              <button
                key={rule.rule}
                type="button"
                className={`history-chip${chosen ? " history-chip--on" : ""}`}
                aria-pressed={chosen}
                disabled={!onToggleRule}
                onClick={() => onToggleRule?.(rule.rule)}
                title={chosen ? "Stop narrowing the tasks by this rule" : "Show the tasks that failed this rule"}
              >
                {rule.rule} ({rule.count})
              </button>
            );
          })}
          {rules.length > RULES_SHOWN && <span className="meta"> and {plural(rules.length - RULES_SHOWN, "more rule")}</span>}
        </p>
      )}
      {types.length > 0 && (
        <p className="history-findings-line">
          <span className="meta">Encounters:</span>{" "}
          {types
            .slice(0, TYPES_SHOWN)
            .map(([type, count]) => `${encounterTypeLabel(type)} (${count})`)
            .join(", ")}
          {types.length > TYPES_SHOWN ? ` and ${types.length - TYPES_SHOWN} more` : ""}
        </p>
      )}
    </div>
  );
}

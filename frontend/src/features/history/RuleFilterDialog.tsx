import { useId, useState } from "react";
import { DialogLayer } from "../../components/DialogLayer";
import type { FailedRuleMatch, RuleFilter, RuleFilterCondition } from "../../domain/cluster/historyApi";
import { plural } from "../campaigns/campaignFormat";
import {
  ANY_VESSEL,
  failuresText,
  OWN_SHIP,
  RULE_FILTER_PRESETS,
  ruleCondition,
  ruleFilterText,
  sameRuleFilter,
  TARGET_SHIP,
  type RuleChoice,
  type RuleOutcomeChoice,
  type RuleScope,
} from "./ruleFilter";

/** A condition being edited: `picking` while its rules are picked one by one (the scope is then any). */
interface DraftCondition extends RuleFilterCondition {
  picking: boolean;
}

type RulesChoice = RuleScope | "pick";

const OUTCOME_LABELS: Record<RuleOutcomeChoice, string> = { failed: "failed", not_failed: "did not fail", passed: "passed" };
const RULES_LABELS: Record<RulesChoice, string> = { any: "any rule", pair: "a pairwise rule", maneuver: "a maneuvering rule", pick: "rules I pick" };
const SCOPE_GROUPS: { scope: RuleChoice["scope"]; title: string; note: string }[] = [
  { scope: "pair", title: "Pairwise rules", note: "an encounter of two vessels" },
  { scope: "maneuver", title: "Maneuvering rules", note: "a vessel's own maneuver" },
  { scope: null, title: "Other rules", note: "of no known kind" },
];

function draftOf(condition: RuleFilterCondition): DraftCondition {
  return { ...condition, picking: condition.rules.length > 0 };
}

function conditionOf({ picking, ...condition }: DraftCondition): RuleFilterCondition {
  return picking ? { ...condition, scope: "any" } : { ...condition, rules: [] };
}

export interface RuleFilterDialogProps {
  filter: RuleFilter;
  /** The rules to pick from, from the step's findings (`ruleChoices`). */
  choices: readonly RuleChoice[];
  /** Vessels to name one by one besides the own ship (`vesselChoices`). */
  vessels: readonly string[];
  /** The filters applied last, newest first: offered again beside the quick picks, those that are not one of them. */
  recent?: readonly RuleFilter[];
  onApply: (filter: RuleFilter) => void;
  onClose: () => void;
}

function RulePicker({ condition, position, choices, onChange }: { condition: DraftCondition; position: number; choices: readonly RuleChoice[]; onChange: (rules: string[]) => void }) {
  if (choices.length === 0) {
    return <p className="meta">No rule failed in the tasks of this step, so there is no rule to pick: choose a kind of rule instead.</p>;
  }
  const ticked = new Set(condition.rules);
  const toggle = (name: string) => onChange(ticked.has(name) ? condition.rules.filter((rule) => rule !== name) : [...condition.rules, name]);
  return (
    <div className="history-rule-picker" role="group" aria-label={`Rules of condition ${position}`}>
      {SCOPE_GROUPS.map(({ scope, title, note }) => {
        const group = choices.filter((choice) => choice.scope === scope);
        if (group.length === 0) {
          return null;
        }
        const names = group.map((choice) => choice.name);
        const all = names.every((name) => ticked.has(name));
        return (
          <fieldset key={title} className="history-rule-group">
            <legend>
              {title} <span className="meta">({note})</span>
            </legend>
            <button
              type="button"
              className="camp-link history-rule-group-all"
              onClick={() => onChange(all ? condition.rules.filter((rule) => !names.includes(rule)) : [...new Set([...condition.rules, ...names])])}
            >
              {all ? "Untick these" : "Tick these"}
            </button>
            <ul className="history-rule-options">
              {group.map((choice) => (
                <li key={choice.name}>
                  <label title={choice.failures.length === 0 ? "No task of this step failed this rule" : "Tasks of this step that failed it, by vessel"}>
                    <input type="checkbox" checked={ticked.has(choice.name)} onChange={() => toggle(choice.name)} />
                    <span className="history-rule-name">{choice.name}</span>
                    <span className="meta history-rule-count">{choice.failures.length === 0 ? "no failure" : `failed: ${failuresText(choice)}`}</span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        );
      })}
    </div>
  );
}

/**
 * The rule filter of a step's tasks in a dialog: quick picks for the filters asked for most (the own ship or a target
 * ship failed, only one side failed, a pairwise or maneuvering rule failed), and conditions to build one from: a
 * vessel (the own ship, any target ship, any vessel or one by name), an outcome (failed, did not fail, passed) and the
 * rules (any, a kind, or rules picked once over every vessel). Nothing changes until it is applied.
 */
export function RuleFilterDialog({ filter, choices, vessels, recent = [], onApply, onClose }: RuleFilterDialogProps) {
  const matchName = useId();
  const [match, setMatch] = useState<FailedRuleMatch>(filter.match);
  const [drafts, setDrafts] = useState<DraftCondition[]>(() => filter.conditions.map(draftOf));
  const result: RuleFilter = { match, conditions: drafts.map(conditionOf) };
  const unpicked = drafts.findIndex((draft) => draft.picking && draft.rules.length === 0);
  const change = (index: number, update: Partial<DraftCondition>) => setDrafts(drafts.map((draft, at) => (at === index ? { ...draft, ...update } : draft)));
  const choosePreset = (preset: RuleFilter) => {
    setMatch(preset.match);
    setDrafts(preset.conditions.map(draftOf));
  };
  const recentShown = recent.filter((other) => other.conditions.length > 0 && !RULE_FILTER_PRESETS.some((preset) => sameRuleFilter(preset.filter, other)));
  // A vessel a recent filter names may not be among this step's: it stays a choice while a condition names it
  const named = drafts.map((draft) => draft.vessel).filter((vessel) => vessel !== OWN_SHIP && vessel !== TARGET_SHIP && vessel !== ANY_VESSEL);
  const vesselOptions = [...vessels, ...[...new Set(named)].filter((vessel) => !vessels.includes(vessel))];

  return (
    <DialogLayer title="Filter the tasks by rule outcome" onClose={onClose} className="history-rule-dialog">
      <p className="meta">
        A rule of a pair (such as passing at a safe distance) counts for both of its vessels. Passed means the monitor judged the rule and it never failed. Only tasks whose monitor
        result passed or failed are shown.
      </p>
      <section className="history-rule-presets" aria-label="Quick picks">
        {RULE_FILTER_PRESETS.map((preset) => {
          const on = sameRuleFilter(preset.filter, result);
          return (
            <button key={preset.label} type="button" className={`history-chip${on ? " history-chip--on" : ""}`} aria-pressed={on} onClick={() => choosePreset(preset.filter)}>
              {preset.label}
            </button>
          );
        })}
      </section>
      {recentShown.length > 0 && (
        <section className="history-rule-presets history-rule-recent" aria-label="Used before">
          <span className="meta">Used before</span>
          {recentShown.map((other) => {
            const on = sameRuleFilter(other, result);
            const text = ruleFilterText(other);
            return (
              <button key={text} type="button" className={`history-chip history-rule-recent-chip${on ? " history-chip--on" : ""}`} aria-pressed={on} title={`The tasks where ${text}`} onClick={() => choosePreset(other)}>
                {text}
              </button>
            );
          })}
        </section>
      )}

      {drafts.length > 1 && (
        <fieldset className="history-rule-match">
          <legend>Show the tasks that meet</legend>
          <label>
            <input type="radio" name={matchName} checked={match === "all"} onChange={() => setMatch("all")} /> every condition
          </label>
          <label>
            <input type="radio" name={matchName} checked={match === "any"} onChange={() => setMatch("any")} /> one of the conditions
          </label>
        </fieldset>
      )}

      {drafts.length === 0 ? (
        <p className="meta">No condition: every task shows. Pick a quick filter above or add a condition.</p>
      ) : (
        <ol className="history-rule-conditions" aria-label="Conditions">
          {drafts.map((draft, index) => {
            const position = index + 1;
            const rulesChoice: RulesChoice = draft.picking ? "pick" : draft.scope;
            return (
              <li key={index} className="history-rule-condition">
                <div className="history-rule-condition-line">
                  <select aria-label={`Vessel of condition ${position}`} value={draft.vessel} onChange={(event) => change(index, { vessel: event.target.value })}>
                    <option value={OWN_SHIP}>the own ship</option>
                    <option value={TARGET_SHIP}>any target ship</option>
                    <option value={ANY_VESSEL}>any vessel</option>
                    {vesselOptions.length > 0 && (
                      <optgroup label="One vessel">
                        {vesselOptions.map((vessel) => (
                          <option key={vessel} value={vessel}>
                            {vessel}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  <select aria-label={`Outcome of condition ${position}`} value={draft.outcome} onChange={(event) => change(index, { outcome: event.target.value as RuleOutcomeChoice })}>
                    {(Object.keys(OUTCOME_LABELS) as RuleOutcomeChoice[]).map((outcome) => (
                      <option key={outcome} value={outcome}>
                        {OUTCOME_LABELS[outcome]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={`Rules of condition ${position}`}
                    value={rulesChoice}
                    onChange={(event) => {
                      const value = event.target.value as RulesChoice;
                      change(index, value === "pick" ? { picking: true, scope: "any" } : { picking: false, scope: value });
                    }}
                  >
                    {(Object.keys(RULES_LABELS) as RulesChoice[]).map((value) => (
                      <option key={value} value={value}>
                        {RULES_LABELS[value]}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="camp-link" aria-label={`Remove condition ${position}`} onClick={() => setDrafts(drafts.filter((_, at) => at !== index))}>
                    Remove
                  </button>
                </div>
                {draft.picking && (
                  <>
                    <p className="meta history-rule-picked">{draft.rules.length === 0 ? "Pick at least one rule." : `${plural(draft.rules.length, "rule")} picked; a task needs one of them.`}</p>
                    <RulePicker condition={draft} position={position} choices={choices} onChange={(rules) => change(index, { rules })} />
                  </>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <div>
        <button type="button" onClick={() => setDrafts([...drafts, draftOf(ruleCondition({ vessel: OWN_SHIP }))])}>
          Add a condition
        </button>
      </div>

      <p className="history-rule-preview" aria-live="polite">
        {drafts.length === 0 ? "Shows every task." : `Shows the tasks where ${ruleFilterText(result)}.`}
      </p>
      <div className="dialog-actions">
        <button type="button" className="camp-link" disabled={drafts.length === 0} onClick={() => setDrafts([])}>
          Remove every condition
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="primary-btn accent" disabled={unpicked >= 0} title={unpicked >= 0 ? `Pick a rule for condition ${unpicked + 1}` : undefined} onClick={() => onApply(result)}>
          Apply
        </button>
      </div>
    </DialogLayer>
  );
}

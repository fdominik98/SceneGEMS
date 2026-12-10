import { PopoverMenu } from "../../../components/PopoverMenu";
import { plural } from "../../campaigns/campaignFormat";
import type { RuleChoice } from "./analyticsModel";
import { shortRuleName } from "./ruleFigures";

export interface RuleChoiceMenuProps {
  /** The rules that failed in some monitor result of the step, with how often they failed for the subject. */
  rules: readonly RuleChoice[];
  /** The rules left out, those of other campaigns and steps among them. */
  leftOut: readonly string[];
  /** What a monitor result is of: "run". */
  noun: string;
  onChange: (leftOut: string[]) => void;
}

/**
 * Which rules the rule figures count, ticked in a list that opens under a button. A change shows at once. Rules left out
 * that the step does not have stay left out, for the campaigns and steps that have them.
 */
export function RuleChoiceMenu({ rules, leftOut, noun, onChange }: RuleChoiceMenuProps) {
  const out = new Set(leftOut);
  const names = rules.map((rule) => rule.name);
  const counted = names.filter((name) => !out.has(name)).length;
  const elsewhere = leftOut.filter((name) => !names.includes(name));
  const set = (here: readonly string[]) => onChange([...elsewhere, ...here]);
  const here = names.filter((name) => out.has(name));
  return (
    <PopoverMenu label={counted === names.length ? `Rules: all ${names.length}` : `Rules: ${counted} of ${names.length}`} ariaLabel="Rules counted" className="analytics-rule-menu">
      <div className="analytics-rule-menu-head">
        <span className="analytics-rule-menu-title">Rules counted</span>
        <button type="button" className="camp-link" disabled={here.length === 0} onClick={() => set([])}>
          All
        </button>
        <button type="button" className="camp-link" disabled={counted === 0} onClick={() => set(names)}>
          None
        </button>
      </div>
      <p className="meta analytics-rule-menu-note">A rule left out counts in no figure, and does not make a scenario invalid.</p>
      <ul className="analytics-rule-options">
        {rules.map((rule) => (
          <li key={rule.name}>
            <label title={rule.name}>
              <input type="checkbox" checked={!out.has(rule.name)} onChange={(event) => set(event.target.checked ? here.filter((name) => name !== rule.name) : [...here, rule.name])} />
              <span className="analytics-rule-name">{shortRuleName(rule.name)}</span>
              <span className="meta analytics-rule-count">{rule.failed === 0 ? "failed by other vessels only" : `failed in ${plural(rule.failed, noun)}`}</span>
            </label>
          </li>
        ))}
      </ul>
    </PopoverMenu>
  );
}

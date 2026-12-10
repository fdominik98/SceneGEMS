import type { CampaignStep } from "../../../domain/cluster/schemas";
import { GROUPINGS, SCENARIO_SCOPES, SUBJECTS, type GroupBy, type RuleSubject, type ScenarioScope } from "./analyticsModel";

/** What the analytics show, remembered for every campaign: a view is `overview`, a step or `rules`. */
export interface AnalyticsChoice {
  view: string;
  groupBy: GroupBy;
  subject: RuleSubject;
  /** The monitor results the rules are of: all of them, or only the valid scenarios (no target ship failed a rule). */
  scenarios: ScenarioScope;
  /** The step whose monitor results the rules are of; null for the last one that has some. */
  ruleStep: CampaignStep | null;
  /** The rules left out of the rule figures, by name without the vessel; the same rules in every campaign. */
  leftOutRules: string[];
}

export const DEFAULT_ANALYTICS_CHOICE: AnalyticsChoice = { view: "overview", groupBy: "vessels", subject: "all", scenarios: "all", ruleStep: null, leftOutRules: [] };

/** A stored choice; what it does not hold, or holds in another shape, takes the default. */
export function readAnalyticsChoice(stored: unknown): AnalyticsChoice {
  const choice = (typeof stored === "object" && stored !== null ? stored : {}) as Partial<AnalyticsChoice>;
  return {
    view: typeof choice.view === "string" ? choice.view : DEFAULT_ANALYTICS_CHOICE.view,
    groupBy: GROUPINGS.find((grouping) => grouping === choice.groupBy) ?? DEFAULT_ANALYTICS_CHOICE.groupBy,
    subject: SUBJECTS.find((subject) => subject === choice.subject) ?? DEFAULT_ANALYTICS_CHOICE.subject,
    scenarios: SCENARIO_SCOPES.find((scope) => scope === choice.scenarios) ?? DEFAULT_ANALYTICS_CHOICE.scenarios,
    ruleStep: typeof choice.ruleStep === "string" ? choice.ruleStep : null,
    leftOutRules: Array.isArray(choice.leftOutRules) ? choice.leftOutRules.filter((rule): rule is string => typeof rule === "string") : [],
  };
}

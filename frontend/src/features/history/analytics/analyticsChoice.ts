import type { CampaignStep } from "../../../domain/cluster/schemas";
import { GROUPINGS, SUBJECTS, type GroupBy, type RuleSubject } from "./analyticsModel";

/** What the analytics show, remembered for every campaign: a view is `overview`, a step or `rules`. */
export interface AnalyticsChoice {
  view: string;
  groupBy: GroupBy;
  subject: RuleSubject;
  /** The step whose monitor results the rules are of; null for the last one that has some. */
  ruleStep: CampaignStep | null;
}

export const DEFAULT_ANALYTICS_CHOICE: AnalyticsChoice = { view: "overview", groupBy: "vessels", subject: "all", ruleStep: null };

/** A stored choice; what it does not hold, or holds in another shape, takes the default. */
export function readAnalyticsChoice(stored: unknown): AnalyticsChoice {
  const choice = (typeof stored === "object" && stored !== null ? stored : {}) as Partial<AnalyticsChoice>;
  return {
    view: typeof choice.view === "string" ? choice.view : DEFAULT_ANALYTICS_CHOICE.view,
    groupBy: GROUPINGS.find((grouping) => grouping === choice.groupBy) ?? DEFAULT_ANALYTICS_CHOICE.groupBy,
    subject: SUBJECTS.find((subject) => subject === choice.subject) ?? DEFAULT_ANALYTICS_CHOICE.subject,
    ruleStep: typeof choice.ruleStep === "string" ? choice.ruleStep : null,
  };
}

import { describe, expect, it } from "vitest";
import { DEFAULT_ANALYTICS_CHOICE, readAnalyticsChoice } from "./analyticsChoice";

describe("the remembered choice of the analytics", () => {
  it("reads what was stored", () => {
    const stored = { view: "rules", groupBy: "encounter", subject: "own_ship", scenarios: "valid", ruleStep: "scene_generation", leftOutRules: ["Rule 16: Early Action"] };
    expect(readAnalyticsChoice(stored)).toEqual(stored);
  });

  it("takes the default for what is missing or of another shape", () => {
    expect(readAnalyticsChoice(undefined)).toEqual(DEFAULT_ANALYTICS_CHOICE);
    expect(readAnalyticsChoice(null)).toEqual(DEFAULT_ANALYTICS_CHOICE);
    expect(readAnalyticsChoice("rules")).toEqual(DEFAULT_ANALYTICS_CHOICE);
    expect(readAnalyticsChoice({ view: 3, groupBy: "size", subject: "nobody", scenarios: "some", ruleStep: 1, leftOutRules: "Rule 16" })).toEqual(DEFAULT_ANALYTICS_CHOICE);
    expect(readAnalyticsChoice({ leftOutRules: ["Rule 16", 3, null] }).leftOutRules).toEqual(["Rule 16"]);
  });
});

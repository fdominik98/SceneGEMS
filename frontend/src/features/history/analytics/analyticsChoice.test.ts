import { describe, expect, it } from "vitest";
import { DEFAULT_ANALYTICS_CHOICE, readAnalyticsChoice } from "./analyticsChoice";

describe("the remembered choice of the analytics", () => {
  it("reads what was stored", () => {
    const stored = { view: "rules", groupBy: "encounter", subject: "own_ship", ruleStep: "scene_generation" };
    expect(readAnalyticsChoice(stored)).toEqual(stored);
  });

  it("takes the default for what is missing or of another shape", () => {
    expect(readAnalyticsChoice(undefined)).toEqual(DEFAULT_ANALYTICS_CHOICE);
    expect(readAnalyticsChoice(null)).toEqual(DEFAULT_ANALYTICS_CHOICE);
    expect(readAnalyticsChoice("rules")).toEqual(DEFAULT_ANALYTICS_CHOICE);
    expect(readAnalyticsChoice({ view: 3, groupBy: "size", subject: "nobody", ruleStep: 1 })).toEqual(DEFAULT_ANALYTICS_CHOICE);
  });
});

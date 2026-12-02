import { describe, expect, it } from "vitest";
import { buildQueryString } from "../../domain/cluster/operatorApi";
import { OUTPUT_PAGE_SIZE } from "./historyModel";
import { OWN_SHIP, ruleCondition, TARGET_SHIP } from "./ruleFilter";
import { DEFAULT_STEP_TASK_QUERY, isDefaultTaskQuery, stepTaskFilters } from "./useHistoryData";

describe("the query of a step's task table", () => {
  it("sends only what narrows or sorts, and the page", () => {
    expect(stepTaskFilters("simulation", DEFAULT_STEP_TASK_QUERY, 2)).toEqual({ step: "simulation", limit: OUTPUT_PAGE_SIZE, offset: 2 * OUTPUT_PAGE_SIZE });
    expect(stepTaskFilters("simulation", DEFAULT_STEP_TASK_QUERY, 3, 50)).toEqual({ step: "simulation", limit: 50, offset: 150 });
  });

  it("sends the rule filter as one JSON parameter, only with conditions", () => {
    const ruleFilter = { match: "any" as const, conditions: [ruleCondition({ vessel: TARGET_SHIP }), ruleCondition({ vessel: OWN_SHIP, outcome: "not_failed" as const, rules: ["Rule 16: Give-Way"] })] };
    const filters = stepTaskFilters("simulation", { ...DEFAULT_STEP_TASK_QUERY, ruleFilter }, 0);
    expect(JSON.parse(filters.rule_filter as string)).toEqual({
      match: "any",
      conditions: [
        { vessel: "target_ship", outcome: "failed", scope: "any", rules: [] },
        { vessel: "own_ship", outcome: "not_failed", scope: "any", rules: ["Rule 16: Give-Way"] },
      ],
    });
    expect(new URLSearchParams(buildQueryString(filters)).get("rule_filter")).toBe(filters.rule_filter);
    expect(stepTaskFilters("simulation", { ...DEFAULT_STEP_TASK_QUERY, ruleFilter: { match: "any", conditions: [] } }, 0)).not.toHaveProperty("rule_filter");
  });

  it("counts the rule filter only with conditions", () => {
    expect(isDefaultTaskQuery(DEFAULT_STEP_TASK_QUERY)).toBe(true);
    expect(isDefaultTaskQuery({ ...DEFAULT_STEP_TASK_QUERY, ruleFilter: { match: "any", conditions: [] } })).toBe(true);
    expect(isDefaultTaskQuery({ ...DEFAULT_STEP_TASK_QUERY, ruleFilter: { match: "all", conditions: [ruleCondition()] } })).toBe(false);
  });
});

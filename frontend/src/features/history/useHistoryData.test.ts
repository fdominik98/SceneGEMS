import { describe, expect, it } from "vitest";
import { buildQueryString } from "../../domain/cluster/operatorApi";
import { OUTPUT_PAGE_SIZE } from "./historyModel";
import { DEFAULT_STEP_TASK_QUERY, isDefaultTaskQuery, stepTaskFilters, toggleFailedRule } from "./useHistoryData";

describe("the query of a step's task table", () => {
  it("sends only what narrows or sorts, and the page", () => {
    expect(stepTaskFilters("simulation", DEFAULT_STEP_TASK_QUERY, 2)).toEqual({ step: "simulation", limit: OUTPUT_PAGE_SIZE, offset: 2 * OUTPUT_PAGE_SIZE });
  });

  it("sends each failed rule as its own parameter, and the match only for any of several", () => {
    const one = { ...DEFAULT_STEP_TASK_QUERY, failedRules: ["Rule 16: Give-Way (ts1)"], ruleMatch: "any" as const };
    expect(stepTaskFilters("trajectory_generation", one, 0)).toMatchObject({ failed_rule: ["Rule 16: Give-Way (ts1)"] });
    expect(stepTaskFilters("trajectory_generation", one, 0)).not.toHaveProperty("failed_rule_match");
    const every = { ...DEFAULT_STEP_TASK_QUERY, failedRules: ["rule_8", "rule_13"] };
    expect(stepTaskFilters("simulation", every, 0)).not.toHaveProperty("failed_rule_match");
    const any = { ...every, ruleMatch: "any" as const };
    expect(buildQueryString(stepTaskFilters("simulation", any, 0))).toBe(`?step=simulation&failed_rule=rule_8&failed_rule=rule_13&failed_rule_match=any&limit=${OUTPUT_PAGE_SIZE}&offset=0`);
  });

  it("counts the rules as a filter and the match only with rules ticked", () => {
    expect(isDefaultTaskQuery(DEFAULT_STEP_TASK_QUERY)).toBe(true);
    expect(isDefaultTaskQuery({ ...DEFAULT_STEP_TASK_QUERY, ruleMatch: "any" })).toBe(true);
    expect(isDefaultTaskQuery({ ...DEFAULT_STEP_TASK_QUERY, failedRules: ["rule_8"] })).toBe(false);
  });

  it("ticks a rule at the end of the list, and unticks it where it is", () => {
    const ticked = toggleFailedRule(toggleFailedRule(DEFAULT_STEP_TASK_QUERY, "rule_8"), "rule_13");
    expect(ticked.failedRules).toEqual(["rule_8", "rule_13"]);
    expect(toggleFailedRule(ticked, "rule_8").failedRules).toEqual(["rule_13"]);
    expect(DEFAULT_STEP_TASK_QUERY.failedRules).toEqual([]);
  });
});

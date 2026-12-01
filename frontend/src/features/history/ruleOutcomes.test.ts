import { describe, expect, it } from "vitest";
import { ruleOutcomeRows, splitFailedRule } from "./ruleOutcomes";

describe("rule outcomes", () => {
  it("reads relation, rule and outcome times, failed rules first", () => {
    const rows = ruleOutcomeRows({
      "0->1": {
        "Rule 8: Passing at a Safe Distance": { passed: 0 },
        "Rule 16: Give-Way": { passed: 0, failed: 31.5 },
      },
      "0->2": { "Rule 17: Stand-On": { failed: 12 } },
    });
    expect(rows.map((row) => [row.relation, row.rule, row.outcome, row.failedAt, row.passedAt])).toEqual([
      ["0->1", "Rule 16: Give-Way", "failed", 31.5, 0],
      ["0->2", "Rule 17: Stand-On", "failed", 12, null],
      ["0->1", "Rule 8: Passing at a Safe Distance", "passed", null, 0],
    ]);
  });

  it("keeps a rule with no decided outcome and skips what is not an outcome map", () => {
    const rows = ruleOutcomeRows({ "0->1": { "Rule 8": {} }, odd: "failed", list: [1, 2] });
    expect(rows).toEqual([{ relation: "0->1", rule: "Rule 8", outcome: "undecided", failedAt: null, passedAt: null }]);
    expect(ruleOutcomeRows({})).toEqual([]);
  });
});

describe("failed rule text", () => {
  it("splits the relation from a rule name that holds a colon", () => {
    expect(splitFailedRule("os - ts1: Rule 16: Give-Way Vessel Takes Early and Substantial Action (os)")).toEqual({
      relation: "os - ts1",
      rule: "Rule 16: Give-Way Vessel Takes Early and Substantial Action (os)",
    });
    expect(splitFailedRule("os - ts1: Rule 8: Passing at a Safe Distance (os - ts1)")).toEqual({
      relation: "os - ts1",
      rule: "Rule 8: Passing at a Safe Distance (os - ts1)",
    });
    expect(splitFailedRule("0->1: Rule 16: Give-Way Vessel")).toEqual({ relation: "0->1", rule: "Rule 16: Give-Way Vessel" });
  });

  it("splits a rule whose number names a COLREGS paragraph", () => {
    expect(splitFailedRule("os - ts1: Rule 8(d): Passing at a Safe Distance (os - ts1)")).toEqual({
      relation: "os - ts1",
      rule: "Rule 8(d): Passing at a Safe Distance (os - ts1)",
    });
    expect(splitFailedRule("os - os: Rule 8(c): No New Situation While Manoeuvring (os)")).toEqual({
      relation: "os - os",
      rule: "Rule 8(c): No New Situation While Manoeuvring (os)",
    });
    expect(splitFailedRule("Rule 17(a)(i): Stand-On Vessel Keeps Course and Speed (ts1)")).toEqual({
      relation: null,
      rule: "Rule 17(a)(i): Stand-On Vessel Keeps Course and Speed (ts1)",
    });
  });

  it("leaves a text without a relation alone, also when a rule name holds a dash", () => {
    expect(splitFailedRule("rule_8")).toEqual({ relation: null, rule: "rule_8" });
    expect(splitFailedRule("Rule 8: Passing")).toEqual({ relation: null, rule: "Rule 8: Passing" });
    expect(splitFailedRule("Rule 17 - Stand-On: keeps course")).toEqual({ relation: null, rule: "Rule 17 - Stand-On: keeps course" });
    expect(splitFailedRule("Rule 8: Passing at a Safe Distance (os - ts1)")).toEqual({ relation: null, rule: "Rule 8: Passing at a Safe Distance (os - ts1)" });
  });
});

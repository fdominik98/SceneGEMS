import { describe, expect, it } from "vitest";
import type { Findings, RuleFilter } from "../../domain/cluster/historyApi";
import {
  ANY_VESSEL,
  chipCondition,
  conditionText,
  entryCounts,
  failedRuleEntry,
  failedRulePicked,
  failuresText,
  hasChipCondition,
  meetsRuleFilter,
  NO_RULE_FILTER,
  OWN_SHIP,
  RULE_FILTER_PRESETS,
  ruleChoices,
  ruleCondition,
  ruleFilterButtonLabel,
  ruleFilterIgnored,
  ruleFilterText,
  ruleName,
  sameRuleFilter,
  TARGET_SHIP,
  toggleChipCondition,
  vesselChoices,
} from "./ruleFilter";

const GIVE_WAY = "Rule 16: Give-Way Vessel Takes Early and Substantial Action";
const SAFE = "Rule 8(d): Passing at a Safe Distance";
const COURSE = "Rule 8(b): Readily Apparent Course Change";

function finding(rule: string, count: number, scope: "pair" | "maneuver" | null = null): Findings["failed_rules"][number] {
  return { rule, count, first_failure_time_s: { min: null, median: null }, scope };
}

function filter(...conditions: Parameters<typeof ruleCondition>[0][]): RuleFilter {
  return { match: "all", conditions: conditions.map(ruleCondition) };
}

describe("a verdict's entry as the rule filter reads it", () => {
  it("reads the scope from the relation and the vessels from the brackets, both of a pair for a rule of the encounter", () => {
    expect(failedRuleEntry(`os - ts1: ${GIVE_WAY} (ts1)`)).toEqual({ name: GIVE_WAY, scope: "pair", vessels: ["ts1"] });
    expect(failedRuleEntry(`os - os: ${COURSE} (os)`)).toEqual({ name: COURSE, scope: "maneuver", vessels: ["os"] });
    expect(failedRuleEntry(`os - ts2: ${SAFE} (os - ts2)`)).toEqual({ name: SAFE, scope: "pair", vessels: ["os", "ts2"] });
    expect(failedRuleEntry("OS_0 - TS_1: rule_13")).toEqual({ name: "rule_13", scope: "pair", vessels: ["OS_0", "TS_1"] });
    expect(failedRuleEntry("rule_2")).toEqual({ name: "rule_2", scope: null, vessels: [] });
    expect(ruleName("Rule 17(a)(i): Stand-On Vessel Keeps Course and Speed (os)")).toBe("Rule 17(a)(i): Stand-On Vessel Keeps Course and Speed");
  });

  it("counts an entry for a condition by scope, rule name and vessel, the own ship and target ships by name", () => {
    const giveWay = failedRuleEntry(`os - ts1: ${GIVE_WAY} (ts1)`);
    expect(entryCounts(giveWay, ruleCondition({ vessel: TARGET_SHIP, scope: "pair", rules: [GIVE_WAY] }))).toBe(true);
    expect(entryCounts(giveWay, ruleCondition({ vessel: OWN_SHIP }))).toBe(false);
    expect(entryCounts(giveWay, ruleCondition({ scope: "maneuver" }))).toBe(false);
    expect(entryCounts(giveWay, ruleCondition({ rules: [`${GIVE_WAY} (ts1)`] }))).toBe(false);
    expect(entryCounts(failedRuleEntry("OS_0 - TS_1: rule_13"), ruleCondition({ vessel: OWN_SHIP }))).toBe(true);
    expect(entryCounts(failedRuleEntry("rule_2"), ruleCondition({ vessel: "ts1" }))).toBe(false);
    expect(entryCounts(failedRuleEntry("rule_2"), ruleCondition())).toBe(true);
  });
});

describe("what a page of tasks says about the filter", () => {
  const onlyTargets = filter({ vessel: TARGET_SHIP }, { vessel: OWN_SHIP, outcome: "not_failed" });

  it("tells whether a verdict meets the filter, and not known for a passed condition without a failure", () => {
    const failed = (...rules: string[]) => ({ state: "failed" as const, failed_rules: rules });
    expect(meetsRuleFilter(failed(`os - ts1: ${GIVE_WAY} (ts1)`), onlyTargets)).toBe(true);
    expect(meetsRuleFilter(failed(`os - ts1: ${GIVE_WAY} (ts1)`, `os - os: ${COURSE} (os)`), onlyTargets)).toBe(false);
    expect(meetsRuleFilter({ state: "passed", failed_rules: [] }, onlyTargets)).toBe(false);
    expect(meetsRuleFilter({ state: "passed", failed_rules: [] }, { ...onlyTargets, match: "any" })).toBe(true);
    expect(meetsRuleFilter({ state: "passed", failed_rules: [] }, filter({ vessel: OWN_SHIP, outcome: "passed" }))).toBeNull();
    expect(meetsRuleFilter(failed(`os - os: ${COURSE} (os)`), filter({ vessel: OWN_SHIP, outcome: "passed" }))).toBe(false);
    expect(meetsRuleFilter({ state: "unmonitored", failed_rules: [] }, filter({ outcome: "not_failed" }))).toBe(false);
    expect(meetsRuleFilter(null, filter({ outcome: "not_failed" }))).toBe(false);
  });

  it("tells a page the control node narrowed from one it did not", () => {
    const rows = [{ verdict: { state: "failed" as const, failed_rules: [`os - ts1: ${GIVE_WAY} (ts1)`] } }];
    expect(ruleFilterIgnored(rows, onlyTargets)).toBe(false);
    expect(ruleFilterIgnored(rows, filter({ vessel: OWN_SHIP }))).toBe(true);
    expect(ruleFilterIgnored([...rows, { verdict: null }], onlyTargets)).toBe(true);
    expect(ruleFilterIgnored([{ verdict: { state: "passed" as const, failed_rules: [] } }], filter({ outcome: "passed" }))).toBe(false);
    expect(ruleFilterIgnored([{ verdict: null }], NO_RULE_FILTER)).toBe(false);
  });

  it("picks out the failed rules a failed condition looks for", () => {
    expect(failedRulePicked(onlyTargets, `os - ts1: ${GIVE_WAY} (ts1)`)).toBe(true);
    expect(failedRulePicked(onlyTargets, `os - os: ${COURSE} (os)`)).toBe(false);
    expect(failedRulePicked(filter({ vessel: OWN_SHIP, outcome: "not_failed" }), `os - os: ${COURSE} (os)`)).toBe(false);
  });
});

describe("quick picks and chips", () => {
  it("has quick picks for each side and each kind of rule, and knows a filter that equals one", () => {
    const labels = RULE_FILTER_PRESETS.map((preset) => preset.label);
    expect(labels).toEqual(expect.arrayContaining(["The own ship failed", "A target ship failed", "The own ship did not fail", "Only target ships failed", "A pairwise rule failed", "A maneuvering rule failed"]));
    const onlyTargets = RULE_FILTER_PRESETS.find((preset) => preset.label === "Only target ships failed")?.filter as RuleFilter;
    expect(sameRuleFilter(onlyTargets, filter({ vessel: OWN_SHIP, outcome: "not_failed" }, { vessel: TARGET_SHIP }))).toBe(true);
    expect(sameRuleFilter(onlyTargets, { ...onlyTargets, match: "any" })).toBe(false);
    expect(sameRuleFilter(filter({ rules: ["a", "b"] }), filter({ rules: ["b", "a"] }))).toBe(true);
    expect(sameRuleFilter(filter({}), { match: "any", conditions: [ruleCondition()] })).toBe(true);
  });

  it("turns a chip into its vessel failing the rule, any vessel for a rule of a pair, and toggles it", () => {
    expect(chipCondition(`${GIVE_WAY} (ts1)`)).toEqual(ruleCondition({ vessel: "ts1", rules: [GIVE_WAY] }));
    expect(chipCondition(`${SAFE} (os - ts1)`)).toEqual(ruleCondition({ vessel: ANY_VESSEL, rules: [SAFE] }));
    expect(chipCondition("rule_15")).toEqual(ruleCondition({ rules: ["rule_15"] }));
    const once = toggleChipCondition(NO_RULE_FILTER, `${GIVE_WAY} (ts1)`);
    expect(once.conditions).toHaveLength(1);
    expect(hasChipCondition(once, `${GIVE_WAY} (ts1)`)).toBe(true);
    expect(hasChipCondition(once, `${GIVE_WAY} (os)`)).toBe(false);
    expect(toggleChipCondition(once, `${GIVE_WAY} (ts1)`).conditions).toEqual([]);
  });
});

describe("the filter in words", () => {
  it("says each condition as a phrase", () => {
    expect(conditionText(ruleCondition({ vessel: OWN_SHIP }))).toBe("the own ship failed a rule");
    expect(conditionText(ruleCondition({ vessel: TARGET_SHIP, scope: "pair" }))).toBe("a target ship failed a pairwise rule");
    expect(conditionText(ruleCondition({ vessel: OWN_SHIP, outcome: "not_failed", scope: "maneuver" }))).toBe("the own ship did not fail any maneuvering rule");
    expect(conditionText(ruleCondition({ vessel: TARGET_SHIP, outcome: "not_failed" }))).toBe("no target ship failed any rule");
    expect(conditionText(ruleCondition({ outcome: "not_failed", rules: ["a", "b"] }))).toBe("no vessel failed any of 2 rules");
    expect(conditionText(ruleCondition({ vessel: "ts2", rules: ["a", "b", "c"] }))).toBe("ts2 failed one of 3 rules");
    expect(conditionText(ruleCondition({ vessel: OWN_SHIP, outcome: "passed", rules: [GIVE_WAY] }))).toBe(`the own ship passed ${GIVE_WAY}`);
    expect(conditionText(ruleCondition({ vessel: TARGET_SHIP, outcome: "passed", scope: "pair" }))).toBe("the target ships passed their pairwise rules");
    expect(conditionText(ruleCondition({ vessel: OWN_SHIP, outcome: "passed" }))).toBe("the own ship passed its rules");
  });

  it("joins the conditions by and or or, and counts them on the button", () => {
    const both = filter({ vessel: TARGET_SHIP }, { vessel: OWN_SHIP, outcome: "not_failed" });
    expect(ruleFilterText(both)).toBe("a target ship failed a rule and the own ship did not fail any rule");
    expect(ruleFilterText({ ...both, match: "any" })).toBe("a target ship failed a rule or the own ship did not fail any rule");
    expect(ruleFilterButtonLabel(NO_RULE_FILTER)).toBe("Rule filter");
    expect(ruleFilterButtonLabel(both)).toBe("Rule filter (2)");
  });
});

describe("the rules and vessels to choose from", () => {
  const failed = [
    finding(`${GIVE_WAY} (os)`, 4, "pair"),
    finding(`${COURSE} (os)`, 9, "maneuver"),
    finding(`${GIVE_WAY} (ts1)`, 7, "pair"),
    finding(`${SAFE} (os - ts2)`, 1, "pair"),
    finding("rule_15", 2),
  ];

  it("lists each rule once over every vessel, pairwise rules first, then maneuvering and other rules, by failures", () => {
    const choices = ruleChoices(failed, [GIVE_WAY, "rule_99"]);
    expect(choices.map((choice) => [choice.name, choice.scope])).toEqual([
      [GIVE_WAY, "pair"],
      [SAFE, "pair"],
      [COURSE, "maneuver"],
      ["rule_15", null],
      ["rule_99", null],
    ]);
    expect(failuresText(choices[0])).toBe("ts1 7, os 4");
    expect(failuresText(choices[1])).toBe("os - ts2 1");
    expect(failuresText(choices[3])).toBe("2");
    expect(choices[4].failures).toEqual([]);
    expect(ruleChoices([], [])).toEqual([]);
  });

  it("names the vessels besides the own ship, in numeric order, with those the conditions name", () => {
    const more = [...failed, finding(`${GIVE_WAY} (ts10)`, 1, "pair"), finding("rule_3 (OS_0)", 1)];
    expect(vesselChoices(more)).toEqual(["ts1", "ts2", "ts10"]);
    expect(vesselChoices([], filter({ vessel: "ts4" }, { vessel: OWN_SHIP }))).toEqual(["ts4"]);
  });
});

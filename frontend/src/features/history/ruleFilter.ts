import type { Findings, OutputVerdict, RuleFilter, RuleFilterCondition } from "../../domain/cluster/historyApi";

/**
 * The rule filter of a step's tasks: conditions on the outcome of rules by vessel and kind of rule, which the control
 * node applies (`task_output_query.py`). This module reads a verdict's failed rules the way the control node does, so
 * the table can show which failed rules a filter picked out and notice a control node that ignored the filter.
 */

export const OWN_SHIP = "own_ship";
export const TARGET_SHIP = "target_ship";
export const ANY_VESSEL = "any";
export const NO_RULE_FILTER: RuleFilter = { match: "all", conditions: [] };

export type RuleScope = RuleFilterCondition["scope"];
export type RuleOutcomeChoice = RuleFilterCondition["outcome"];

/** The end of a rule's text: the vessel it constrains, "(ts1)", or for a rule of the encounter as a whole its pair, "(os - ts1)". */
const RULE_SUBJECT = / \(([^()]*)\)$/;
const RELATION_SEPARATOR = " - ";
/** The own ship is "os" ("OS_0" in verdicts before 2026-11-09), a target ship "ts<n>" ("TS_<n>"). */
const OWN_SHIP_NAME = /^(os|OS_\d+)$/;
const TARGET_SHIP_NAME = /^(ts\d+|TS_\d+)$/;

export function ruleCondition(change: Partial<RuleFilterCondition> = {}): RuleFilterCondition {
  return { vessel: ANY_VESSEL, outcome: "failed", scope: "any", rules: [], ...change };
}

/** A rule's name without the vessel in brackets: "Rule 16: Give-Way Vessel Takes Early and Substantial Action". */
export function ruleName(rule: string): string {
  return rule.replace(RULE_SUBJECT, "");
}

/** What a rule's text names in brackets at its end, a vessel or a pair; null without brackets. */
export function ruleSubject(rule: string): string | null {
  return RULE_SUBJECT.exec(rule)?.[1] ?? null;
}

export function isOwnShip(vessel: string): boolean {
  return OWN_SHIP_NAME.test(vessel);
}

/** One entry of a verdict as the rule filter reads it. */
export interface RuleEntry {
  name: string;
  /** "pair" under a relation of two vessels, "maneuver" under a vessel's self relation ("os - os"), null without a relation. */
  scope: "pair" | "maneuver" | null;
  /** The vessels it counts for: the one in brackets, or both of its pair for a rule of the encounter as a whole. */
  vessels: string[];
}

/** A failed rule of a verdict, "<relation>: <rule>" (all of it the rule without a separator). */
export function failedRuleEntry(text: string): RuleEntry {
  const at = text.indexOf(": ");
  const relation = at >= 0 ? text.slice(0, at) : null;
  const rule = at >= 0 ? text.slice(at + 2) : text;
  const [first = "", second = ""] = relation === null ? [] : relation.split(RELATION_SEPARATOR);
  const subject = ruleSubject(rule);
  const oneVessel = subject !== null && !subject.includes(RELATION_SEPARATOR);
  return {
    name: ruleName(rule),
    scope: relation === null || second === "" ? null : first === second ? "maneuver" : "pair",
    vessels: oneVessel ? [subject] : [first, second].filter((vessel) => vessel !== ""),
  };
}

function isVessel(name: string, vessel: string): boolean {
  if (vessel === OWN_SHIP) {
    return OWN_SHIP_NAME.test(name);
  }
  if (vessel === TARGET_SHIP) {
    return TARGET_SHIP_NAME.test(name);
  }
  return name === vessel;
}

/** Whether the entry counts for the condition: its scope, one of its rules (any without rules) and its vessel. */
export function entryCounts(entry: RuleEntry, condition: RuleFilterCondition): boolean {
  return (
    (condition.scope === "any" || entry.scope === condition.scope) &&
    (condition.rules.length === 0 || condition.rules.includes(entry.name)) &&
    (condition.vessel === ANY_VESSEL || entry.vessels.some((name) => isVessel(name, condition.vessel)))
  );
}

/** Whether a failed rule of a verdict is one a "failed" condition of the filter looks for. */
export function failedRulePicked(filter: RuleFilter, text: string): boolean {
  const entry = failedRuleEntry(text);
  return filter.conditions.some((condition) => condition.outcome === "failed" && entryCounts(entry, condition));
}

/**
 * Whether a verdict meets the filter, as far as its failed rules tell: a "passed" condition also needs a rule the
 * monitor judged, which only the rule outcomes hold, so without a failure it gives null (not known here).
 */
export function meetsRuleFilter(verdict: Pick<OutputVerdict, "state" | "failed_rules"> | null, filter: RuleFilter): boolean | null {
  if (verdict === null || (verdict.state !== "passed" && verdict.state !== "failed")) {
    return false;
  }
  const entries = verdict.failed_rules.map(failedRuleEntry);
  const met = filter.conditions.map((condition): boolean | null => {
    const failed = entries.some((entry) => entryCounts(entry, condition));
    if (condition.outcome === "failed") {
      return failed;
    }
    return failed ? false : condition.outcome === "not_failed" ? true : null;
  });
  if (filter.match === "any") {
    return met.some((value) => value === true) ? true : met.every((value) => value === false) ? false : null;
  }
  return met.some((value) => value === false) ? false : met.every((value) => value === true) ? true : null;
}

/** Whether the rows show that the control node did not narrow them by the filter (one from before it ignores it). */
export function ruleFilterIgnored(rows: readonly { verdict: Pick<OutputVerdict, "state" | "failed_rules"> | null }[], filter: RuleFilter): boolean {
  return filter.conditions.length > 0 && rows.some((row) => meetsRuleFilter(row.verdict, filter) === false);
}

// Quick picks

export interface RuleFilterPreset {
  label: string;
  filter: RuleFilter;
}

function conditions(...listed: Partial<RuleFilterCondition>[]): RuleFilter {
  return { match: "all", conditions: listed.map(ruleCondition) };
}

/** The filters most asked for, grouped by vessel and by kind of rule. */
export const RULE_FILTER_PRESETS: readonly RuleFilterPreset[] = [
  { label: "The own ship failed", filter: conditions({ vessel: OWN_SHIP }) },
  { label: "A target ship failed", filter: conditions({ vessel: TARGET_SHIP }) },
  { label: "The own ship did not fail", filter: conditions({ vessel: OWN_SHIP, outcome: "not_failed" }) },
  { label: "Only target ships failed", filter: conditions({ vessel: TARGET_SHIP }, { vessel: OWN_SHIP, outcome: "not_failed" }) },
  { label: "Only the own ship failed", filter: conditions({ vessel: OWN_SHIP }, { vessel: TARGET_SHIP, outcome: "not_failed" }) },
  { label: "A pairwise rule failed", filter: conditions({ scope: "pair" }) },
  { label: "A maneuvering rule failed", filter: conditions({ scope: "maneuver" }) },
  { label: "The own ship's maneuvering failed", filter: conditions({ vessel: OWN_SHIP, scope: "maneuver" }) },
];

function sameCondition(a: RuleFilterCondition, b: RuleFilterCondition): boolean {
  return a.vessel === b.vessel && a.outcome === b.outcome && a.scope === b.scope && a.rules.length === b.rules.length && a.rules.every((rule) => b.rules.includes(rule));
}

/** Whether two filters ask for the same: the same conditions in any order, and the same match when there are several. */
export function sameRuleFilter(a: RuleFilter, b: RuleFilter): boolean {
  return (
    a.conditions.length === b.conditions.length &&
    (a.conditions.length < 2 || a.match === b.match) &&
    a.conditions.every((condition) => b.conditions.some((other) => sameCondition(condition, other)))
  );
}

// A failed rule's chip in the findings

/** The condition of a findings chip: the vessel in brackets (any vessel for a rule of a pair) failed the rule. */
export function chipCondition(rule: string): RuleFilterCondition {
  const subject = ruleSubject(rule);
  return ruleCondition({ vessel: subject !== null && !subject.includes(RELATION_SEPARATOR) ? subject : ANY_VESSEL, rules: [ruleName(rule)] });
}

export function hasChipCondition(filter: RuleFilter, rule: string): boolean {
  const condition = chipCondition(rule);
  return filter.conditions.some((other) => sameCondition(other, condition));
}

/** The filter with the chip's condition added, or taken out when it is in. */
export function toggleChipCondition(filter: RuleFilter, rule: string): RuleFilter {
  const condition = chipCondition(rule);
  const kept = filter.conditions.filter((other) => !sameCondition(other, condition));
  return { ...filter, conditions: kept.length < filter.conditions.length ? kept : [...filter.conditions, condition] };
}

// What the filter says, in words

function vesselName(vessel: string): string {
  return vessel === OWN_SHIP ? "the own ship" : vessel === TARGET_SHIP ? "a target ship" : vessel === ANY_VESSEL ? "a vessel" : vessel;
}

/** The rules of a condition after a verb: "a rule", "any pairwise rule", "their maneuvering rules", "one of 3 rules". */
function rulesText(condition: RuleFilterCondition, quantifier: "a" | "any" | "its" | "their"): string {
  if (condition.rules.length === 1) {
    return condition.rules[0];
  }
  const owned = quantifier === "its" || quantifier === "their";
  if (condition.rules.length > 1) {
    return owned ? `the ${condition.rules.length} chosen rules` : `${quantifier === "a" ? "one" : "any"} of ${condition.rules.length} rules`;
  }
  const kind = condition.scope === "pair" ? "pairwise rule" : condition.scope === "maneuver" ? "maneuvering rule" : "rule";
  return owned ? `${quantifier} ${kind}s` : `${quantifier} ${kind}`;
}

/** A condition as a phrase: "the own ship failed a pairwise rule", "no target ship failed any rule", "ts2 passed Rule 16: ...". */
export function conditionText(condition: RuleFilterCondition): string {
  const { vessel, outcome } = condition;
  if (outcome === "failed") {
    return `${vesselName(vessel)} failed ${rulesText(condition, "a")}`;
  }
  if (outcome === "not_failed") {
    const who = vessel === TARGET_SHIP ? "no target ship" : vessel === ANY_VESSEL ? "no vessel" : vesselName(vessel);
    const verb = vessel === TARGET_SHIP || vessel === ANY_VESSEL ? "failed" : "did not fail";
    return `${who} ${verb} ${rulesText(condition, "any")}`;
  }
  const several = vessel === TARGET_SHIP || vessel === ANY_VESSEL;
  const who = vessel === TARGET_SHIP ? "the target ships" : vessel === ANY_VESSEL ? "the vessels" : vesselName(vessel);
  return `${who} passed ${rulesText(condition, several ? "their" : "its")}`;
}

/** The whole filter as a phrase, its conditions joined by "and" or "or". */
export function ruleFilterText(filter: RuleFilter): string {
  return filter.conditions.map(conditionText).join(filter.match === "any" ? " or " : " and ");
}

/** The text of the button that opens the filter. */
export function ruleFilterButtonLabel(filter: RuleFilter): string {
  return filter.conditions.length === 0 ? "Rule filter" : `Rule filter (${filter.conditions.length})`;
}

// The rules and vessels to choose from

export interface RuleChoice {
  name: string;
  scope: "pair" | "maneuver" | null;
  /** In how many tasks of the step it failed, per vessel in brackets (or pair; "" for none), most first. */
  failures: { vessel: string; count: number }[];
}

const SCOPE_ORDER = { pair: 0, maneuver: 1, none: 2 };

function compareVessels(a: string, b: string): number {
  return Number(isOwnShip(b)) - Number(isOwnShip(a)) || a.localeCompare(b, undefined, { numeric: true });
}

/**
 * The rules to pick from: each rule the step's findings say failed, once over every vessel, pairwise rules first, then
 * maneuvering rules and rules of no known kind, each by its failures (most first); then chosen rules they do not list.
 */
export function ruleChoices(failed: Findings["failed_rules"], chosen: readonly string[] = []): RuleChoice[] {
  const byName = new Map<string, RuleChoice>();
  for (const finding of failed) {
    const name = ruleName(finding.rule);
    const choice = byName.get(name) ?? { name, scope: null, failures: [] };
    choice.scope = choice.scope ?? finding.scope ?? null;
    choice.failures.push({ vessel: ruleSubject(finding.rule) ?? "", count: finding.count });
    byName.set(name, choice);
  }
  const total = (choice: RuleChoice) => choice.failures.reduce((sum, failure) => sum + failure.count, 0);
  const listed = [...byName.values()]
    .map((choice) => ({ ...choice, failures: [...choice.failures].sort((a, b) => b.count - a.count || compareVessels(a.vessel, b.vessel)) }))
    .sort((a, b) => SCOPE_ORDER[a.scope ?? "none"] - SCOPE_ORDER[b.scope ?? "none"] || total(b) - total(a) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const extra = [...new Set(chosen)].filter((name) => !byName.has(name)).map((name): RuleChoice => ({ name, scope: null, failures: [] }));
  return [...listed, ...extra];
}

/** How a choice's failures read: "os 12, ts1 3"; a rule of a pair names the pair. */
export function failuresText(choice: RuleChoice): string {
  return choice.failures.map(({ vessel, count }) => (vessel === "" ? String(count) : `${vessel} ${count}`)).join(", ");
}

/** The vessels to name one by one: those the findings' failed rules name besides the own ship, and those the conditions name. */
export function vesselChoices(failed: Findings["failed_rules"], filter: RuleFilter = NO_RULE_FILTER): string[] {
  const names = new Set<string>();
  for (const finding of failed) {
    const subject = ruleSubject(finding.rule);
    for (const vessel of subject === null ? [] : subject.split(RELATION_SEPARATOR)) {
      names.add(vessel);
    }
  }
  for (const condition of filter.conditions) {
    if (condition.vessel !== OWN_SHIP && condition.vessel !== TARGET_SHIP && condition.vessel !== ANY_VESSEL) {
      names.add(condition.vessel);
    }
  }
  return [...names].filter((name) => name !== "" && !isOwnShip(name)).sort(compareVessels);
}

/**
 * A verdict's `rule_outcomes` as the monitor summarizes it (`subsystems/monitoring/rule_outcomes.py`):
 * relation, then rule, then outcome (`passed` or `failed`) to the first timestamp it held. A rule
 * that failed stays failed, even when it passed earlier.
 */

export interface RuleOutcomeRow {
  relation: string;
  rule: string;
  outcome: "failed" | "passed" | "undecided";
  /** Seconds of the first failure, when it failed. */
  failedAt: number | null;
  /** Seconds of the first pass, when it passed. */
  passedAt: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function seconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Rows of the outcomes, failed rules first, then by relation and rule. */
export function ruleOutcomeRows(outcomes: Record<string, unknown>): RuleOutcomeRow[] {
  const rows: RuleOutcomeRow[] = [];
  for (const [relation, rules] of Object.entries(outcomes)) {
    if (!isRecord(rules)) {
      continue;
    }
    for (const [rule, byOutcome] of Object.entries(rules)) {
      const failedAt = isRecord(byOutcome) ? seconds(byOutcome.failed) : null;
      const passedAt = isRecord(byOutcome) ? seconds(byOutcome.passed) : null;
      rows.push({
        relation,
        rule,
        outcome: failedAt !== null ? "failed" : passedAt !== null ? "passed" : "undecided",
        failedAt,
        passedAt,
      });
    }
  }
  const order = { failed: 0, undecided: 1, passed: 2 };
  return rows.sort((a, b) => order[a.outcome] - order[b.outcome] || a.relation.localeCompare(b.relation) || a.rule.localeCompare(b.rule));
}

/** A relation reads `os - ts1` (the backend; `OS_0 - TS_1` in older verdicts) or `0->1`; a rule such as "Rule 16" or "Rule 17 - Stand-On" is not one. */
const RELATION_TEXT = /^(?!Rule\b|Suggestion\b)[^:]+?(?: - |->)[^:]+$/;

/** A verdict's failed rule text is `<relation>: <rule>`; the rule name itself can hold a colon, so it splits on the first `: ` after a relation. */
export function splitFailedRule(text: string): { relation: string | null; rule: string } {
  const at = text.indexOf(": ");
  if (at <= 0 || !RELATION_TEXT.test(text.slice(0, at))) {
    return { relation: null, rule: text };
  }
  return { relation: text.slice(0, at), rule: text.slice(at + 2) };
}

/**
 * The rule a failed rule text names as the control node counts it in a step's findings and narrows the step's tasks by
 * it: the text after the first `: `, all of it without one. The verdicts the control node writes always start with the
 * relation, so this is `splitFailedRule`'s rule for them.
 */
export function failedRuleName(text: string): string {
  const at = text.indexOf(": ");
  return at < 0 ? text : text.slice(at + 2);
}

/** Whether a verdict's failed rules hold every chosen rule ("all") or one of them ("any"), on any vessel pair. */
export function failsChosenRules(failedRules: readonly string[], chosen: readonly string[], match: "all" | "any"): boolean {
  const failed = new Set(failedRules.map(failedRuleName));
  return match === "any" ? chosen.some((rule) => failed.has(rule)) : chosen.every((rule) => failed.has(rule));
}

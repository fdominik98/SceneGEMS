/**
 * The `edge_case_generation` section of a campaign config, present only when the campaign runs
 * the step (then first in its `steps`, with no `scope` and no `input`: the FECs come from the
 * edge case generation). Format 4 lists independent scopes and the replicas of each; formats before it (which
 * the workbench writes) have one scope. The control node validates the section; these are its
 * defaults and its shape.
 */

/** At most this many FECs unless the config says otherwise; null in the config means every FEC. */
export const DEFAULT_MAX_FECS = 1000;
export const DEFAULT_EDGE_CASE_GENERATION_TIMEOUT_S = 600;

export type EdgeCaseGenerationFailureBudget = number | "unlimited";

export interface EdgeCasesSection {
  /** The metamodel and the well-formedness constraints (the first part of a FEC specification). */
  specification: string;
  /** The one scope; of a section that lists several (`scopes`), the first. */
  scope: string;
  /** Format 4: the independent scopes. */
  scopes?: string[];
  /** Format 4: how often each scope is generated. */
  replicas?: number;
  max_fecs?: number | null;
  timeout_s?: number;
  /** Formats 1 to 3: the cases each generated FEC needs. */
  quota?: number;
  failure_budget?: EdgeCaseGenerationFailureBudget;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The section of a config, or null when the config has none. Missing fields stay missing (the defaults apply). */
export function edgeCasesSectionOf(config: Record<string, unknown>): EdgeCasesSection | null {
  const section = config.edge_case_generation;
  if (!isRecord(section)) {
    return null;
  }
  const scopes = Array.isArray(section.scopes) ? section.scopes.filter((scope): scope is string => typeof scope === "string") : [];
  const result: EdgeCasesSection = {
    specification: typeof section.specification === "string" ? section.specification : "",
    scope: typeof section.scope === "string" ? section.scope : (scopes[0] ?? ""),
  };
  if (scopes.length > 0) {
    result.scopes = scopes;
  }
  if (typeof section.replicas === "number") {
    result.replicas = section.replicas;
  }
  if (section.max_fecs === null || typeof section.max_fecs === "number") {
    result.max_fecs = section.max_fecs;
  }
  if (typeof section.timeout_s === "number") {
    result.timeout_s = section.timeout_s;
  }
  if (typeof section.quota === "number") {
    result.quota = section.quota;
  }
  if (typeof section.failure_budget === "number" || section.failure_budget === "unlimited") {
    result.failure_budget = section.failure_budget;
  }
  return result;
}

/** The scopes a section generates, in order: its `scopes`, or the one scope; none when it names no scope. */
export function edgeCaseScopesOf(section: EdgeCasesSection): string[] {
  return section.scopes ?? (section.scope === "" ? [] : [section.scope]);
}

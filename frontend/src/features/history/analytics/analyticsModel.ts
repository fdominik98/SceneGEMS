import type { ClassView, RunRecord, Verdict } from "../../../domain/cluster/schemas";
import type { OutputVerdict, TaskRow } from "../../../domain/cluster/historyApi";
import { isEdgeCaseGenerationFec } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { readProblem } from "../../../domain/edgeCases/problemModel";
import { failedRuleEntry, isOwnShip, ruleName, ruleSubject } from "../ruleFilter";

/** What the analytics of a campaign compare: its FECs in groups, its tasks, its runs and the rules of its monitor results. */

// Encounters of a FEC

/** The encounter types of a FEC as the own ship meets them. */
export const ENCOUNTER_CODES = ["HO", "CrG", "CrS", "OtP", "OtS", "OvP", "OvS"] as const;
export type EncounterCode = (typeof ENCOUNTER_CODES)[number];

export const ENCOUNTER_NAMES: Record<EncounterCode, string> = {
  HO: "Head-on",
  CrG: "Crossing, OS gives way",
  CrS: "Crossing, OS stands on",
  OtP: "OS overtakes, to port",
  OtS: "OS overtakes, to starboard",
  OvP: "OS is overtaken, to port",
  OvS: "OS is overtaken, to starboard",
};

const STANDS_ON: ReadonlySet<EncounterCode> = new Set(["CrS", "OvP", "OvS"]);

export type OwnShipRole = "gives way" | "stands on" | "both";

export function ownShipRole(codes: readonly EncounterCode[]): OwnShipRole | null {
  if (codes.length === 0) {
    return null;
  }
  const standsOn = codes.filter((code) => STANDS_ON.has(code)).length;
  return standsOn === 0 ? "gives way" : standsOn === codes.length ? "stands on" : "both";
}

function encounterCode(type: string, ownShipGivesWay: boolean): EncounterCode | null {
  switch (type) {
    case "HEAD_ON":
      return "HO";
    case "CROSSING_FROM_PORT":
      return ownShipGivesWay ? "CrG" : "CrS";
    case "OVERTAKING_TO_PORT":
      return ownShipGivesWay ? "OtP" : "OvP";
    case "OVERTAKING_TO_STARBOARD":
      return ownShipGivesWay ? "OtS" : "OvS";
    default:
      return null;
  }
}

/**
 * The encounters of the own ship with each target ship in the order the first type of each pair gives them, as a monitor
 * result summary names them; null when it does not tell the roles, without which a crossing has no code.
 */
export function encountersOfVerdict(verdict: Pick<OutputVerdict, "encounters" | "encounter_roles">): EncounterCode[] | null {
  const { encounters, encounter_roles: roles } = verdict;
  if (!encounters || !roles) {
    return null;
  }
  const codes: EncounterCode[] = [];
  for (const [relation, types] of Object.entries(encounters)) {
    const [first = "", second = ""] = relation.split(" - ");
    const type = types.find((name) => name !== "OTHER");
    if (!isOwnShip(first) || second === first || type === undefined) {
      continue;
    }
    const code = encounterCode(type, roles[relation]?.[type]?.give_way.some(isOwnShip) ?? false);
    if (code !== null) {
      codes.push(code);
    }
  }
  return codes;
}

const PROBLEM_RELATIONS: Record<string, string> = {
  headOn: "HEAD_ON",
  crossingFromPort: "CROSSING_FROM_PORT",
  overtakingToPort: "OVERTAKING_TO_PORT",
  overtakingToStarboard: "OVERTAKING_TO_STARBOARD",
};

/** The encounters of the own ship in the text of a FEC (`.problem`): the first vessel of a relation gives way. */
export function encountersOfProblem(text: string): EncounterCode[] | null {
  const read = readProblem(text);
  const codes: EncounterCode[] = [];
  for (const link of read.model.links) {
    const type = PROBLEM_RELATIONS[link.relation.split("::").pop() ?? ""];
    const own = [link.source, link.target].map((name) => /^os(_?\d*)?$/i.test(name.split("::").pop() ?? ""));
    if (type === undefined || link.possible || !own.some(Boolean)) {
      continue;
    }
    const code = encounterCode(type, own[0] === true);
    if (code !== null) {
      codes.push(code);
    }
  }
  return codes.length > 0 ? codes : null;
}

/** The encounters of each FEC its tasks' monitor results tell, the initial situation of a scene before a trajectory's. */
export function encountersByFec(tasks: readonly Pick<TaskRow, "fec_id" | "step" | "verdict">[]): Map<string, EncounterCode[]> {
  const found = new Map<string, EncounterCode[]>();
  for (const step of ["scene_generation", "trajectory_generation", "simulation"]) {
    for (const task of tasks) {
      if (task.step !== step || task.verdict === null || found.has(task.fec_id)) {
        continue;
      }
      const codes = encountersOfVerdict(task.verdict);
      if (codes !== null && codes.length > 0) {
        found.set(task.fec_id, codes);
      }
    }
  }
  return found;
}

// Groups

export const GROUPINGS = ["vessels", "encounter", "role"] as const;
export type GroupBy = (typeof GROUPINGS)[number];

export const GROUPING_LABELS: Record<GroupBy, string> = { vessels: "Vessels", encounter: "Encounter type", role: "Role of the OS" };
export const GROUPING_AXES: Record<GroupBy, string> = { vessels: "Vessels of the FEC", encounter: "Encounter type in the FEC", role: "Role of the own ship in the FEC" };

export interface Group {
  key: string;
  label: string;
  fecs: ReadonlySet<string>;
}

export interface Grouping {
  by: GroupBy;
  /** The groups some FEC is in, in their fixed order. */
  groups: Group[];
  /** FECs that are in no group, because their encounter types are not known. */
  unknown: number;
}

const ROLE_LABELS: Record<OwnShipRole, string> = { "gives way": "only gives way", "stands on": "only stands on", both: "both roles" };

/** The FECs of a campaign in groups. By encounter type a FEC counts for every type it contains. */
export function groupFecs(fecs: readonly ClassView[], encounters: ReadonlyMap<string, readonly EncounterCode[]>, by: GroupBy): Grouping {
  const members = new Map<string, { label: string; order: number; fecs: Set<string> }>();
  const add = (key: string, label: string, order: number, fecId: string) => {
    const group = members.get(key) ?? { label, order, fecs: new Set<string>() };
    group.fecs.add(fecId);
    members.set(key, group);
  };
  let unknown = 0;
  for (const fec of fecs) {
    if (isEdgeCaseGenerationFec(fec.fec_id)) {
      continue;
    }
    if (by === "vessels") {
      add(String(fec.vessel_count), String(fec.vessel_count), fec.vessel_count, fec.fec_id);
      continue;
    }
    const codes = encounters.get(fec.fec_id) ?? [];
    const role = ownShipRole(codes);
    if (role === null) {
      unknown += 1;
    } else if (by === "role") {
      add(role, ROLE_LABELS[role], ["gives way", "stands on", "both"].indexOf(role), fec.fec_id);
    } else {
      for (const code of new Set(codes)) {
        add(code, code, ENCOUNTER_CODES.indexOf(code), fec.fec_id);
      }
    }
  }
  const groups = [...members.entries()].sort((a, b) => a[1].order - b[1].order).map(([key, group]) => ({ key, label: group.label, fecs: group.fecs }));
  return { by, groups, unknown };
}

/** The key to the codes of the encounter types, for the notes of the figures. */
export function encounterKey(codes: readonly string[]): string {
  const inText = (name: string) => (name.startsWith("OS") ? name : name.charAt(0).toLowerCase() + name.slice(1));
  return ENCOUNTER_CODES.filter((code) => codes.includes(code))
    .map((code) => `${code}: ${inText(ENCOUNTER_NAMES[code])}`)
    .join("; ");
}

// Rules

export const SUBJECTS = ["all", "own_ship", "target_ships"] as const;
/** Whose failures count: the own ship's (a rule of an encounter of its own counts for it), only the target ships', or all. */
export type RuleSubject = (typeof SUBJECTS)[number];

export const SUBJECT_LABELS: Record<RuleSubject, string> = { all: "All vessels", own_ship: "Own ship", target_ships: "Target ships" };

function subjectCounts(subject: RuleSubject, vessels: readonly string[]): boolean {
  return subject === "all" || vessels.some(isOwnShip) === (subject === "own_ship");
}

/** The failed rules of a verdict's list that count for the subject. */
export function failedRuleCount(failedRules: readonly string[], subject: RuleSubject): number {
  return failedRules.filter((entry) => subjectCounts(subject, failedRuleEntry(entry).vessels)).length;
}

export const SCENARIO_SCOPES = ["all", "valid"] as const;
/**
 * Which monitor results count: all, or only the valid scenarios, in which no target ship failed a rule. A rule of an
 * encounter of the own ship counts for the own ship, as with the subject, so it does not make a scenario invalid.
 */
export type ScenarioScope = (typeof SCENARIO_SCOPES)[number];

export const SCENARIO_LABELS: Record<ScenarioScope, string> = { all: "All", valid: "Valid only" };

/** Whether no target ship failed a rule of a verdict's list of failed rules. */
export function isValidScenario(failedRules: readonly string[]): boolean {
  return failedRuleCount(failedRules, "target_ships") === 0;
}

/** One monitor result: the first failure of each rule of the subject, by rule name. */
export interface RuleResult {
  fecId: string;
  runIndex: number;
  /** Every rule the monitor judged for the subject. */
  judged: Set<string>;
  /** Seconds of the first failure of each rule that failed. */
  failures: Map<string, number>;
  /** How many of the rules of the vessels failed, each vessel's and each pair's on its own. */
  failedCount: number;
  /** Whether some rule of the target ships alone failed, whatever the subject: the scenario is not valid then. */
  targetShipsFailed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function seconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * The monitor results as the rule figures read them; a verdict without a judgement (not monitored) is left out. The
 * rules left out (by name, without the vessel) count nowhere: not for the subject, and not against a scenario's validity.
 */
export function ruleResults(
  verdicts: readonly Pick<Verdict, "fec_id" | "run_index" | "state" | "rule_outcomes">[],
  subject: RuleSubject,
  leftOut: ReadonlySet<string> = new Set()
): RuleResult[] {
  return verdicts.flatMap((verdict) => {
    if (verdict.state !== "passed" && verdict.state !== "failed") {
      return [];
    }
    const result: RuleResult = { fecId: verdict.fec_id, runIndex: verdict.run_index, judged: new Set(), failures: new Map(), failedCount: 0, targetShipsFailed: false };
    for (const [relation, rules] of Object.entries(verdict.rule_outcomes)) {
      if (!isRecord(rules)) {
        continue;
      }
      for (const [rule, outcome] of Object.entries(rules)) {
        const named = ruleSubject(rule);
        const vessels = named !== null && !named.includes(" - ") ? [named] : relation.split(" - ");
        const name = ruleName(rule);
        if (!isRecord(outcome) || leftOut.has(name)) {
          continue;
        }
        const failedAt = seconds(outcome.failed);
        if (failedAt !== null && subjectCounts("target_ships", vessels)) {
          result.targetShipsFailed = true;
        }
        if (!subjectCounts(subject, vessels)) {
          continue;
        }
        result.judged.add(name);
        if (failedAt !== null) {
          result.failedCount += 1;
          result.failures.set(name, Math.min(failedAt, result.failures.get(name) ?? Number.POSITIVE_INFINITY));
        }
      }
    }
    return [result];
  });
}

/** The rules that failed in some result, in the order of the COLREGs (Rule 8(a) before Rule 14 before Rule 17). */
export function failedRuleNames(results: readonly RuleResult[]): string[] {
  const names = new Set(results.flatMap((result) => [...result.failures.keys()]));
  return [...names].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

/** A rule to count or leave out, and in how many results it failed for the subject. */
export interface RuleChoice {
  name: string;
  failed: number;
}

/**
 * The rules to choose from: those that failed for any vessel in some result (`everyVessel`), so that a rule failed only by
 * the target ships can still be left out of the validity of a scenario, with their failures in the subject's results.
 */
export function ruleChoices(everyVessel: readonly RuleResult[], ofSubject: readonly RuleResult[]): RuleChoice[] {
  return failedRuleNames(everyVessel).map((name) => ({ name, failed: ofSubject.filter((result) => result.failures.has(name)).length }));
}

// Runs

export interface RunFacts {
  fecId: string;
  runIndex: number;
  /** Seconds the simulation job ran. */
  wallS: number | null;
  /** Seconds of the scenario it simulated. */
  simulatedS: number | null;
  /** Simulated seconds per second of wall time. */
  realTimeFactor: number | null;
}

/** The simulation jobs of the campaign; a recorded live session ran on nobody's clock and is left out. */
export function runFacts(records: readonly Pick<RunRecord, "fec_id" | "run_index" | "source" | "durations_s" | "steps" | "dt">[]): RunFacts[] {
  return records
    .filter((record) => record.source !== "live_session")
    .map((record) => {
      const wallS = record.durations_s.running_s ?? record.durations_s.total_s ?? null;
      const simulatedS = record.steps !== null && record.dt !== null ? record.steps * record.dt : null;
      return { fecId: record.fec_id, runIndex: record.run_index, wallS, simulatedS, realTimeFactor: wallS !== null && wallS > 0 && simulatedS !== null ? simulatedS / wallS : null };
    });
}

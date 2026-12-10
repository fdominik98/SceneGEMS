import { describe, expect, it } from "vitest";
import { classViewSchema } from "../../../domain/cluster/schemas";
import { sampleClass } from "../../../test/fixtures/clusterViews";
import { sampleMonitorVerdict } from "../../../test/fixtures/historyViews";
import {
  encounterKey,
  encountersByFec,
  encountersOfProblem,
  encountersOfVerdict,
  failedRuleCount,
  failedRuleNames,
  groupFecs,
  isValidScenario,
  ownShipRole,
  ruleChoices,
  ruleResults,
  runFacts,
  type EncounterCode,
} from "./analyticsModel";

const fec = (id: string, vessels: number) => classViewSchema.parse(sampleClass({ fec_id: id, vessel_count: vessels }));

type Verdict = Parameters<typeof encountersOfVerdict>[0];

function verdictOf(type: string, giveWay: string[]): Verdict {
  return { encounters: { "os - ts1": ["OTHER", type] }, encounter_roles: { "os - ts1": { [type]: { give_way: giveWay, stand_on: [] } } } };
}

describe("the encounters of a FEC", () => {
  it("are told by the type and who gives way in a monitor result", () => {
    expect(encountersOfVerdict(verdictOf("HEAD_ON", ["os", "ts1"]))).toEqual(["HO"]);
    expect(encountersOfVerdict(verdictOf("CROSSING_FROM_PORT", ["os"]))).toEqual(["CrG"]);
    expect(encountersOfVerdict(verdictOf("CROSSING_FROM_PORT", ["ts1"]))).toEqual(["CrS"]);
    expect(encountersOfVerdict(verdictOf("OVERTAKING_TO_PORT", ["os"]))).toEqual(["OtP"]);
    expect(encountersOfVerdict(verdictOf("OVERTAKING_TO_PORT", ["ts1"]))).toEqual(["OvP"]);
    expect(encountersOfVerdict(verdictOf("OVERTAKING_TO_STARBOARD", ["os"]))).toEqual(["OtS"]);
    expect(encountersOfVerdict(verdictOf("OVERTAKING_TO_STARBOARD", ["ts1"]))).toEqual(["OvS"]);
  });

  it("leave out pairs that did not meet and pairs without the own ship", () => {
    expect([...encountersOfVerdict(sampleMonitorVerdict() as Verdict)!].sort()).toEqual(["CrS", "HO"]);
    const between = { encounters: { "ts1 - ts2": ["HEAD_ON"], "os - os": ["HEAD_ON"] }, encounter_roles: {} };
    expect(encountersOfVerdict(between)).toEqual([]);
  });

  it("read the names of verdicts stored before 2026-11-09", () => {
    expect(encountersOfVerdict({ encounters: { "OS_0 - TS_1": ["CROSSING_FROM_PORT"] }, encounter_roles: { "OS_0 - TS_1": { CROSSING_FROM_PORT: { give_way: ["OS_0"], stand_on: ["TS_1"] } } } })).toEqual(["CrG"]);
  });

  it("are not known without the roles", () => {
    expect(encountersOfVerdict({ encounters: { "os - ts1": ["HEAD_ON"] }, encounter_roles: null })).toBeNull();
    expect(encountersOfVerdict({})).toBeNull();
  });

  it("are read from the text of the FEC, where the first vessel of a relation gives way", () => {
    const problem = (facts: string) => `
      abstract class Vessel {
        Vessel[0..*] overtakingToPort
        Vessel[0..*] overtakingToStarboard
        Vessel[0..*] crossingFromPort
        Vessel[0..*] headOn opposite headOn
      }
      class OS extends Vessel.
      class TS extends Vessel.
      OS(os).
      TS(ts1).
      TS(ts2).
      ${facts}`;
    expect(encountersOfProblem(problem("crossingFromPort(os, ts1). overtakingToStarboard(ts2, os)."))).toEqual(["CrG", "OvS"]);
    expect(encountersOfProblem(problem("crossingFromPort(ts1, os)."))).toEqual(["CrS"]);
    expect(encountersOfProblem(problem("headOn(ts1, os)."))).toEqual(["HO"]);
    expect(encountersOfProblem(problem("headOn(ts1, ts2)."))).toBeNull();
    expect(encountersOfProblem("not a problem at all {")).toBeNull();
  });

  it("prefer the scene's monitor result to a later one's", () => {
    const tasks = [
      { fec_id: "a", step: "simulation" as const, verdict: { state: "failed" as const, failed_rules: [], ...verdictOf("HEAD_ON", ["os", "ts1"]) } },
      { fec_id: "a", step: "scene_generation" as const, verdict: { state: "passed" as const, failed_rules: [], ...verdictOf("CROSSING_FROM_PORT", ["os"]) } },
      { fec_id: "b", step: "simulation" as const, verdict: { state: "failed" as const, failed_rules: [], ...verdictOf("HEAD_ON", ["os", "ts1"]) } },
      { fec_id: "c", step: "scene_generation" as const, verdict: null },
    ];
    expect([...encountersByFec(tasks)]).toEqual([
      ["a", ["CrG"]],
      ["b", ["HO"]],
    ]);
  });

  it("give the own ship its role", () => {
    expect(ownShipRole(["HO", "CrG", "OtP"])).toBe("gives way");
    expect(ownShipRole(["CrS", "OvP", "OvS"])).toBe("stands on");
    expect(ownShipRole(["CrG", "OvS"])).toBe("both");
    expect(ownShipRole([])).toBeNull();
  });

  it("have a key in their fixed order", () => {
    expect(encounterKey(["OtP", "HO"])).toBe("HO: head-on; OtP: OS overtakes, to port");
  });
});

describe("the groups of FECs", () => {
  const fecs = [fec("edge_case_generation", 0), fec("a", 3), fec("b", 2), fec("c", 2), fec("d", 4)];
  const encounters = new Map<string, EncounterCode[]>([
    ["a", ["CrS", "HO", "HO"]],
    ["b", ["HO"]],
    ["c", ["CrS"]],
  ]);
  const members = (by: Parameters<typeof groupFecs>[2]) => groupFecs(fecs, encounters, by).groups.map((group) => [group.label, [...group.fecs].sort()]);

  it("are the vessel counts in order, without the edge case generation's own entry", () => {
    expect(members("vessels")).toEqual([
      ["2", ["b", "c"]],
      ["3", ["a"]],
      ["4", ["d"]],
    ]);
  });

  it("hold a FEC once for every encounter type it contains, and count the unknown ones", () => {
    expect(members("encounter")).toEqual([
      ["HO", ["a", "b"]],
      ["CrS", ["a", "c"]],
    ]);
    expect(groupFecs(fecs, encounters, "encounter").unknown).toBe(1);
    expect(groupFecs(fecs, encounters, "vessels").unknown).toBe(0);
  });

  it("are the roles of the own ship", () => {
    expect(members("role")).toEqual([
      ["only gives way", ["b"]],
      ["only stands on", ["c"]],
      ["both roles", ["a"]],
    ]);
  });
});

describe("the rules of the monitor results", () => {
  const verdicts = [
    {
      fec_id: "a",
      run_index: 0,
      state: "failed" as const,
      rule_outcomes: {
        "os - ts1": { "Rule 16: Early Action (os)": { failed: 70 }, "Rule 15: No Crossing Ahead (ts1)": { passed: 500 }, "Rule 14(a): Port to Port": { failed: 90 } },
        "os - ts2": { "Rule 16: Early Action (os)": { failed: 40 } },
        "ts1 - ts1": { "Rule 8(b): Course Change Persistence (ts1)": { failed: 560 } },
        "ts1 - ts2": { "Rule 16: Early Action (ts2)": { failed: 30, passed: 80 } },
      },
    },
    { fec_id: "b", run_index: 1, state: "passed" as const, rule_outcomes: { "os - ts1": { "Rule 16: Early Action (os)": { passed: 20 } } } },
    { fec_id: "c", run_index: 1, state: "unmonitored" as const, rule_outcomes: {} },
  ];

  it("hold the first failure of each rule, and count each vessel's and each pair's failure", () => {
    const [failed, passed, ...rest] = ruleResults(verdicts, "all");
    expect(rest).toEqual([]);
    expect([...failed!.failures]).toEqual([
      ["Rule 16: Early Action", 30],
      ["Rule 14(a): Port to Port", 90],
      ["Rule 8(b): Course Change Persistence", 560],
    ]);
    expect(failed!.failedCount).toBe(5);
    expect(passed).toMatchObject({ fecId: "b", runIndex: 1, failedCount: 0 });
    expect(passed!.judged).toEqual(new Set(["Rule 16: Early Action"]));
  });

  it("tell the own ship's failures from those only the target ships have; a pair's rule counts for the own ship in it", () => {
    const own = ruleResults(verdicts, "own_ship")[0]!;
    expect([...own.failures]).toEqual([
      ["Rule 16: Early Action", 40],
      ["Rule 14(a): Port to Port", 90],
    ]);
    expect(own.failedCount).toBe(3);
    const targets = ruleResults(verdicts, "target_ships")[0]!;
    expect([...targets.failures]).toEqual([
      ["Rule 8(b): Course Change Persistence", 560],
      ["Rule 16: Early Action", 30],
    ]);
    expect(targets.failedCount).toBe(2);
  });

  it("tell whether a target ship failed a rule, whatever the subject: a rule of an encounter of the own ship is not theirs", () => {
    for (const subject of ["all", "own_ship", "target_ships"] as const) {
      expect(ruleResults(verdicts, subject).map((result) => result.targetShipsFailed)).toEqual([true, false]);
    }
    const ownShipsOnly = { ...verdicts[0]!, rule_outcomes: { "os - ts1": verdicts[0]!.rule_outcomes["os - ts1"] } };
    expect(ruleResults([ownShipsOnly], "own_ship")[0]).toMatchObject({ targetShipsFailed: false, failedCount: 2 });
  });

  it("tell a valid scenario from a verdict's list of failed rules", () => {
    expect(isValidScenario(["os - ts1: Rule 16: Early Action (os)", "os - ts1: Rule 14(a): Port to Port"])).toBe(true);
    expect(isValidScenario(["os - ts1: Rule 15: No Crossing Ahead (ts1)"])).toBe(false);
    expect(isValidScenario(["ts1 - ts1: Rule 8(b): Course Change Persistence (ts1)"])).toBe(false);
    expect(isValidScenario([])).toBe(true);
  });

  it("count the failed rules of a verdict's list the same way", () => {
    const failedRules = ["os - ts1: Rule 16: Early Action (os)", "os - ts1: Rule 14(a): Port to Port", "ts1 - ts1: Rule 8(b): Course Change Persistence (ts1)", "ts1 - ts2: Rule 16: Early Action (ts2)"];
    expect(failedRuleCount(failedRules, "all")).toBe(4);
    expect(failedRuleCount(failedRules, "own_ship")).toBe(2);
    expect(failedRuleCount(failedRules, "target_ships")).toBe(2);
    expect(failedRuleCount([], "all")).toBe(0);
  });

  it("count a rule left out nowhere, neither for the subject nor against the validity of the scenario", () => {
    const leftOut = new Set(["Rule 16: Early Action", "Rule 8(b): Course Change Persistence"]);
    const [failed, passed] = ruleResults(verdicts, "all", leftOut);
    expect([...failed!.failures]).toEqual([["Rule 14(a): Port to Port", 90]]);
    expect(failed!.failedCount).toBe(1);
    expect(failed!.judged).toEqual(new Set(["Rule 15: No Crossing Ahead", "Rule 14(a): Port to Port"]));
    // The target ships failed only rules that are left out
    expect(failed!.targetShipsFailed).toBe(false);
    expect(passed!.judged).toEqual(new Set());
  });

  it("offer the rules any vessel failed, with how often they failed for the subject", () => {
    expect(ruleChoices(ruleResults(verdicts, "all"), ruleResults(verdicts, "own_ship"))).toEqual([
      { name: "Rule 8(b): Course Change Persistence", failed: 0 },
      { name: "Rule 14(a): Port to Port", failed: 1 },
      { name: "Rule 16: Early Action", failed: 1 },
    ]);
  });

  it("are listed in the order of the COLREGs", () => {
    expect(failedRuleNames(ruleResults(verdicts, "all"))).toEqual(["Rule 8(b): Course Change Persistence", "Rule 14(a): Port to Port", "Rule 16: Early Action"]);
  });

  it("leave out outcomes in another shape, as an older control node stored them", () => {
    expect(ruleResults([{ fec_id: "a", run_index: 0, state: "failed", rule_outcomes: { rule_8: "failed", "os - ts1": { "Rule 16 (os)": "failed" } } }], "all")[0]!.failures.size).toBe(0);
  });
});

describe("the runs", () => {
  it("have the wall time of the job, the time it simulated and how much faster than real time it ran", () => {
    const record = { fec_id: "a", run_index: 0, source: "job" as const, durations_s: { total_s: 12, queued_s: 2, running_s: 10 }, steps: 87, dt: 10 };
    expect(runFacts([record])).toEqual([{ fecId: "a", runIndex: 0, wallS: 10, simulatedS: 870, realTimeFactor: 87 }]);
    expect(runFacts([{ ...record, durations_s: { total_s: 20 } }])[0]).toMatchObject({ wallS: 20, realTimeFactor: 43.5 });
    expect(runFacts([{ ...record, steps: null }])[0]).toMatchObject({ wallS: 10, simulatedS: null, realTimeFactor: null });
    expect(runFacts([{ ...record, durations_s: {} }])[0]).toMatchObject({ wallS: null, simulatedS: 870, realTimeFactor: null });
  });

  it("are not those of a live session", () => {
    expect(runFacts([{ fec_id: "a", run_index: 0, source: "live_session", durations_s: { running_s: 10 }, steps: 1, dt: 1 }])).toEqual([]);
  });
});

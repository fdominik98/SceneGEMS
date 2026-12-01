import { describe, expect, it } from "vitest";
import { outputVerdictSchema, taskRowSchema } from "../../domain/cluster/historyApi";
import { campaignsReducer } from "../../domain/cluster/liveTopics";
import { OperatorApiError } from "../../domain/cluster/operatorApi";
import { campaignRowSchema } from "../../domain/cluster/schemas";
import {
  sampleCampaignRow,
  sampleDroppedTask,
  sampleMonitorVerdict,
  sampleRunningWorkbenchRow,
  sampleSceneTask,
  sampleSimulationTask,
  sampleTrajectoryTask,
  sampleWorkbenchRow,
  samplePreSixCampaignRow,
} from "../../test/fixtures/historyViews";
import { INITIAL_LIST_VIEW } from "./campaignModel";
import {
  canDelete,
  canOpenOutput,
  exploredFecTarget,
  deleteRefusal,
  entryKind,
  entrySteps,
  initialStep,
  inputSourceLabel,
  isOutputRunning,
  liveNeedsRefetch,
  madeByLabel,
  rowOriginNote,
  matchesListView,
  mergeLiveRows,
  monitorSummary,
  originLabel,
  outputFlags,
  outputTarget,
  rowTotalsSummary,
  ruleFilterIgnored,
  ruleFilterLabel,
  ruleFilterOptions,
  runtimeText,
  showsMonitorSummary,
  stepsLabel,
  taskFlags,
  taskTitle,
} from "./historyModel";

const row = (raw: Record<string, unknown>) => campaignRowSchema.parse(raw);
const output = (raw: Record<string, unknown>) => taskRowSchema.parse(raw);
const summaryOf = (overrides: Record<string, unknown> = {}) => monitorSummary(outputVerdictSchema.parse(sampleMonitorVerdict(overrides)));

describe("the monitor result summary", () => {
  it("says who gives way per encounter, with the failed rules under their pair", () => {
    const summary = summaryOf();
    expect(summary.state).toBe("failed");
    expect(summary.headline).toBe("2 rules failed, first at 1 min 1 s");
    expect(summary.pairs).toEqual([
      {
        relation: "os - ts1",
        encounters: [
          {
            type: "CROSSING_FROM_PORT",
            label: "Crossing from Port",
            roles: [
              { vessel: "ts1", role: "give-way" },
              { vessel: "os", role: "stand-on" },
            ],
          },
        ],
        failedRules: ["Rule 16: Give-Way Vessel Takes Early and Substantial Action (ts1)"],
      },
      {
        relation: "os - ts2",
        encounters: [
          {
            type: "HEAD_ON",
            label: "Head-On",
            roles: [
              { vessel: "os", role: "give-way" },
              { vessel: "ts2", role: "give-way" },
            ],
          },
        ],
        failedRules: [],
      },
    ]);
  });

  it("only counts a pair that never met in an encounter and failed nothing", () => {
    expect(summaryOf().quietPairs).toBe(1);
    expect(summaryOf({ failed_rules: [], encounters: { "os - ts1": ["OTHER"], "os - ts2": ["OTHER"] }, encounter_roles: null }).pairs).toEqual([]);
    expect(summaryOf({ failed_rules: [], encounters: { "os - ts1": ["OTHER"], "os - ts2": ["OTHER"] }, encounter_roles: null }).quietPairs).toBe(2);
  });

  it("keeps a pair without an encounter when a rule failed for it", () => {
    const summary = summaryOf({ failed_rules: ["os - ts1: Rule 8: Passing at a Safe Distance (os - ts1)"], encounters: { "os - ts1": ["OTHER"] }, encounter_roles: null });
    expect(summary.pairs).toEqual([{ relation: "os - ts1", encounters: [], failedRules: ["Rule 8: Passing at a Safe Distance (os - ts1)"] }]);
    expect(summary.quietPairs).toBe(0);
  });

  it("orders the pairs by name, numbers inside names in order", () => {
    const summary = summaryOf({ failed_rules: [], encounters: { "os - ts10": ["HEAD_ON"], "os - ts2": ["HEAD_ON"] }, encounter_roles: null });
    expect(summary.pairs.map((pair) => pair.relation)).toEqual(["os - ts2", "os - ts10"]);
  });

  it("names a vessel's own failed rule without the relation of the vessel with itself", () => {
    expect(summaryOf().otherFailedRules).toEqual(["Rule 8: Readily Apparent Course Change (os)"]);
  });

  it("marks the roles as not recorded for a verdict stored before them", () => {
    const summary = summaryOf({ encounter_roles: null });
    expect(summary.pairs[0].encounters[0]).toEqual({ type: "CROSSING_FROM_PORT", label: "Crossing from Port", roles: null });
  });

  it("reads a verdict of an older control node: the state and the failed rules, with their relation kept", () => {
    const summary = monitorSummary(outputVerdictSchema.parse({ state: "failed", failed_rules: ["os - ts1: rule_13", "rule_15"] }));
    expect(summary.headline).toBe("2 rules failed");
    expect(summary.pairs).toEqual([]);
    expect(summary.quietPairs).toBe(0);
    expect(summary.otherFailedRules).toEqual(["os - ts1: rule_13", "rule_15"]);
  });

  it("says when no rule failed, and has nothing to say without a monitor", () => {
    expect(summaryOf({ state: "passed", failed_rules: [], first_failure_time_s: null }).headline).toBe("no rule failed");
    expect(summaryOf({ state: "unmonitored", failed_rules: [], first_failure_time_s: null, encounters: null, encounter_roles: null }).headline).toBeNull();
  });

  it("gives a rule that failed at the very start its time", () => {
    expect(summaryOf({ failed_rules: ["rule_15"], first_failure_time_s: 0 }).headline).toBe("1 rule failed, first at 0 s");
  });

  it("is shown for a monitored step, and otherwise only when a row says a monitor judged it", () => {
    const judged = output(sampleSceneTask());
    const unjudged = output(sampleSceneTask({ verdict: null }));
    const unmonitored = output(sampleSceneTask({ verdict: { state: "unmonitored", failed_rules: [] } }));
    expect(showsMonitorSummary(true, [unjudged])).toBe(true);
    expect(showsMonitorSummary(false, [unjudged, unmonitored])).toBe(false);
    expect(showsMonitorSummary(null, [unjudged])).toBe(false);
    expect(showsMonitorSummary(null, [unjudged, judged])).toBe(true);
    expect(showsMonitorSummary(false, [judged])).toBe(true);
  });
});

describe("entries", () => {
  it("reads kind, origin and steps, with the pre Phase 6 defaults", () => {
    const old = row(samplePreSixCampaignRow);
    expect(entryKind(old)).toBe("campaign");
    expect(entrySteps(old)).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(originLabel(old.origin)).toBe("not recorded");
    const workbench = row(sampleWorkbenchRow());
    expect(entryKind(workbench)).toBe("workbench");
    expect(originLabel(workbench.origin)).toBe("the trajectory generation page");
    expect(madeByLabel(workbench.origin)).toBe("from the trajectory generation page");
    expect(madeByLabel(old.origin)).toBe("origin not recorded");
    // a workbench run's page is the step its row already names; a campaign's origin is not said elsewhere
    expect(rowOriginNote(workbench)).toBeNull();
    expect(rowOriginNote({ kind: "campaign", origin: "wizard" })).toBe("from the wizard");
    expect(rowOriginNote(old)).toBe("origin not recorded");
    expect(entrySteps(row(sampleCampaignRow({ steps: ["trajectory_generation", "scene_generation"] })))).toEqual(["scene_generation", "trajectory_generation"]);
    expect(stepsLabel(["scene_generation", "trajectory_generation"])).toBe("Scene generation, trajectory generation");
  });

  it("summarizes the row totals: cases by state, verdicts per executed step", () => {
    const campaign = row(sampleCampaignRow());
    expect(rowTotalsSummary(campaign.totals, entrySteps(campaign))).toEqual({
      cases: "5 complete, 4 active, 1 dropped",
      verdicts: [
        { step: "scene_generation", passed: 5, failed: 0, unmonitored: 0 },
        { step: "trajectory_generation", passed: 3, failed: 2, unmonitored: 0 },
      ],
    });
    expect(rowTotalsSummary(undefined, ["simulation"])).toEqual({ cases: null, verdicts: [] });
    expect(rowTotalsSummary({ cases: {}, verdicts: {} }, ["simulation"]).cases).toBe("no cases yet");
  });

  it("deletes only final entries and explains a refusal", () => {
    expect(canDelete(row(sampleWorkbenchRow()))).toBe(true);
    expect(canDelete(row(sampleRunningWorkbenchRow()))).toBe(false);
    expect(deleteRefusal(new OperatorApiError("http", "conflict", "/cluster/campaigns/wb1", 409))).toMatch(/Stop it first/);
    expect(deleteRefusal(new OperatorApiError("http", "gone", "/cluster/campaigns/wb1", 404))).toMatch(/not on this control node/);
  });
});

describe("the live list", () => {
  const rows = [row(sampleRunningWorkbenchRow()), row(sampleWorkbenchRow()), row(sampleCampaignRow())];

  it("filters by kind, state, step and name", () => {
    expect(rows.filter((entry) => matchesListView(entry, { ...INITIAL_LIST_VIEW, kind: "workbench" })).map((entry) => entry.campaign_id)).toEqual(["wb2", "wb1"]);
    expect(rows.filter((entry) => matchesListView(entry, { ...INITIAL_LIST_VIEW, step: "scene_generation" })).map((entry) => entry.campaign_id)).toEqual(["c1"]);
    expect(rows.filter((entry) => matchesListView(entry, { ...INITIAL_LIST_VIEW, states: ["running"] })).map((entry) => entry.campaign_id)).toContain("wb2");
    expect(rows.filter((entry) => matchesListView(entry, { ...INITIAL_LIST_VIEW, q: " SIMUL" })).map((entry) => entry.campaign_id)).toEqual(["wb2"]);
  });

  it("patches rows with newer pushed ones and drops deleted ones and ones that left the filter", () => {
    let live = campaignsReducer.snapshot({});
    live = campaignsReducer.update(live, { campaign: sampleRunningWorkbenchRow({ actual_state: "completed", updated_at: "2030-01-01T00:00:00+00:00" }) }, 1);
    live = campaignsReducer.update(live, { deleted: "wb1" }, 2);
    expect(mergeLiveRows(rows, live, INITIAL_LIST_VIEW).map((entry) => [entry.campaign_id, entry.actual_state])).toEqual([
      ["wb2", "completed"],
      ["c1", rows[2].actual_state],
    ]);
    expect(mergeLiveRows(rows, live, { ...INITIAL_LIST_VIEW, states: ["running"] }).map((entry) => entry.campaign_id)).not.toContain("wb2");
    const older = campaignsReducer.update(campaignsReducer.snapshot({}), { campaign: sampleRunningWorkbenchRow({ actual_state: "paused", updated_at: "2000-01-01T00:00:00+00:00" }) }, 1);
    expect(mergeLiveRows(rows, older, INITIAL_LIST_VIEW)[0].actual_state).toBe("running");
    expect(mergeLiveRows(rows, null, INITIAL_LIST_VIEW)).toHaveLength(3);
  });

  it("reads the page again for deletions, new matching entries and rows that left the filter", () => {
    const ids = rows.map((entry) => entry.campaign_id);
    expect(liveNeedsRefetch(ids, INITIAL_LIST_VIEW, { deleted: "zz" })).toBe(true);
    expect(liveNeedsRefetch(ids, INITIAL_LIST_VIEW, { campaign: row(sampleWorkbenchRow({ campaign_id: "new" })) })).toBe(true);
    expect(liveNeedsRefetch(ids, { ...INITIAL_LIST_VIEW, kind: "campaign" }, { campaign: row(sampleWorkbenchRow({ campaign_id: "new" })) })).toBe(false);
    expect(liveNeedsRefetch(ids, INITIAL_LIST_VIEW, { campaign: row(sampleWorkbenchRow()) })).toBe(false);
    expect(liveNeedsRefetch(ids, { ...INITIAL_LIST_VIEW, states: ["running"] }, { campaign: row(sampleRunningWorkbenchRow({ actual_state: "completed" })) })).toBe(true);
  });
});

describe("the tasks of a step", () => {
  it("targets the workbench page of the task's step, with the run record of a simulation task", () => {
    expect(outputTarget("c1", output(sampleSceneTask()))).toEqual({ page: "sceneGeneration", campaignId: "c1", taskId: 5, taskPath: "2", step: "scene_generation" });
    expect(outputTarget("wb2", output(sampleSimulationTask()))).toEqual({ page: "simulation", campaignId: "wb2", taskId: 7, taskPath: "0.0", step: "simulation", runRecordId: 11 });
    expect(outputTarget("c1", output(sampleTrajectoryTask()), true)).toMatchObject({ page: "trajectoryGeneration", live: true });
  });

  it("targets the exploration task that found an explored FEC, with the FEC selected", () => {
    expect(exploredFecTarget("c1", "explored/00003", { task_id: 4, path: "0.1" })).toEqual({
      page: "designSpaceExploration",
      campaignId: "c1",
      taskId: 4,
      taskPath: "0.1",
      step: "design_space_exploration",
      fecId: "explored/00003",
    });
  });

  it("opens existing outputs and watches tasks still working on the step", () => {
    expect(canOpenOutput(output(sampleSceneTask()))).toBe(true);
    const working = output(sampleSceneTask({ state: "active", artifact: null, valid: null, verdict: null }));
    expect(canOpenOutput(working)).toBe(false);
    expect(isOutputRunning(working)).toBe(true);
    expect(isOutputRunning(output(sampleDroppedTask()))).toBe(false);
  });

  it("flags validity and incomplete paths", () => {
    expect(outputFlags(output(sampleTrajectoryTask())).map((flag) => flag.label)).toEqual(["valid", "incomplete"]);
    expect(outputFlags(output(sampleSimulationTask())).map((flag) => flag.label)).toEqual(["complete"]);
  });

  it("names a task by its path counted from 1, with its FEC beside it", () => {
    expect(taskTitle({ fec_id: "item/0", path: "0", step: "trajectory_generation" })).toEqual({ title: "1", fec: "input item 0", detail: null });
    expect(taskTitle({ fec_id: "scenario/my_head_on", path: "2", step: "scene_generation" })).toEqual({ title: "3", fec: "my_head_on", detail: "scenario given as content" });
    expect(taskTitle({ fec_id: "colregs/head_on", path: "2/1/0.3", step: "simulation" })).toEqual({ title: "3 / 2 / run 1, replica 4", fec: "head_on", detail: "colregs" });
    expect(taskTitle({ fec_id: "colregs/two/crossing", path: "1/0", step: "trajectory_generation" })).toEqual({ title: "2 / 1", fec: "crossing", detail: "colregs/two" });
    expect(taskTitle({ fec_id: "explored/00003", path: "0", step: "scene_generation" })).toEqual({ title: "1", fec: "FEC 3", detail: "explored" });
    expect(taskTitle({ fec_id: "class-a", path: "3", step: "scene_generation" })).toEqual({ title: "4", fec: "class-a", detail: null });
  });

  it("flags a retried task, a sensitive monitor result and a run stopped early", () => {
    expect(taskFlags(output(sampleSceneTask()))).toEqual([]);
    expect(taskFlags(output(sampleSceneTask({ tries: 3, retried: true }))).map((flag) => flag.label)).toEqual(["3 tries"]);
    const verdict = { ...sampleMonitorVerdict(), sensitive: true, early_stop_time_s: 42 };
    expect(taskFlags(output(sampleSimulationTask({ verdict }))).map((flag) => flag.label)).toEqual(["sensitive", "stopped early"]);
    // A control node without tries sends neither field
    const { tries: _tries, retried: _retried, ...older } = sampleSceneTask();
    void _tries;
    void _retried;
    expect(taskFlags(output(older))).toEqual([]);
  });

  it("writes a runtime in seconds below a minute and as a duration above", () => {
    expect(runtimeText(4.24)).toBe("4.2 s");
    expect(runtimeText(28)).toBe("28 s");
    expect(runtimeText(90)).toBe("1 min 30 s");
    expect(runtimeText(null)).toBe("");
    expect(runtimeText(undefined)).toBe("");
  });

  it("names where the input came from", () => {
    expect(inputSourceLabel({ campaign_id: "c1", task_id: 5, step: "scene_generation" })).toEqual({ kind: "entry", campaignId: "c1", text: "task id 5 (scene generation)" });
    // A config of before tasks names the case that made the input
    expect(inputSourceLabel({ campaign_id: "c1", case_id: 5, step: "scene_generation" })).toEqual({ kind: "entry", campaignId: "c1", text: "case id 5 (scene generation)" });
    expect(inputSourceLabel({ file: "head_on.json" })).toEqual({ kind: "text", text: "file head_on.json" });
    expect(inputSourceLabel({})).toEqual({ kind: "text", text: "a deleted entry" });
    expect(inputSourceLabel(null)).toBeNull();
  });

  it("opens the remembered step tab when the entry runs it, else the last step", () => {
    expect(initialStep(["scene_generation", "trajectory_generation"], null)).toBe("trajectory_generation");
    expect(initialStep(["scene_generation", "trajectory_generation"], "scene_generation")).toBe("scene_generation");
    expect(initialStep(["simulation"], "scene_generation")).toBe("simulation");
  });
});

describe("the failed rule filter", () => {
  const failed = [
    { rule: "Rule 16: Give-Way (ts1)", count: 3, first_failure_time_s: { min: 1, median: 2 } },
    { rule: "rule_8", count: 1, first_failure_time_s: { min: null, median: null } },
  ];

  it("offers the rules the findings list, most failures first, then chosen rules they do not list", () => {
    expect(ruleFilterOptions(failed, [])).toEqual([
      { rule: "Rule 16: Give-Way (ts1)", count: 3 },
      { rule: "rule_8", count: 1 },
    ]);
    expect(ruleFilterOptions(failed, ["rule_8", "rule_2"]).map((option) => [option.rule, option.count])).toEqual([
      ["Rule 16: Give-Way (ts1)", 3],
      ["rule_8", 1],
      ["rule_2", null],
    ]);
    expect(ruleFilterOptions([], [])).toEqual([]);
  });

  it("names the filter by how many rules are ticked and how they match", () => {
    expect(ruleFilterLabel([], "all")).toBe("Failed rules");
    expect(ruleFilterLabel(["rule_8"], "any")).toBe("Failed rules: 1");
    expect(ruleFilterLabel(["rule_8", "rule_2"], "all")).toBe("Failed rules: all of 2");
    expect(ruleFilterLabel(["rule_8", "rule_2", "rule_3"], "any")).toBe("Failed rules: any of 3");
  });

  it("tells a page the control node narrowed from one it did not", () => {
    const rows = [{ verdict: output(sampleTrajectoryTask({ verdict: { state: "failed", failed_rules: ["os - ts1: rule_8", "os - ts2: Rule 16: Give-Way (ts1)"] } })).verdict }];
    expect(ruleFilterIgnored(rows, ["rule_8", "Rule 16: Give-Way (ts1)"], "all")).toBe(false);
    expect(ruleFilterIgnored(rows, ["rule_8", "rule_2"], "all")).toBe(true);
    expect(ruleFilterIgnored(rows, ["rule_8", "rule_2"], "any")).toBe(false);
    expect(ruleFilterIgnored([...rows, { verdict: null }], ["rule_8"], "any")).toBe(true);
    expect(ruleFilterIgnored([{ verdict: null }], [], "all")).toBe(false);
    expect(ruleFilterIgnored([], ["rule_8"], "all")).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { taskRowSchema } from "../../domain/cluster/historyApi";
import { campaignsReducer } from "../../domain/cluster/liveTopics";
import { campaignRowSchema, classViewSchema } from "../../domain/cluster/schemas";
import { sampleClass } from "../../test/fixtures/clusterViews";
import { sampleCampaignRow, sampleSceneTask, sampleSimulationTask, sampleTrajectoryTask } from "../../test/fixtures/historyViews";
import { fecStepCounts, INITIAL_LIST_VIEW, stepTotalDetail, stepTotals } from "./campaignModel";
import {
  commonReason,
  failureGroups,
  leadingVerdicts,
  mergeLiveRows,
  outputProblemFlags,
  pushedOrPage,
  rowTotalsSummary,
  stepsRangeLabel,
} from "./historyModel";

/** What Campaign History leaves out or folds so that what matters is read first. */

const row = (raw: Record<string, unknown>) => campaignRowSchema.parse(raw);
const output = (raw: Record<string, unknown>) => taskRowSchema.parse(raw);

describe("a list row", () => {
  it("names the steps as the stretch of the chain they cover", () => {
    expect(stepsRangeLabel(["simulation"])).toBe("Simulation");
    expect(stepsRangeLabel(["scene_generation", "trajectory_generation"])).toBe("Scene generation to trajectory generation");
    expect(stepsRangeLabel(["design_space_exploration", "scene_generation", "trajectory_generation", "simulation"])).toBe("Design space exploration to simulation");
    expect(stepsRangeLabel([])).toBe("");
  });

  it("shows the verdicts of the last judged step and keeps the earlier steps for the tooltip", () => {
    const totals = { cases: { complete: 5 }, verdicts: { scene: { passed: 5 }, trajectories: { passed: 4, failed: 1 }, simulation: { passed: 1, failed: 4 } } };
    const { verdicts } = rowTotalsSummary(totals, ["scene_generation", "trajectory_generation", "simulation"]);
    const leading = leadingVerdicts(verdicts);
    expect(leading.shown).toEqual({ step: "simulation", passed: 1, failed: 4, unmonitored: 0 });
    expect(leading.others).toEqual(["Scene generation: 5 passed", "Trajectory generation: 4 passed, 1 failed"]);
    expect(leadingVerdicts([])).toEqual({ shown: null, others: [] });
  });

  it("takes the pushed row at the same updated_at: totals change while the campaign's own row does not", () => {
    const page = row(sampleCampaignRow({ totals: { cases: { complete: 6, active: 22 }, verdicts: {} } }));
    const pushed = row(sampleCampaignRow({ totals: { cases: { complete: 12, active: 14 }, verdicts: {} } }));
    expect(pushed.updated_at).toBe(page.updated_at);
    expect(pushedOrPage(page, pushed).totals?.cases?.complete).toBe(12);
    const live = campaignsReducer.update(campaignsReducer.snapshot({}), { campaign: pushed }, 1);
    expect(mergeLiveRows([page], live, INITIAL_LIST_VIEW)[0].totals?.cases).toEqual({ complete: 12, active: 14 });
    // A page read after the push is newer and stays
    const later = row(sampleCampaignRow({ updated_at: "2030-01-01T00:00:00+00:00", totals: { cases: { complete: 20 }, verdicts: {} } }));
    expect(pushedOrPage(later, pushed).totals?.cases?.complete).toBe(20);
  });
});

describe("the tasks of a step", () => {
  it("flags only what is off: a valid and complete output has no flag", () => {
    expect(outputProblemFlags(output(sampleSimulationTask()))).toEqual([]);
    expect(outputProblemFlags(output(sampleSceneTask({ valid: true, complete: null })))).toEqual([]);
    expect(outputProblemFlags(output(sampleTrajectoryTask())).map((flag) => flag.label)).toEqual(["incomplete"]);
    expect(outputProblemFlags(output(sampleSceneTask({ valid: false }))).map((flag) => flag.label)).toEqual(["not valid"]);
  });

});

describe("why tasks did not complete", () => {
  const JOB = "69c13761-fcca-4d38-b1ff-9696bbc441f4";
  const OTHER_JOB = "e67af559-5178-4024-ad10-eb559e9f57d5";
  const tick = "WireError: asv_system at os-asv-system:12000: pHelmIvP did not acknowledge the tick at MOOS time 1000000002.0";

  it("reads the reason tasks share, without the failed job's key and id and the try it happened on", () => {
    expect(commonReason(`simulate:0:0 job ${JOB} failed: ${tick}`)).toBe(tick);
    expect(commonReason(`simulate:0:2 job ${OTHER_JOB} failed: ${tick}`)).toBe(tick);
    expect(commonReason(`generate_trajectories job ${JOB} failed: it finished\n  without a result`)).toBe("it finished without a result");
    expect(commonReason("the scene generation found no valid scene")).toBe("the scene generation found no valid scene");
    expect(commonReason(`on try 2 of 3: simulate:0:0 job ${JOB} failed: ${tick}`)).toBe(tick);
    expect(commonReason("on try 3 of 3: the scene generation found no valid scene")).toBe("the scene generation found no valid scene");
    expect(commonReason(null)).toBe("no reason recorded");
  });

  it("groups dropped and failed tasks by stage and reason, the most frequent first", () => {
    const entry = (task_id: number, state: "dropped" | "failed" | "complete" | "active", stage: "simulate" | "generate_scene" | "generate_trajectories" | "verdict", reason: string | null) => ({ task_id, state, stage, reason });
    const groups = failureGroups([
      entry(1, "dropped", "generate_scene", "the scene generation found no valid scene"),
      entry(2, "failed", "simulate", `simulate:0:0 job ${JOB} failed: ${tick}`),
      entry(3, "failed", "simulate", `simulate:0:2 job ${OTHER_JOB} failed: ${tick}`),
      entry(4, "complete", "verdict", null),
      entry(5, "active", "simulate", null),
      entry(6, "failed", "generate_trajectories", `generate_trajectories job ${JOB} failed: it finished without a result`),
    ]);
    expect(groups).toEqual([
      { state: "failed", stage: "simulate", reason: tick, count: 2, taskId: 2 },
      { state: "failed", stage: "generate_trajectories", reason: "it finished without a result", count: 1, taskId: 6 },
      { state: "dropped", stage: "generate_scene", reason: "the scene generation found no valid scene", count: 1, taskId: 1 },
    ]);
    expect(failureGroups([])).toEqual([]);
  });
});

describe("the tasks per step of an entry", () => {
  const coverage = (planned: number, complete: number, lost = 0) => ({ planned, complete, lost, in_flight: 0, cancelled: 0, not_reached: planned - complete - lost });
  const fec = (steps: Record<string, unknown> | undefined, state = "open") => classViewSchema.parse(sampleClass({ quota: undefined, replicas: 2, steps, state }));

  it("adds the steps of every FEC up against the plan", () => {
    const fecs = [fec({ scene_generation: coverage(2, 2), simulation: coverage(4, 1, 1) }), fec({ scene_generation: coverage(2, 1, 1), simulation: coverage(4, 0) })];
    expect(stepTotals(fecs, ["scene_generation", "simulation"])).toEqual([
      { step: "scene_generation", planned: 4, complete: 3, lost: 1, in_flight: 0, cancelled: 0, waiting: 0, not_reached: 0 },
      { step: "simulation", planned: 8, complete: 1, lost: 1, in_flight: 0, cancelled: 0, waiting: 4, not_reached: 2 },
    ]);
  });

  it("tells the tasks that wait for their turn from those that never start", () => {
    // 2 scenes, 2 trajectory sets each, 2 runs each: one scene was lost, the other gave one lost trajectory set
    const open = fec({ scene_generation: coverage(2, 1, 1), trajectory_generation: coverage(4, 1, 1), simulation: coverage(8, 1) });
    const counts = fecStepCounts(open);
    expect(counts.trajectory_generation).toMatchObject({ waiting: 0, not_reached: 2 });
    expect(counts.simulation).toMatchObject({ waiting: 1, not_reached: 6 });
    // A FEC that has not started waits as a whole
    const unstarted = fecStepCounts(fec({ scene_generation: coverage(1, 0), trajectory_generation: coverage(1, 0), simulation: coverage(2, 0) }));
    expect([unstarted.scene_generation?.waiting, unstarted.trajectory_generation?.waiting, unstarted.simulation?.waiting]).toEqual([1, 1, 2]);
    expect([unstarted.scene_generation?.not_reached, unstarted.simulation?.not_reached]).toEqual([0, 0]);
  });

  it("has nothing waiting in a FEC that has ended, nor in an entry that has", () => {
    const steps = { scene_generation: coverage(2, 1), simulation: coverage(4, 2) };
    expect(fecStepCounts(fec(steps, "partial")).scene_generation).toMatchObject({ waiting: 0, not_reached: 1 });
    expect(fecStepCounts(fec(steps, "abandoned")).simulation).toMatchObject({ waiting: 0, not_reached: 2 });
    expect(stepTotals([fec(steps)], ["simulation"])?.[0]).toMatchObject({ waiting: 2, not_reached: 0 });
    expect(stepTotals([fec(steps)], ["simulation"], true)?.[0]).toMatchObject({ waiting: 0, not_reached: 2 });
  });

  it("says below a tile's bar what waits and what is never reached", () => {
    const total = { step: "simulation" as const, planned: 12, complete: 2, lost: 1, in_flight: 2, cancelled: 0, waiting: 4, not_reached: 3 };
    expect(stepTotalDetail(total)).toBe("2 queued or running, 4 waiting, 1 dropped or failed, 3 not reached");
    expect(stepTotalDetail({ ...total, waiting: 0, not_reached: 0 })).toBe("2 queued or running, 1 dropped or failed");
  });

  it("has nothing to add up for a control node that reports no steps per FEC", () => {
    expect(stepTotals([fec(undefined)], ["scene_generation"])).toBeNull();
    expect(stepTotals([], ["scene_generation"])).toBeNull();
  });
});

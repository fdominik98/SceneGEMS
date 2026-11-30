import { describe, expect, it } from "vitest";
import { classViewSchema } from "../../domain/cluster/schemas";
import { sampleClass } from "../../test/fixtures/clusterViews";
import { classProgress, plannedOf } from "./campaignModel";
import { rowStateCounts, rowTotalsSummary } from "./historyModel";

/** What the entry list and the FEC progress read of a control node with campaign tasks, and of one before them. */

describe("a FEC's progress on tasks", () => {
  const coverage = (planned: number, complete: number) => ({ planned, complete, lost: 0, in_flight: 0, cancelled: 0, not_reached: planned - complete });
  const onTasks = classViewSchema.parse(
    sampleClass({ quota: undefined, replicas: 2, complete: 5, dropped: 0, in_flight: 1, steps: { scene_generation: coverage(2, 2), trajectory_generation: coverage(4, 3), simulation: coverage(4, 0) } })
  );

  it("counts the complete tasks of every step against the tasks its steps plan", () => {
    expect(plannedOf(onTasks)).toBe(10);
    expect(classProgress(onTasks)).toBe(0.5);
  });

  it("counts cases against the quota for a control node before campaign tasks", () => {
    const before = classViewSchema.parse(sampleClass({ quota: 10, complete: 3 }));
    expect(plannedOf(before)).toBe(10);
    expect(classProgress(before)).toBe(0.3);
  });

  it("falls back to the replicas while the steps are not reported, and is done when closed without tasks", () => {
    expect(plannedOf({ quota: undefined, replicas: 4, steps: undefined })).toBe(4);
    expect(plannedOf({ quota: undefined, replicas: undefined, steps: undefined })).toBe(0);
    expect(classProgress({ state: "complete", complete: 0, dropped: 0, in_flight: 0, quota: undefined, replicas: 1, steps: {} })).toBe(1);
  });
});

describe("a list row's counts", () => {
  it("adds up the tasks of every step by state", () => {
    const totals = { tasks: { scene_generation: { complete: 2, active: 1 }, trajectory_generation: { complete: 1, dropped: 1 } }, verdicts: {} };
    expect(rowStateCounts(totals)).toEqual({ complete: 3, active: 1, dropped: 1 });
    expect(rowTotalsSummary(totals, ["scene_generation", "trajectory_generation"]).cases).toBe("3 complete, 1 active, 1 dropped");
    expect(rowTotalsSummary({ tasks: {}, verdicts: {} }, ["scene_generation"]).cases).toBe("no tasks yet");
  });

  it("reads the cases of a control node before campaign tasks", () => {
    expect(rowStateCounts({ cases: { complete: 5 }, verdicts: {} })).toEqual({ complete: 5 });
    expect(rowTotalsSummary({ cases: {}, verdicts: {} }, ["scene_generation"]).cases).toBe("no cases yet");
    expect(rowStateCounts({ verdicts: {} })).toEqual({});
  });
});

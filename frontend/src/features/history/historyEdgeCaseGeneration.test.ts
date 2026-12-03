import { describe, expect, it } from "vitest";
import { campaignConfigSchema, campaignRowSchema, classViewSchema } from "../../domain/cluster/schemas";
import { sampleClass } from "../../test/fixtures/clusterViews";
import { sampleCampaignRow } from "../../test/fixtures/historyViews";
import { classProgress, closedWithoutCases, stepMonitored } from "./campaignModel";
import { entrySteps, madeByLabel, rowTotalsSummary, STEP_LABELS, STEP_OUTPUT_NOUNS, stepsLabel } from "./historyModel";

/** Campaign History for an entry that generated edge cases. */

describe("an entry that generated edge cases", () => {
  it("names the step, its outputs and the page it came from", () => {
    expect(STEP_LABELS.edge_case_generation).toBe("Edge case generation");
    expect(STEP_OUTPUT_NOUNS.edge_case_generation.many).toBe("FECs");
    expect(madeByLabel("edge_case_generation")).toBe("from the edge case generation page");
    expect(stepsLabel(["edge_case_generation", "scene_generation"])).toBe("Edge case generation, scene generation");
  });

  it("lists the edge case generation among its steps; an entry without steps ran the chain of then", () => {
    const row = campaignRowSchema.parse(sampleCampaignRow({ steps: ["edge_case_generation", "scene_generation"] }));
    expect(entrySteps(row)).toEqual(["edge_case_generation", "scene_generation"]);
    expect(entrySteps({ steps: undefined })).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    // The edge case generation has no verdicts of its own
    expect(rowTotalsSummary({ cases: { complete: 1 }, verdicts: { scene: { passed: 2 } } }, ["edge_case_generation", "scene_generation"]).verdicts).toEqual([
      { step: "scene_generation", passed: 2, failed: 0, unmonitored: 0 },
    ]);
  });

  it("never monitors the edge case generation", () => {
    const config = campaignConfigSchema.parse({
      current_version: 1,
      versions: [{ version: 1, config_hash: "h", created_at: "2026-11-10T09:00:00+00:00", config: { steps: ["edge_case_generation"] } }],
    });
    expect(stepMonitored(config, "edge_case_generation")).toBe(false);
  });

  it("reads a generated FEC closed without cases as done, not as unfinished", () => {
    const closed = classViewSchema.parse(sampleClass({ fec_id: "generated/00000", state: "complete", state_reason: "the campaign runs no step after the edge case generation", quota: 1, complete: 0, dropped: 0, in_flight: 0 }));
    expect(closedWithoutCases(closed)).toBe(true);
    expect(classProgress(closed)).toBe(1);
    const open = classViewSchema.parse(sampleClass({ state: "open", quota: 2, complete: 1, dropped: 0, in_flight: 1 }));
    expect(closedWithoutCases(open)).toBe(false);
    expect(classProgress(open)).toBe(0.5);
  });
});

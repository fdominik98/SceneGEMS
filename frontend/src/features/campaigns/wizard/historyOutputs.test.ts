import { describe, expect, it, vi } from "vitest";
import { taskRowSchema } from "../../../domain/cluster/historyApi";
import { classViewSchema } from "../../../domain/cluster/schemas";
import { sampleClass } from "../../../test/fixtures/clusterViews";
import { sampleArtifactRef, sampleTaskRow } from "../../../test/fixtures/historyViews";
import { generatedFecs, listPickable, pickableOfFec, pickableOfTask, type PickerClient } from "./historyOutputs";

const fec = (id: string, overrides: Record<string, unknown> = {}) => classViewSchema.parse(sampleClass({ fec_id: id, state: "complete", content_hash: id.slice(-1).repeat(64), ...overrides }));

describe("what the history picker lists", () => {
  it("lists a task of a step with its output as a config names it", () => {
    const trajectoryData = sampleArtifactRef({ kind: "trajectory_data", pointer: "/trajectories" });
    const row = taskRowSchema.parse(sampleTaskRow({ task_id: 12, step: "trajectory_generation", parent_id: 11, path: "0/0", artifact: trajectoryData, complete: false }));
    expect(pickableOfTask(row)).toMatchObject({
      fec_id: "class-a",
      step: "trajectory_generation",
      task_id: 12,
      path: "0/0",
      state: "complete",
      artifact: { kind: "trajectory_data", size_bytes: 20480, media_type: "application/json", pointer: "/trajectories" },
      valid: true,
      complete: false,
      verdict: null,
    });
    // A null pointer is left out of the reference, as a config writes it
    expect(pickableOfTask(taskRowSchema.parse(sampleTaskRow())).artifact).not.toHaveProperty("pointer");
    expect(pickableOfTask(taskRowSchema.parse(sampleTaskRow({ artifact: null, state: "active", valid: false }))).artifact).toBeNull();
  });

  it("lists a generated FEC by its functional scenario's hash, with no task of its own", () => {
    expect(pickableOfFec(fec("generated/00003", { vessel_count: 3, obstacle_count: 1 }))).toEqual({
      fec_id: "generated/00003",
      step: "edge_case_generation",
      task_id: null,
      path: null,
      state: "complete",
      reason: null,
      artifact: { sha256: "3".repeat(64), kind: "functional_scenario" },
      valid: true,
      complete: null,
      run_index: null,
      verdict: null,
      vessel_count: 3,
      obstacle_count: 1,
    });
  });

  it("takes the generated FECs of an entry in index order, without the edge case generation's own class and the catalog FECs", () => {
    const fecs = [fec("generated/00010"), fec("edge_case_generation"), fec("generated/00002"), fec("2vessel_0obstacle_scenarios/fec0")];
    expect(generatedFecs(fecs).map((entry) => entry.fec_id)).toEqual(["generated/00002", "generated/00010"]);
  });
});

describe("a page of what an entry has of a step", () => {
  function client(fecs: unknown[], tasks: unknown[], total = tasks.length) {
    const request = vi.fn(async () => ({ data: tasks, total }));
    const listClasses = vi.fn(async () => ({ items: fecs, total: fecs.length }));
    return { client: { request, listClasses } as unknown as PickerClient, request, listClasses };
  }

  it("pages the generated FECs of the entry for the edge case generation", async () => {
    const fecs = [fec("edge_case_generation"), fec("generated/00000"), fec("generated/00001"), fec("generated/00002")];
    const { client: picker, request, listClasses } = client(fecs, []);
    const page = await listPickable(picker, "x1", "edge_case_generation", { limit: 2, offset: 1 });
    expect(page.total).toBe(3);
    expect(page.items.map((item) => item.fec_id)).toEqual(["generated/00001", "generated/00002"]);
    expect(listClasses).toHaveBeenCalledWith("x1", undefined);
    expect(request).not.toHaveBeenCalled();
    expect((await listPickable(client([fec("edge_case_generation")], []).client, "x2", "edge_case_generation", { limit: 1, offset: 0 })).total).toBe(0);
  });

  it("reads the tasks of any other step from the control node, a page at a time", async () => {
    const { client: picker, request, listClasses } = client([], [sampleTaskRow(), sampleTaskRow({ task_id: 12, path: "1", replica_index: 1 })], 40);
    const page = await listPickable(picker, "c1", "scene_generation", { limit: 25, offset: 50 });
    expect(page.total).toBe(40);
    expect(page.items.map((item) => [item.task_id, item.path])).toEqual([
      [11, "0"],
      [12, "1"],
    ]);
    expect(request).toHaveBeenCalledWith("GET", "/cluster/campaigns/c1/tasks", expect.anything(), expect.objectContaining({ query: { step: "scene_generation", limit: 25, offset: 50 } }));
    expect(listClasses).not.toHaveBeenCalled();
  });
});

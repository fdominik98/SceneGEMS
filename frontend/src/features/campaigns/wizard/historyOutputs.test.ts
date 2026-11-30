import { describe, expect, it, vi } from "vitest";
import { taskRowSchema } from "../../../domain/cluster/historyApi";
import { classViewSchema } from "../../../domain/cluster/schemas";
import { sampleClass } from "../../../test/fixtures/clusterViews";
import { sampleArtifactRef, sampleTaskRow } from "../../../test/fixtures/historyViews";
import { exploredFecs, listPickable, pickableOfFec, pickableOfTask, type PickerClient } from "./historyOutputs";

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

  it("lists an explored FEC by its functional scenario's hash, with no task of its own", () => {
    expect(pickableOfFec(fec("explored/00003", { vessel_count: 3, obstacle_count: 1 }))).toEqual({
      fec_id: "explored/00003",
      step: "design_space_exploration",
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

  it("takes the explored FECs of an entry in index order, without the exploration's own class and the catalog FECs", () => {
    const fecs = [fec("explored/00010"), fec("exploration"), fec("explored/00002"), fec("2vessel_0obstacle_scenarios/fec0")];
    expect(exploredFecs(fecs).map((entry) => entry.fec_id)).toEqual(["explored/00002", "explored/00010"]);
  });
});

describe("a page of what an entry has of a step", () => {
  function client(fecs: unknown[], tasks: unknown[], total = tasks.length) {
    const request = vi.fn(async () => ({ data: tasks, total }));
    const listClasses = vi.fn(async () => ({ items: fecs, total: fecs.length }));
    return { client: { request, listClasses } as unknown as PickerClient, request, listClasses };
  }

  it("pages the explored FECs of the entry for the design space exploration", async () => {
    const fecs = [fec("exploration"), fec("explored/00000"), fec("explored/00001"), fec("explored/00002")];
    const { client: picker, request, listClasses } = client(fecs, []);
    const page = await listPickable(picker, "x1", "design_space_exploration", { limit: 2, offset: 1 });
    expect(page.total).toBe(3);
    expect(page.items.map((item) => item.fec_id)).toEqual(["explored/00001", "explored/00002"]);
    expect(listClasses).toHaveBeenCalledWith("x1", undefined);
    expect(request).not.toHaveBeenCalled();
    expect((await listPickable(client([fec("exploration")], []).client, "x2", "design_space_exploration", { limit: 1, offset: 0 })).total).toBe(0);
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

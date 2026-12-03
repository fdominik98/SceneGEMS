import { describe, expect, it, vi } from "vitest";
import { jobDetailSchema, taskDetailSchema } from "../../../domain/cluster/schemas";
import { sampleClass, sampleTaskDetail, sampleTaskJob } from "../../../test/fixtures/clusterViews";
import { EntryEndedError } from "./entryFollower";
import { generatedFecsOfTask, loadEntryOutput, type LoaderClient } from "./entryLoader";
import { sceneInputSpecification } from "./inputSpecification";

/** Loading an edge case generation for its page, and the specification of a scene of a generated FEC. */

const TARGET = { page: "edgeCaseGeneration", campaignId: "c1", taskId: 4, step: "edge_case_generation" } as const;

function detail(state: string, withJob = true) {
  return taskDetailSchema.parse(
    sampleTaskDetail({
      task_id: 4,
      fec_id: "edge_case_generation",
      step: "edge_case_generation",
      path: "0.0",
      replica_index: 0,
      scope_index: 0,
      stage: state === "active" ? "generate_edge_cases" : "verdict",
      state,
      output_artifact: null,
      jobs: withJob ? [sampleTaskJob({ stage: "generate_edge_cases", idempotency_key: "k", job_id: "x1", job: null })] : [],
    })
  );
}

function job(result: Record<string, unknown> | null) {
  return jobDetailSchema.parse({
    job_id: "x1",
    job_type: "edge_case_generation",
    state: result ? "succeeded" : "running",
    priority: 0,
    attempt: 1,
    failed_attempts: 0,
    max_attempts: 1,
    idempotency_key: "x1",
    requirements: { labels: {}, fingerprints: {}, min_memory_mb: 0, min_cpus: 0 },
    lease_owner: null,
    lease_expires_at: null,
    submitted_at: "2026-11-10T09:00:00+00:00",
    available_at: "2026-11-10T09:00:00+00:00",
    started_at: null,
    finished_at: null,
    result,
    error: null,
    progress: null,
    payload: {},
    events: [],
    log_lines: [],
  });
}

const RESULT = {
  stop_reason: "unsatisfiable",
  complete: true,
  models_found: 0,
  max_models: 1000,
  fecs: [],
  functional_scenarios: [],
};

function client(state: string, result: Record<string, unknown> | null, fecs: unknown[] = [], withJob = true) {
  const request = vi.fn(async () => ({ data: fecs, total: fecs.length }));
  const loader = {
    getTask: async () => detail(state, withJob),
    getJob: async () => job(result),
    artifactUrl: (sha: string) => `http://control-node/cluster/artifacts/${sha}`,
    request,
  };
  return { loader: loader as unknown as LoaderClient, request };
}

describe("loading an edge case generation", () => {
  it("reads the result of the task's job, which names no FEC for a specification without a model", async () => {
    const { loader, request } = client("dropped", RESULT);
    const loaded = await loadEntryOutput(loader, TARGET);
    expect(loaded).toMatchObject({ step: "edge_case_generation", fecs: [], taskPath: "0.0", result: { stop_reason: "unsatisfiable" } });
    expect(request).not.toHaveBeenCalled();
  });

  it("lists the FECs the task's result names", async () => {
    const result = { ...RESULT, stop_reason: "exhausted", models_found: 1, fecs: [{ index: 0, vessel_count: 1, obstacle_count: 0 }] };
    const loaded = await loadEntryOutput(client("complete", result).loader, TARGET);
    expect(loaded.step === "edge_case_generation" && loaded.fecs.map((fec) => fec.fecId)).toEqual(["generated/0.0/00000"]);
  });

  it("lists the FECs of the entry that name the task as a finder when its job is gone", async () => {
    const finder = (taskId: number, index: number) => ({ task_id: taskId, path: "0.0", scope_index: 0, replica_index: 0, index });
    const fecs = [
      sampleClass({ fec_id: "edge_case_generation", found_by: null }),
      sampleClass({ fec_id: "generated/00000", vessel_count: 3, obstacle_count: 1, found_by: [finder(4, 1)] }),
      sampleClass({ fec_id: "generated/00001", found_by: [finder(8, 0), finder(4, 0)] }),
      sampleClass({ fec_id: "generated/00002", found_by: [finder(8, 1)] }),
    ];
    const { loader, request } = client("complete", null, fecs, false);
    const loaded = await loadEntryOutput(loader, TARGET);
    expect(request).toHaveBeenCalledWith("GET", "/cluster/campaigns/c1/fecs", expect.anything(), expect.anything());
    if (loaded.step !== "edge_case_generation") throw new Error("wrong step");
    expect(loaded.result).toBeNull();
    // In the order the task found them; another task's FEC is not this task's
    expect(loaded.fecs).toEqual([
      { fecId: "generated/0.0/00000", index: 0, vesselCount: 2, obstacleCount: 0, artifact: null },
      { fecId: "generated/0.0/00001", index: 1, vesselCount: 3, obstacleCount: 1, artifact: null },
    ]);
    expect(generatedFecsOfTask([], 4)).toEqual([]);
  });

  it("is not done while the edge case generation runs", async () => {
    await expect(loadEntryOutput(client("active", null).loader, TARGET)).rejects.toBeInstanceOf(EntryEndedError);
  });
});

describe("the specification of a scene of a generated FEC", () => {
  it("is the task's input artifact, named by the FEC", async () => {
    const fetchImpl = vi.fn(async () => new Response("declare os.\r\nOS(os).\r\n"));
    const specClient = {
      getTask: async () => ({ ...detail("complete"), fec_id: "generated/00003", step: "scene_generation", input_artifact: "e".repeat(64) }),
      artifactUrl: (sha: string) => `http://control-node/cluster/artifacts/${sha}`,
      request: vi.fn(),
    };
    const spec = await sceneInputSpecification(specClient as never, { campaignId: "c1", taskId: 9 }, { fetch: fetchImpl as unknown as typeof fetch });
    expect(spec).toEqual({ label: "generated/00003", text: "declare os.\nOS(os).\n" });
    expect(specClient.request).not.toHaveBeenCalled();
  });
});

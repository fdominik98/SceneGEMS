import { describe, expect, it, vi } from "vitest";
import { sampleJob, sampleWorkerNode } from "../../test/fixtures/clusterViews";
import { fetchWorkerNodeJobs, instanceKindLabel, jobInstanceKind, jobInstances, poolInstances, poolTaskLabel, viewerFor, workerNodeInstances } from "./observableInstances";
import type { OperatorClient } from "./operatorApi";
import { jobViewSchema, workerNodeViewSchema } from "./schemas";

function components(...ids: string[]) {
  return ids.map((component) => ({ component, images: [], state: "usable" }));
}

const workerNode = workerNodeViewSchema.parse(
  sampleWorkerNode({
    slots: {
      scene_generation: { slots: 3, slots_in_use: 1 },
      trajectory_generation: { slots: 2, slots_in_use: 0 },
      simulation: { slots: 8, slots_in_use: 2 },
      "calibration.deviation": { slots: 1, slots_in_use: 0 },
    },
    components: components("asv_system/replay", "simulation_layer/kinematic", "scene_generation", "trajectory_generation", "monitoring"),
  })
);

function job(overrides: Record<string, unknown>) {
  return jobViewSchema.parse(sampleJob(overrides));
}

describe("poolInstances", () => {
  it("gives one pool for each subsystem the worker node offers by its components, in pipeline order", () => {
    const pools = poolInstances(workerNode);
    expect(pools.map((entry) => entry.instance)).toEqual(["scene_generation-0", "trajectory_generation-0", "monitoring-0", "simulation-0"]);
    expect(pools.map((entry) => entry.label)).toEqual(["Scene generation", "Trajectory generation", "Monitoring", "Simulation"]);
    expect(pools[0]).toMatchObject({
      workerNodeId: "worker-node-a1",
      topic: "instance:worker-node-a1/scene_generation-0",
      kind: "scene_generation",
      origin: "pool",
      job: null,
      state: "online",
    });
  });

  it("sizes a pool by the slots of every job type its subsystem runs, and by one at least", () => {
    const sizes = Object.fromEntries(poolInstances(workerNode).map((entry) => [entry.kind, entry.poolSize]));
    // simulation: its own slots and those of the repeat comparison; monitoring: no slots here, and a pool still has one worker
    expect(sizes).toEqual({ scene_generation: 3, trajectory_generation: 2, monitoring: 1, simulation: 9 });
  });

  it("lists a subsystem by the components, not by the slots", () => {
    const slots = { scene_generation: { slots: 4, slots_in_use: 0 }, simulation: { slots: 4, slots_in_use: 0 } };
    const layersOnly = workerNodeViewSchema.parse(sampleWorkerNode({ slots, components: components("asv_system/replay", "control_layer/none") }));
    expect(poolInstances(layersOnly)).toEqual([]);
    expect(poolInstances(workerNodeViewSchema.parse(sampleWorkerNode({ slots, components: [] })))).toEqual([]);
    const edgeCases = workerNodeViewSchema.parse(sampleWorkerNode({ slots: {}, components: components("edge_case_generation") }));
    expect(poolInstances(edgeCases).map((entry) => entry.instance)).toEqual(["edge_case_generation-0"]);
  });

  it("runs the simulation subsystem for a simulation layer, and for the repeat comparison alone", () => {
    const gazebo = workerNodeViewSchema.parse(sampleWorkerNode({ components: components("simulation_layer/gazebo") }));
    expect(poolInstances(gazebo).map((entry) => entry.instance)).toEqual(["simulation-0"]);
    const calibration = workerNodeViewSchema.parse(sampleWorkerNode({ slots: {}, components: components("calibration") }));
    expect(poolInstances(calibration).map((entry) => entry.instance)).toEqual(["simulation-0"]);
  });
});

describe("jobInstances", () => {
  it("names the leased and running jobs this worker node owns by job id and attempt", () => {
    const jobs = [
      job({ job_id: "aaaa1111bbbb2222", job_type: "simulation", state: "running", attempt: 2 }),
      job({ job_id: "cccc3333dddd4444", job_type: "monitoring.post_hoc", state: "leased", attempt: 1 }),
      job({ job_id: "other", job_type: "simulation", state: "running", lease_owner: "worker-node-b2" }),
      job({ job_id: "done", job_type: "simulation", state: "succeeded" }),
      job({ job_id: "waiting", job_type: "simulation", state: "queued", lease_owner: null }),
    ];
    const instances = jobInstances(workerNode, jobs);
    expect(instances.map((entry) => entry.instance)).toEqual(["job-aaaa1111bbbb2222-2", "job-cccc3333dddd4444-1"]);
    expect(instances[0]).toMatchObject({
      topic: "instance:worker-node-a1/job-aaaa1111bbbb2222-2",
      kind: "simulation",
      origin: "job",
      state: "running",
    });
    expect(instances[0].job?.job_id).toBe("aaaa1111bbbb2222");
    expect(instances[1].kind).toBe("monitoring");
  });

  it("lists a job once even when two lists both carry it", () => {
    const same = job({ job_id: "x1", state: "running" });
    expect(jobInstances(workerNode, [same, same])).toHaveLength(1);
  });

  it("puts the pools before the jobs", () => {
    const all = workerNodeInstances(workerNode, [job({ job_id: "x1", job_type: "simulation" })]);
    expect(all.map((entry) => entry.origin)).toEqual(["pool", "pool", "pool", "pool", "job"]);
    expect(all[4].poolSize).toBeNull();
  });
});

describe("kinds and viewers", () => {
  it("maps job types to the kinds the control node reports", () => {
    expect(jobInstanceKind("edge_case_generation")).toBe("edge_case_generation");
    expect(jobInstanceKind("scene_generation")).toBe("scene_generation");
    expect(jobInstanceKind("trajectory_generation")).toBe("trajectory_generation");
    expect(jobInstanceKind("simulation")).toBe("simulation");
    expect(jobInstanceKind("calibration.deviation")).toBe("simulation");
    expect(jobInstanceKind("monitoring.post_hoc")).toBe("monitoring");
  });

  it("names kinds and pool tasks as people read them, and unknown ones as they are", () => {
    expect(instanceKindLabel("edge_case_generation")).toBe("edge case generation");
    expect(instanceKindLabel("trajectory_generation")).toBe("trajectory search");
    expect(instanceKindLabel("weather")).toBe("weather");
    expect(poolTaskLabel("run-simulation")).toBe("Simulation run");
    expect(poolTaskLabel("compare-repeats")).toBe("Repeat comparison");
    expect(poolTaskLabel("a-new-task")).toBe("a-new-task");
  });

  it("picks the viewer by origin and kind", () => {
    expect(viewerFor({ origin: "pool", kind: "scene_generation" })).toBe("scene_generation");
    expect(viewerFor({ origin: "pool", kind: "trajectory_generation" })).toBe("trajectory_search");
    // The other pools publish no preview: they show what they run and what waits
    expect(viewerFor({ origin: "pool", kind: "edge_case_generation" })).toBe("pool");
    expect(viewerFor({ origin: "pool", kind: "monitoring" })).toBe("pool");
    expect(viewerFor({ origin: "pool", kind: "simulation" })).toBe("pool");
    expect(viewerFor({ origin: "job", kind: "simulation" })).toBe("simulation");
    expect(viewerFor({ origin: "job", kind: "monitoring" })).toBe("job");
    // A job of a pooled subsystem has status and logs only: its previews belong to the pool instance.
    expect(viewerFor({ origin: "job", kind: "scene_generation" })).toBe("job");
    expect(viewerFor({ origin: "job", kind: "edge_case_generation" })).toBe("job");
  });
});

describe("fetchWorkerNodeJobs", () => {
  it("asks for leased and running jobs and keeps those owned by the worker node", async () => {
    const listJobs = vi.fn(async (filters: { state?: string }) => ({
      items:
        filters.state === "leased"
          ? [job({ job_id: "l1", state: "leased" }), job({ job_id: "l2", state: "leased", lease_owner: "worker-node-b2" })]
          : [job({ job_id: "r1", state: "running" })],
      total: null,
    }));
    const jobs = await fetchWorkerNodeJobs({ listJobs } as unknown as OperatorClient, "worker-node-a1");
    expect(listJobs.mock.calls.map(([filters]) => filters.state)).toEqual(["leased", "running"]);
    expect(jobs.map((entry) => entry.job_id).sort()).toEqual(["l1", "r1"]);
  });
});

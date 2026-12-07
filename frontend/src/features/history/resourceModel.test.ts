import { describe, expect, it } from "vitest";
import { machineUseSchema, type MachineUse, type ResourceSample } from "../../domain/cluster/historyApi";
import { OperatorApiError } from "../../domain/cluster/operatorApi";
import {
  defaultSpeed,
  emptyReason,
  isMissingRoute,
  jobTypesOf,
  MACHINE_USE_POLL_MAX_MS,
  MACHINE_USE_POLL_MS,
  machineUsePollMs,
  measureDomain,
  measureSeries,
  measureValue,
  nodeTitle,
  orderedWorkerNodes,
  runLengthS,
  sampleAt,
  sampleCells,
  sampleHolding,
} from "./resourceModel";

function sample(t: number, fields: Partial<ResourceSample> = {}): ResourceSample {
  return {
    t,
    cpu_usage: 0.5,
    load: 0.25,
    memory_used_mb: 4096,
    memory_mb: 16384,
    free_disk_mb: 51200,
    slots: { simulation: 4, scene_generation: 2 },
    slots_in_use: { simulation: 3, scene_generation: 1 },
    campaign_jobs: { simulation: 2.5 },
    ...fields,
  };
}

function use(fields: Partial<MachineUse> = {}): MachineUse {
  return machineUseSchema.parse({
    start: "2026-12-02T10:00:00+00:00",
    end: "2026-12-02T10:01:40+00:00",
    live: false,
    bucket_s: 5,
    worker_nodes: [
      { worker_node_id: "b", name: "worker-b", machine: null, cpus: 4, memory_mb: 8192, slots: { simulation: 1 }, campaign_executions: 0, samples: [sample(0, { campaign_jobs: {} })] },
      {
        worker_node_id: "a",
        name: "worker-a",
        machine: "lab-pc-1",
        cpus: 8,
        memory_mb: 16384,
        slots: { simulation: 4, scene_generation: 2 },
        campaign_executions: 3,
        samples: [sample(0, { cpu_usage: null, slots_in_use: null }), sample(5), sample(10, { cpu_usage: 1, campaign_jobs: { simulation: 1, trajectory_generation: 0.5 } })],
      },
    ],
    ...fields,
  });
}

describe("the measures of a worker node's samples", () => {
  it("reads CPU in percent, memory and disk in GB, slots and the entry's jobs per job type or added up", () => {
    const value = sample(0);
    expect(measureValue(value, "cpu", null)).toBe(50);
    expect(measureValue(value, "load", null)).toBe(0.25);
    expect(measureValue(value, "memory", null)).toBe(4);
    expect(measureValue(value, "disk", null)).toBe(50);
    expect(measureValue(value, "slots", null)).toBe(4);
    expect(measureValue(value, "slots", "simulation")).toBe(3);
    expect(measureValue(value, "slots", "trajectory_generation")).toBe(0);
    expect(measureValue(value, "entry_jobs", "simulation")).toBe(2.5);
  });

  it("leaves out the buckets that do not report a measure", () => {
    const node = use().worker_nodes[1]!;
    expect(measureSeries(node, "cpu", null)).toEqual([
      { t: 5, y: 50 },
      { t: 10, y: 100 },
    ]);
    expect(measureSeries(node, "slots", "simulation").map((point) => point.t)).toEqual([5, 10]);
    expect(measureSeries(node, "load", null)).toHaveLength(3);
  });

  it("scales CPU to 100, memory to the machine's and slots to the worker node's slots", () => {
    const node = use().worker_nodes[1]!;
    expect(measureDomain(node, "cpu", null, [])).toEqual([0, 100]);
    expect(measureDomain(node, "memory", null, [{ t: 0, y: 4 }])).toEqual([0, 16]);
    expect(measureDomain(node, "slots", null, [])).toEqual([0, 6]);
    expect(measureDomain(node, "entry_jobs", "simulation", [{ t: 0, y: 7 }])).toEqual([0, 7]);
    expect(measureDomain(node, "load", null, [{ t: 0, y: 0.2 }])).toEqual([0, 1]);
  });

  it("names every job type of the slots and of the entry's jobs, by label", () => {
    expect(jobTypesOf(use())).toEqual(["scene_generation", "simulation", "trajectory_generation"]);
  });
});

describe("the values at the play head", () => {
  const samples = [sample(0), sample(5), sample(10)];

  it("takes the bucket at or before the play head, and none in a gap of the samples", () => {
    expect(sampleAt(samples, 7)?.t).toBe(5);
    expect(sampleAt(samples, -1)?.t).toBe(0);
    expect(sampleAt([], 3)).toBeNull();
    expect(sampleHolding(samples, 12, 5)?.t).toBe(10);
    expect(sampleHolding(samples, 30, 5)).toBeNull();
    expect(sampleHolding(samples, -1, 5)).toBeNull();
  });

  it("reads each cell of a row", () => {
    const node = use().worker_nodes[1]!;
    expect(sampleCells(node, sample(10, { cpu_usage: 0.374, campaign_jobs: { simulation: 1, trajectory_generation: 0.5 } }))).toEqual({
      cpu: "37%",
      load: "0.25",
      memory: "4.0 of 16.0 GB",
      disk: "50.0 GB",
      slots: ["Scene generation 1/2", "Simulation 3/4"],
      entryJobs: ["Simulation 1.0", "Trajectory generation 0.5"],
    });
    const hello = sampleCells(node, sample(0, { cpu_usage: null, slots_in_use: null, campaign_jobs: {} }));
    expect([hello.cpu, hello.slots, hello.entryJobs]).toEqual(["-", ["-"], ["none"]]);
    expect(sampleCells(node, null).memory).toBe("-");
  });
});

describe("the replay", () => {
  it("lasts from the start to the end, and plays the run in about a minute", () => {
    expect(runLengthS(use())).toBe(100);
    expect(runLengthS(use({ start: null, end: null }))).toBe(0);
    expect(defaultSpeed(50)).toBe(1);
    expect(defaultSpeed(3600)).toBe(60);
    expect(defaultSpeed(8 * 3600)).toBe(900);
    expect(defaultSpeed(1000 * 3600)).toBe(3600);
  });

  it("puts the worker nodes that ran the entry's jobs first", () => {
    expect(orderedWorkerNodes(use()).map((node) => node.name)).toEqual(["worker-a", "worker-b"]);
    expect(orderedWorkerNodes(use()).map(nodeTitle)).toEqual(["worker-a on lab-pc-1", "worker-b"]);
  });

  it("says why there is nothing to replay", () => {
    expect(emptyReason(use())).toBeNull();
    expect(emptyReason(use({ start: null, end: null, worker_nodes: [] }))).toMatch(/has not started/);
    expect(emptyReason(use({ worker_nodes: [] }))).toMatch(/No worker node reported/);
    const unsampled = use();
    expect(emptyReason({ ...unsampled, worker_nodes: unsampled.worker_nodes.map((node) => ({ ...node, samples: [] })) })).toMatch(/No machine samples/);
  });

  it("tells a control node without the route by its 404", () => {
    expect(isMissingRoute(new OperatorApiError("http", "Not Found", "/cluster/campaigns/c1/resources", 404))).toBe(true);
    expect(isMissingRoute(new OperatorApiError("http", "boom", "/cluster/campaigns/c1/resources", 500))).toBe(false);
    expect(isMissingRoute(new Error("other"))).toBe(false);
  });

  it("reads a running entry again after one bucket, within its shortest and longest wait", () => {
    expect(machineUsePollMs(5)).toBe(MACHINE_USE_POLL_MS);
    expect(machineUsePollMs(null)).toBe(MACHINE_USE_POLL_MS);
    expect(machineUsePollMs(undefined)).toBe(MACHINE_USE_POLL_MS);
    expect(machineUsePollMs(40)).toBe(40_000);
    expect(machineUsePollMs(600)).toBe(MACHINE_USE_POLL_MAX_MS);
  });
});

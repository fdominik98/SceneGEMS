import { JOB_TYPE_COMPONENTS, SIMULATION_JOB } from "./components";
import { instanceTopic, jobInstanceName } from "./liveProtocol";
import type { OperatorClient } from "./operatorApi";
import type { JobView, WorkerNodeView } from "./schemas";

/**
 * The subsystem instances of a worker node that the Cluster page can show (its instance browser) and follow (design doc 5.2 and
 * 5.3, topic `instance:<worker node>/<instance>`): the pool of each subsystem the worker node runs
 * (`scene_generation-0`, `simulation-0`) and the instances of the jobs it has leased or runs
 * (`job-<job id>-<attempt>`).
 */

export type InstanceKind = "edge_case_generation" | "scene_generation" | "trajectory_generation" | "monitoring" | "simulation";

/** Which viewer shows an instance. */
export type ViewerKind = "scene_generation" | "trajectory_search" | "pool" | "simulation" | "job";

export interface ObservableInstance {
  workerNodeId: string;
  /** The instance name on the worker node: `scene_generation-0`, `job-<job id>-<attempt>`. */
  instance: string;
  topic: string;
  kind: InstanceKind;
  origin: "pool" | "job";
  /** The most tasks a pool runs at once, from the worker node's slots; null for a job instance. */
  poolSize: number | null;
  /** The job behind a job instance, null for a pool instance. */
  job: JobView | null;
  /** Short text for the picker. */
  label: string;
  /** The job's state, or the worker node's status for a pool instance (the snapshot's `state` once viewed). */
  state: string;
}

/**
 * The subsystems in pipeline order, each with the job types its pool runs (`_POOL_JOB_TYPES` in
 * `cluster/worker_node/worker_node_context.py`). A worker node runs one pool of each subsystem it offers.
 */
export const POOL_SUBSYSTEMS: readonly { kind: InstanceKind; label: string; jobTypes: readonly string[] }[] = [
  { kind: "edge_case_generation", label: "Edge case generation", jobTypes: ["edge_case_generation"] },
  { kind: "scene_generation", label: "Scene generation", jobTypes: ["scene_generation"] },
  { kind: "trajectory_generation", label: "Trajectory generation", jobTypes: ["trajectory_generation"] },
  { kind: "monitoring", label: "Monitoring", jobTypes: ["monitoring.post_hoc"] },
  { kind: "simulation", label: "Simulation", jobTypes: [SIMULATION_JOB, "calibration.deviation"] },
];

/** The one pool of a subsystem on a worker node: the control node reads no index but takes one (`parse_instance`). */
const POOL_INDEX = 0;

const SIMULATION_LAYER_PREFIX = "simulation_layer/";

const KIND_LABELS: Record<InstanceKind, string> = {
  edge_case_generation: "edge case generation",
  scene_generation: "scene generation",
  trajectory_generation: "trajectory search",
  monitoring: "monitoring",
  simulation: "simulation",
};

/** An instance kind as a chip reads it; a kind the console does not know as it is. */
export function instanceKindLabel(kind: string): string {
  return KIND_LABELS[kind as InstanceKind] ?? kind;
}

/** Job types to the instance kind the control node reports (`JOB_INSTANCE_KINDS` in `cluster/protocol/live.py`). */
const JOB_INSTANCE_KINDS: Record<string, InstanceKind> = {
  edge_case_generation: "edge_case_generation",
  scene_generation: "scene_generation",
  trajectory_generation: "trajectory_generation",
  simulation: "simulation",
  "calibration.deviation": "simulation",
  "monitoring.post_hoc": "monitoring",
};

/** The instance kind of a job type; a job type the console does not know counts as a simulation. */
export function jobInstanceKind(jobType: string): InstanceKind {
  return JOB_INSTANCE_KINDS[jobType] ?? "simulation";
}

/** Whether the worker node runs jobs of a type by its components, as the worker node itself decides (`WorkerNodeContext._offers`). */
function offersJobType(components: ReadonlySet<string>, jobType: string): boolean {
  if (jobType === SIMULATION_JOB) {
    // A simulation has no component of its own: a worker node with a simulation layer runs simulations
    return [...components].some((component) => component.startsWith(SIMULATION_LAYER_PREFIX));
  }
  const component = JOB_TYPE_COMPONENTS[jobType];
  return component !== undefined && components.has(component);
}

/**
 * The pools of a worker node: one for each subsystem it offers by its components. A pool runs at most as many
 * tasks at once as the worker node has slots for the subsystem's job types together, and at least one
 * (`WorkerNodeContext.pool_workers`).
 */
export function poolInstances(workerNode: WorkerNodeView): ObservableInstance[] {
  const components = new Set(workerNode.components.map((entry) => entry.component));
  const result: ObservableInstance[] = [];
  for (const subsystem of POOL_SUBSYSTEMS) {
    if (!subsystem.jobTypes.some((jobType) => offersJobType(components, jobType))) {
      continue;
    }
    const slots = subsystem.jobTypes.reduce((sum, jobType) => sum + (workerNode.slots[jobType]?.slots ?? 0), 0);
    const instance = `${subsystem.kind}-${POOL_INDEX}`;
    result.push({
      workerNodeId: workerNode.worker_node_id,
      instance,
      topic: instanceTopic(workerNode.worker_node_id, instance),
      kind: subsystem.kind,
      origin: "pool",
      poolSize: Math.max(1, slots),
      job: null,
      label: subsystem.label,
      state: workerNode.status,
    });
  }
  return result;
}

/** Job states whose instance runs on a worker node. */
export const OBSERVABLE_JOB_STATES = ["leased", "running"] as const;

/** The instances of the jobs a worker node holds: jobs leased or running with this worker node as the lease owner. */
export function jobInstances(workerNode: WorkerNodeView, jobs: readonly JobView[]): ObservableInstance[] {
  const seen = new Set<string>();
  const result: ObservableInstance[] = [];
  for (const job of jobs) {
    if (job.lease_owner !== workerNode.worker_node_id || !(OBSERVABLE_JOB_STATES as readonly string[]).includes(job.state)) {
      continue;
    }
    const instance = jobInstanceName(job.job_id, job.attempt);
    if (seen.has(instance)) {
      continue;
    }
    seen.add(instance);
    result.push({
      workerNodeId: workerNode.worker_node_id,
      instance,
      topic: instanceTopic(workerNode.worker_node_id, instance),
      kind: jobInstanceKind(job.job_type),
      origin: "job",
      poolSize: null,
      job,
      label: `${job.job_type} ${job.job_id.slice(0, 8)}, attempt ${job.attempt}`,
      state: job.state,
    });
  }
  return result;
}

/** The instances of a worker node, pools first. */
export function workerNodeInstances(workerNode: WorkerNodeView, jobs: readonly JobView[]): ObservableInstance[] {
  return [...poolInstances(workerNode), ...jobInstances(workerNode, jobs)];
}

/**
 * The viewer of an instance. The pools of scene and trajectory generation publish previews and have a viewer
 * that draws them; every other pool shows what it runs and what waits in it.
 */
export function viewerFor(instance: Pick<ObservableInstance, "origin" | "kind">): ViewerKind {
  if (instance.origin === "pool") {
    if (instance.kind === "scene_generation") {
      return "scene_generation";
    }
    return instance.kind === "trajectory_generation" ? "trajectory_search" : "pool";
  }
  return instance.kind === "simulation" ? "simulation" : "job";
}

/** The request names of the subsystems as people read them (the `_TASK` names in each subsystem's types module under `subsystems/`). */
const POOL_TASK_LABELS: Record<string, string> = {
  "generate-edge-cases": "Edge case generation",
  "generate-scene": "Scene generation",
  "generate-trajectories": "Trajectory search",
  "monitor-scenario": "Scenario monitoring",
  "run-simulation": "Simulation run",
  "compare-repeats": "Repeat comparison",
};

/** A pool task's request name as people read it; a name the console does not know as it is. */
export function poolTaskLabel(name: string): string {
  return POOL_TASK_LABELS[name] ?? name;
}

/** The jobs a worker node holds, from `GET /cluster/jobs` for each observable state, filtered by lease owner. */
export async function fetchWorkerNodeJobs(client: OperatorClient, workerNodeId: string, signal?: AbortSignal): Promise<JobView[]> {
  const lists = await Promise.all(OBSERVABLE_JOB_STATES.map((state) => client.listJobs({ state, limit: 200 }, signal)));
  return lists.flatMap((list) => list.items).filter((job) => job.lease_owner === workerNodeId);
}

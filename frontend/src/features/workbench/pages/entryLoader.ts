import { readResultField } from "../../../domain/cluster/clusterJobs";
import type { ConfigArtifactRef } from "../../../domain/cluster/campaignApi";
import { createFramesApi, parseFrames, runFramesFlow, type FramesPhase } from "../../../domain/cluster/framesApi";
import { generatedFecId, generatedFecsOfResult, parseEdgeCaseGenerationResult, type EdgeCaseGenerationResult, type GeneratedFec } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { OperatorApiError, type OperatorClient } from "../../../domain/cluster/operatorApi";
import { classViewSchema, type ClassView, type PipelineStage, type TaskDetail, type TaskRunRecord } from "../../../domain/cluster/schemas";
import { buildFramesFromTrajectoryData, parseScenarioFile } from "../../../domain/sceneGeneration/parseEvaluationDataFile";
import type { EvaluationData, SimulationFrame } from "../../../domain/simulation/types";
import { EntryEndedError, stageJob } from "./entryFollower";
import { taskLabel } from "./entryLabels";
import type { PageOutput } from "./pageStore";
import type { WorkbenchTarget } from "./workbenchTarget";

/**
 * Loads the output of an entry for its workbench page: the scene, the planned trajectories or the
 * simulated run of one task, with the monitor's frames, fetched from the control node (artifacts through
 * `/cluster/artifacts/<sha>`, a run's frames through the frames route). A 404 means the entry (or
 * its output) was deleted: the loader rejects with an `EntryEndedError` that is `gone`, and the
 * page clears itself.
 */

export type LoaderClient = Pick<OperatorClient, "getTask" | "getJob" | "artifactUrl" | "request">;

export interface LoaderOptions {
  signal?: AbortSignal;
  fetch?: typeof fetch;
  /** A run's monitor frames; the frames route (a post-hoc job over its state log) by default. */
  runFrames?: (client: LoaderClient, campaignId: string, runRecordId: number, signal?: AbortSignal) => Promise<SimulationFrame[]>;
}

/** How far the monitor's judgment of a recorded run is, in words for the page that waits for it. */
export type RunFramesProgress = (message: string) => void;

export interface LoadedScene {
  step: "scene_generation";
  scene: SimulationFrame;
  evaluationData: EvaluationData;
  /** The scene as a scenario file holds it (EvaluationData with `best_scene`). */
  scenario: Record<string, unknown>;
  valid: boolean;
  /** The scene monitor's judgment of the scene, null when the step ran unmonitored. */
  monitorFrame: SimulationFrame | null;
  output: PageOutput;
  /** The task's path in its FEC (`2/1/0.3`), for labels. */
  taskPath: string;
}

export interface LoadedTrajectories {
  step: "trajectory_generation";
  /** The TrajectoryData document (`trajectories`, `monitor_frames`). */
  trajectoryData: Record<string, unknown>;
  /** The monitor's frames over the planned trajectories, or the planned scenes when it ran unmonitored. */
  frames: SimulationFrame[];
  valid: boolean;
  complete: boolean | null;
  output: PageOutput;
  taskPath: string;
}

/** What the simulation page fills its setup from, so the run can run again. */
export interface LoadedRunSetup {
  simulationLayer: string;
  /** The control layer the run's stack section names (custom), or null for the one its layer implies. */
  controlLayer: string | null;
  mode: string | null;
  /** SITL's requested pace of an ArduPilot run; null on the kinematic layer. */
  speedup: number | null;
  windVector: [number, number, number];
  waves: { amplitude: number; period: number; steepness: number; direction: [number, number] } | null;
}

export interface LoadedRun {
  step: "simulation";
  runRecord: TaskRunRecord;
  /** The run's input as a full trajectory scenario (`{trajectories: ...}`), null when it is not kept. */
  scenario: Record<string, unknown> | null;
  /**
   * The run's frames: as its state log recorded them, which is there at once, or with the monitor's
   * judgment when the state log could not be read (`monitored`).
   */
  frames: SimulationFrame[];
  /** Whether `frames` carry the monitor's judgment; when false, `framesOfRun` gives the judged frames (a job of the monitor, which takes a while). */
  monitored: boolean;
  setup: LoadedRunSetup;
  /** The run's input trajectories, as the page's input to run it again. */
  input: PageOutput | null;
  taskPath: string;
}

export interface LoadedEdgeCaseGeneration {
  step: "edge_case_generation";
  /** The edge case generation job's result, null when the control node reports none (the job did not end). */
  result: EdgeCaseGenerationResult | null;
  /** The generated FECs in index order. */
  fecs: GeneratedFec[];
  taskPath: string;
}

export type LoadedOutput = LoadedEdgeCaseGeneration | LoadedScene | LoadedTrajectories | LoadedRun;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function gone<T>(call: () => Promise<T>, what: string): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof OperatorApiError && error.status === 404) {
      throw new EntryEndedError(`${what} was deleted.`, true);
    }
    throw error;
  }
}

/** An artifact's JSON and its size in bytes. A missing artifact answers 404 (`OperatorApiError`). */
export async function fetchArtifact(client: Pick<OperatorClient, "artifactUrl">, sha256: string, options: Pick<LoaderOptions, "signal" | "fetch"> = {}) {
  const fetchImpl = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const path = `/cluster/artifacts/${sha256}`;
  let response: Response;
  try {
    response = await fetchImpl(client.artifactUrl(sha256), { headers: { Accept: "application/json" }, signal: options.signal });
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    throw new OperatorApiError("network", `cannot download the output (${error instanceof Error ? error.message : String(error)})`, path);
  }
  if (!response.ok) {
    throw new OperatorApiError("http", `the output artifact answered HTTP ${response.status}`, path, response.status);
  }
  const text = await response.text();
  try {
    return { document: JSON.parse(text) as unknown, sizeBytes: new TextEncoder().encode(text).length };
  } catch (error) {
    throw new OperatorApiError("schema", `the output artifact is not JSON (${error instanceof Error ? error.message : String(error)})`, path, response.status);
  }
}

/** The output as an input of another entry names it: by the task that made it. */
function sourceOf(target: WorkbenchTarget) {
  return { campaign_id: target.campaignId, task_id: target.taskId, step: target.step };
}

/** Rejects a target that names a task of another step than its page's. */
function requireStep(detail: TaskDetail, target: WorkbenchTarget): void {
  if (detail.step !== target.step) {
    throw new EntryEndedError(`Task ${detail.task_id} is a ${detail.step.replace(/_/g, " ")} task, not one of this page.`, false);
  }
}

function ref(sha256: string, sizeBytes: number, kind: string, pointer: string | null = null): ConfigArtifactRef {
  return { sha256, size_bytes: sizeBytes, kind, media_type: "application/json", pointer };
}

/** The monitor frames of a stage's post-hoc job (kept with `policy.keep_frames`), empty when it has none. */
export async function stageMonitorFrames(client: LoaderClient, detail: TaskDetail, stage: PipelineStage, options: LoaderOptions = {}): Promise<SimulationFrame[]> {
  const job = stageJob(detail, stage);
  if (job === null || job.job_id === null || job.job?.state !== "succeeded") {
    return [];
  }
  const view = await client.getJob(job.job_id, options.signal);
  const result = isRecord(view.result) ? view.result : {};
  if (result.frames === undefined || result.frames === null) {
    return [];
  }
  return parseFrames(await readResultField(client, result.frames, { signal: options.signal, fetch: options.fetch }));
}

/** What the page says while the monitor's job over a run's state log is under way. */
export function framesProgressMessage(phase: FramesPhase): string | null {
  switch (phase.phase) {
    case "submitting":
      return "Asking the monitor to judge the run...";
    case "submitted":
      return "The monitor's job waits for a free monitoring slot...";
    case "running":
      return "The monitor is judging the run...";
    case "downloading":
      return phase.sizeBytes === null ? "Reading the monitor's frames..." : `Reading the monitor's frames (${megabytes(phase.sizeBytes)})...`;
    default:
      return null;
  }
}

function megabytes(bytes: number): string {
  const value = bytes / (1024 * 1024);
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} MB`;
}

/** A run's frames through the frames route: the control node's post-hoc job over the stored state log. */
export async function framesOfRun(client: LoaderClient, campaignId: string, runRecordId: number, signal?: AbortSignal, onProgress?: RunFramesProgress): Promise<SimulationFrame[]> {
  const onUpdate = (update: FramesPhase) => {
    const message = framesProgressMessage(update);
    if (message !== null) {
      onProgress?.(message);
    }
  };
  const phase = await runFramesFlow(createFramesApi(client, campaignId, runRecordId), { signal, onUpdate });
  if (phase.phase === "done") {
    return phase.frames;
  }
  if (phase.phase === "idle") {
    throw new DOMException("Loading the run was stopped.", "AbortError");
  }
  throw new Error(`The run's frames are not available: ${"message" in phase ? phase.message : phase.phase}`);
}

/** A full trajectory scenario of a planned or recorded trajectory document, for the gateway and the cluster runs. */
export function trajectoryScenarioOf(document: unknown): Record<string, unknown> | null {
  if (!isRecord(document)) {
    return null;
  }
  if (isRecord(document.trajectories) && Array.isArray(document.trajectories.scene_list)) {
    return document;
  }
  return Array.isArray(document.scene_list) ? { trajectories: document } : null;
}

function numberTriple(value: unknown): [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === "number") ? (value as [number, number, number]) : [0, 0, 0];
}

export function runSetupOf(record: Pick<TaskRunRecord, "stack" | "environment">): LoadedRunSetup {
  const config = isRecord(record.stack.config) ? record.stack.config : record.stack;
  const waves = isRecord(record.environment.waves) ? record.environment.waves : null;
  return {
    simulationLayer: typeof config.simulation_layer === "string" ? config.simulation_layer : "kinematic",
    controlLayer: typeof config.control_layer === "string" ? config.control_layer : null,
    mode: typeof config.mode === "string" ? config.mode : null,
    speedup: typeof config.speedup === "number" && Number.isFinite(config.speedup) ? config.speedup : null,
    windVector: numberTriple(record.environment.wind_vector),
    waves:
      waves && typeof waves.amplitude === "number"
        ? {
            amplitude: waves.amplitude,
            period: typeof waves.period === "number" ? waves.period : 0,
            steepness: typeof waves.steepness === "number" ? waves.steepness : 0,
            direction: Array.isArray(waves.direction) && waves.direction.length === 2 ? (waves.direction as [number, number]) : [0, 0],
          }
        : null,
  };
}

async function loadScene(client: LoaderClient, target: WorkbenchTarget, detail: TaskDetail, options: LoaderOptions): Promise<LoadedScene> {
  const sha256 = detail.output_artifact;
  if (sha256 === null) {
    throw new EntryEndedError(detail.state === "active" ? "The scene is not generated yet." : "The task has no scene.", false);
  }
  const { document, sizeBytes } = await gone(() => fetchArtifact(client, sha256, options), "The scene");
  if (!isRecord(document)) {
    throw new Error("The scene artifact is not a scenario.");
  }
  const parsed = parseScenarioFile(JSON.stringify(document));
  const frames = await stageMonitorFrames(client, detail, "monitor_scene", options).catch(() => []);
  return {
    step: "scene_generation",
    scene: parsed.scene,
    evaluationData: parsed.evaluationData,
    scenario: document,
    valid: !(detail.state === "dropped" && detail.stage === "generate_scene"),
    monitorFrame: frames[0] ?? null,
    output: { label: `Scene of ${taskLabel(detail.path, detail.step, target.campaignId)}`, ref: ref(sha256, sizeBytes, "scene"), source: sourceOf(target) },
    taskPath: detail.path,
  };
}

async function loadTrajectories(client: LoaderClient, target: WorkbenchTarget, detail: TaskDetail, options: LoaderOptions): Promise<LoadedTrajectories> {
  const sha256 = detail.output_artifact;
  if (sha256 === null) {
    throw new EntryEndedError(detail.state === "active" ? "The trajectories are not planned yet." : "The task has no trajectories.", false);
  }
  const { document, sizeBytes } = await gone(() => fetchArtifact(client, sha256, options), "The trajectories");
  const scenario = trajectoryScenarioOf(document);
  if (scenario === null) {
    throw new Error("The trajectory artifact holds no trajectories.");
  }
  const planned = buildFramesFromTrajectoryData(scenario);
  const monitored = await stageMonitorFrames(client, detail, "monitor_trajectories", options).catch(() => []);
  return {
    step: "trajectory_generation",
    trajectoryData: scenario,
    frames: monitored.length > 0 ? monitored : planned,
    valid: planned.length > 0,
    complete: detail.output_complete,
    output: {
      label: `Trajectories of ${taskLabel(detail.path, detail.step, target.campaignId)}`,
      ref: ref(sha256, sizeBytes, "trajectories", scenario === document ? "/trajectories" : null),
      source: sourceOf(target),
    },
    taskPath: detail.path,
  };
}

/** The frames of a run's state log, without the monitor's judgment; none when the state log is not kept or holds no scenes. */
async function recordedFrames(client: LoaderClient, runRecord: TaskRunRecord, options: LoaderOptions): Promise<SimulationFrame[]> {
  const sha256 = runRecord.artifacts.state_log ?? null;
  if (!sha256) {
    return [];
  }
  try {
    const { document } = await fetchArtifact(client, sha256, options);
    const scenario = trajectoryScenarioOf(document);
    return scenario === null ? [] : buildFramesFromTrajectoryData({ trajectories: scenario.trajectories });
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    // A state log that is gone or unreadable leaves the frames route, which says why the run cannot be shown.
    return [];
  }
}

async function loadRun(client: LoaderClient, target: WorkbenchTarget, detail: TaskDetail, options: LoaderOptions): Promise<LoadedRun> {
  const runRecord = (target.runRecordId === undefined ? detail.run_records[0] : detail.run_records.find((record) => record.run_record_id === target.runRecordId)) ?? null;
  if (runRecord === null) {
    throw new EntryEndedError(detail.state === "active" ? "The run has not ended yet." : "The task has no recorded run.", target.runRecordId !== undefined && detail.state !== "active");
  }
  // The state log shows the run at once; the monitor's judgment of it is a job that takes a while,
  // which the page asks for once the run is on the canvas.
  let frames = await recordedFrames(client, runRecord, options);
  const monitored = frames.length === 0;
  if (monitored) {
    const runFrames = options.runFrames ?? framesOfRun;
    frames = await gone(() => runFrames(client, target.campaignId, runRecord.run_record_id, options.signal), "The run");
  }
  const inputSha = runRecord.artifacts.trajectories ?? null;
  let scenario: Record<string, unknown> | null = null;
  let input: PageOutput | null = null;
  if (inputSha) {
    try {
      const { document, sizeBytes } = await fetchArtifact(client, inputSha, options);
      scenario = trajectoryScenarioOf(document);
      if (scenario !== null) {
        input = {
          label: `Trajectories of the run in ${taskLabel(detail.path, detail.step, target.campaignId)}`,
          ref: ref(inputSha, sizeBytes, "trajectories", scenario === document ? "/trajectories" : null),
          source: sourceOf(target),
        };
      }
    } catch (error) {
      // A run whose input was freed still replays; it only cannot run again.
      if (!(error instanceof OperatorApiError && error.status === 404)) {
        throw error;
      }
    }
  }
  return { step: "simulation", runRecord, scenario, frames, monitored, setup: runSetupOf(runRecord), input, taskPath: detail.path };
}

/** The campaign's FECs (the edge case generation's own class and the generated ones). */
export async function campaignFecs(client: Pick<OperatorClient, "request">, campaignId: string, signal?: AbortSignal): Promise<ClassView[]> {
  return (await client.request("GET", `/cluster/campaigns/${encodeURIComponent(campaignId)}/fecs`, classViewSchema.array(), { signal })).data;
}

/**
 * The FECs an edge case generation task found, from the campaign's FECs (each names its finders): in the order the task found
 * them, without their artifacts (the FEC list names only their hashes) and under the ids the task's result gives them. For a task whose job result is gone.
 */
export function generatedFecsOfTask(fecs: readonly ClassView[], taskId: number): GeneratedFec[] {
  const found: GeneratedFec[] = [];
  for (const fec of fecs) {
    const finder = (fec.found_by ?? []).find((entry) => entry.task_id === taskId);
    if (finder) {
      found.push({ fecId: generatedFecId(finder.path, finder.index), index: finder.index, vesselCount: fec.vessel_count, obstacleCount: fec.obstacle_count, artifact: null });
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

async function loadEdgeCaseGeneration(client: LoaderClient, target: WorkbenchTarget, detail: TaskDetail, options: LoaderOptions): Promise<LoadedEdgeCaseGeneration> {
  const job = stageJob(detail, "generate_edge_cases");
  let result: EdgeCaseGenerationResult | null = null;
  if (job !== null && job.job_id !== null) {
    const view = await client.getJob(job.job_id, options.signal).catch((error: unknown) => {
      if (error instanceof OperatorApiError && error.status === 404) {
        return null;
      }
      throw error;
    });
    result = view === null ? null : parseEdgeCaseGenerationResult(view.result);
  }
  if (detail.state === "active" && result === null) {
    throw new EntryEndedError("The edge case generation has not ended yet.", false);
  }
  // The task's result names what it found, with each FEC's artifact; without it (the job is gone) the campaign's FECs name their finders
  const fecs = result !== null ? generatedFecsOfResult(result, detail.path) : generatedFecsOfTask(await gone(() => campaignFecs(client, target.campaignId, options.signal), "The entry"), detail.task_id);
  return { step: "edge_case_generation", result, fecs, taskPath: detail.path };
}

/** Fetches the output a target names. Rejects with `EntryEndedError` (`gone`) when the entry or output was deleted. */
export async function loadEntryOutput(client: LoaderClient, target: WorkbenchTarget, options: LoaderOptions = {}): Promise<LoadedOutput> {
  const detail = await gone(() => client.getTask(target.campaignId, target.taskId, options.signal), "The entry");
  requireStep(detail, target);
  switch (target.step) {
    case "edge_case_generation":
      return loadEdgeCaseGeneration(client, target, detail, options);
    case "scene_generation":
      return loadScene(client, target, detail, options);
    case "trajectory_generation":
      return loadTrajectories(client, target, detail, options);
    case "simulation":
      return loadRun(client, target, detail, options);
  }
}

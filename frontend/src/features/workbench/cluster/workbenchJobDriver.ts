import { followJob, jobFailureMessage, readResultField, type JobProgressEvent } from "../../../domain/cluster/clusterJobs";
import { createCampaign } from "../../../domain/cluster/campaignApi";
import { jobComponents } from "../../../domain/cluster/components";
import { instanceTopic, jobInstanceName } from "../../../domain/cluster/liveProtocol";
import { INSTANCE_FRAMES_KEPT, instanceReducer, type InstanceTopicState, type SceneSample, type TrajectoryPreview } from "../../../domain/cluster/liveTopics";
import { LiveTopicWatcher } from "../../../domain/cluster/liveTopicWatcher";
import type { JobSubmission } from "../../../domain/cluster/operatorApi";
import type { CampaignOrigin, JobView } from "../../../domain/cluster/schemas";
import { FrameBuffer } from "../../../domain/cluster/observeFrames";
import { useClusterRunStore } from "./clusterRunStore";

import { usePlaybackStore, useScenePlaybackStore, useTrajectoryPlaybackStore } from "../../../domain/playback/playbackStore";
import { useBatchGenerationStore } from "../../../domain/sceneGeneration/batchGenerationStore";
import { isFullTrajectoryScenario, parseScenarioFile } from "../../../domain/sceneGeneration/parseEvaluationDataFile";
import { parseFrame, type ParsedServerMessage } from "../../../domain/simulation/protocol";
import type { EvaluationData, SimulationFrame } from "../../../domain/simulation/types";
import type { TrajectoryGenerationParamsWire } from "../../../domain/simulation/wireTypes";
import { useTrajectoryGenerationStore } from "../../../domain/trajectoryGeneration/trajectoryGenerationStore";
import { useUiStore } from "../../../app/uiStore";
import { EDGE_CASE_GENERATION_FEC_ID } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { useEdgeCaseGenerationStore } from "../edgeCases/edgeCaseGenerationStore";
import {
  edgeCasesEntryConfig,
  entryName,
  scenarioClassId,
  scenarioInputName,
  sceneEntryConfig,
  simulationEntryConfig,
  toConfigYaml,
  trajectoryEntryConfig,
  WORKBENCH_ORIGIN,
} from "../pages/entryConfig";
import { takeEntrySeed } from "../pages/entrySeedStore";
import { taskEndMessage, createTaskWaiter, isGone, pollTask, waitForTask, waitForTaskEnd, waitForStageJob, type EntryFollowOptions } from "../pages/entryFollower";
import { framesOfRun, loadEntryOutput, type LoadedOutput, type LoadedRun } from "../pages/entryLoader";
import { resolveInputItem, uploadedRef } from "../pages/pageInputs";
import { PAGE_STORES, type PageInput } from "../pages/pageStore";
import { clearPageOutput, showLoadedEdgeCaseGeneration, showLoadedScene, showLoadedTrajectories } from "../pages/showEntryOutput";
import type { WorkbenchPage, WorkbenchTarget } from "../pages/workbenchTarget";
import type { ReferenceGeofence } from "../connection/referenceGeofence";
import type { ClusterRunPlan } from "./simulationJobs";
import type { JobTypeResources } from "./workbenchResources";
import {
  EDGE_CASE_GENERATION_JOB,
  MONITORING_JOB,
  monitoredFrames,
  monitoringSubmission,
  poolRequestId,
  runClusterJob,
  SCENE_GENERATION_JOB,
  sceneJobResult,
  singleSceneTrajectories,
  TRAJECTORY_GENERATION_JOB,
  trajectoryJobResult,
  watchPoolPreviews,
  type PoolKind,
  type SceneGenerationInput,
  type WorkbenchCluster,
} from "./workbenchJobs";

/**
 * Runs the workbench on the active cluster. Every scene generation (single or batch), trajectory
 * generation and kinematic simulation is a one-step workbench entry (design doc 6.3): the driver
 * creates it through the campaign create route, follows the entry's task and its jobs as the
 * engine submits them, and reports them through the messages the workbench's stores understand
 * (`generated_scene`, `trajectory_generation_preview`, `trajectory_generation_result`), so the
 * pages read the same state whether a job is queued, running or done. When the task ended, the
 * page loads the entry's output like any target from Campaign History. A simulation is an entry
 * whether it runs on the kinematic layer or on ArduPilot SITL or Gazebo (P6.6); a run with no page
 * input and the monitoring of scenes and trajectories loaded from files stay direct jobs.
 */

export interface ClusterAccess {
  cluster: WorkbenchCluster | null;
  resources: (jobType: string, components?: readonly string[]) => JobTypeResources;
}

export type SceneJobOutcome =
  | {
      ok: true;
      valid: boolean;
      scene: SimulationFrame;
      /** The scene's metadata as the workbench keeps it (without the scene). */
      evaluationData: EvaluationData;
      /** The job's EvaluationData as a scenario file holds it, with `best_scene`. */
      scenario: Record<string, unknown>;
    }
  | { ok: false; message: string; stopped: boolean };

/** A scene to generate: the functional scenario and what the page calls it. */
export interface SceneEntryRequest extends SceneGenerationInput {
  label: string;
}

export interface BatchSceneRow {
  requestId: string;
  label: string;
  functionalScenarioContent: string;
}

export interface EdgeCaseGenerationEntryRequest {
  /** The metamodel and the well-formedness constraints. */
  specification: string;
  /** What the page calls them, for the entry's name. */
  label: string;
  scope: string;
  /** Null for every FEC. */
  maxFecs: number | null;
  timeoutSeconds: number;
}

export interface TrajectoryEntryRequest {
  input: PageInput;
  /** The input scene as a scenario file holds it, uploaded when the input is not on the control node. */
  scenarioContent: string | null;
  colregsConstraintsContent: string;
  params: TrajectoryGenerationParamsWire;
}

export interface SimulationEntryRequest {
  input: PageInput;
  /** The input trajectories as a full scenario file, uploaded when the input is not on the control node. */
  scenarioContent: string | null;
  colregsConstraintsContent: string;
  /** The reference area an ArduPilot run places the local frame with (the Connections page's). */
  geofence?: ReferenceGeofence;
}

/** What the driver needs of the workbench to show a loaded run: its input loaded for a run again, and its frames replayed. */
export interface SimulationPageHooks {
  /** Loads trajectories on the simulation page (the gateway's scenario and the cluster's input); resolves once loaded. */
  loadSimulationInput: (scenarioContent: string, fileName: string, replayFrames: SimulationFrame[]) => Promise<void>;
  /** Replaces the replayed frames of the loaded run (the monitor's judged frames, once they are there). */
  replaceRunFrames: (frames: SimulationFrame[]) => void;
  /** Fills the setup from a loaded run's stack and environment. */
  fillSetup: (run: LoadedRun) => void;
}

const STOPPED_MESSAGE = "Scene generation stopped.";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const NO_CLUSTER: ClusterAccess = {
  cluster: null,
  resources: (jobType, components = []) => ({ jobType, components: [...components], workerNodes: 0, slots: 0, freeSlots: 0, blocker: "No cluster is selected." }),
};

const NO_HOOKS: SimulationPageHooks = {
  loadSimulationInput: async () => undefined,
  replaceRunFrames: (frames) => usePlaybackStore.getState().applyMergedSimulationFrames(frames),
  fillSetup: () => undefined,
};

/**
 * A run or a follow of one page: aborting it stops following, and stops the entry when the page
 * created it. The user's Stop also stops a followed workbench entry (a campaign is only left).
 */
interface PageTask {
  controller: AbortController;
  entryId: string | null;
  ownEntry: boolean;
  /** A followed entry of kind workbench, which the page's Stop stops too. */
  workbenchEntry: boolean;
}

type AttendedRunDetail = { phase?: string; groundControlPorts?: Record<string, number>; vesselStates?: Record<string, Record<string, boolean>> };

/** A vessel's state in a status detail: the flags its agent reports; anything else in it is left out. */
function vesselState(state: unknown): Record<string, boolean> {
  return Object.fromEntries(Object.entries(typeof state === "object" && state !== null ? state : {}).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
}

/** An attended run's phase, Mission Planner ports and vessel states from a job status detail; nothing for a status without one. */
export function attendedRunDetail(detail: Record<string, unknown> | null | undefined): AttendedRunDetail {
  if (!detail) {
    return {};
  }
  const patch: AttendedRunDetail = {};
  const vessels = detail.vessels;
  if (typeof vessels === "object" && vessels !== null) {
    patch.vesselStates = Object.fromEntries(Object.entries(vessels).map(([agentId, state]) => [agentId, vesselState(state)]));
  }
  if (typeof detail.phase === "string") {
    patch.phase = detail.phase;
  }
  const ports = detail.ground_control;
  if (typeof ports === "object" && ports !== null) {
    patch.groundControlPorts = Object.fromEntries(Object.entries(ports).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
  }
  return patch;
}

export class WorkbenchJobDriver {
  private access: () => ClusterAccess;
  private dispatch: (message: ParsedServerMessage) => void;
  private hooks: SimulationPageHooks = NO_HOOKS;
  private readonly sceneJobs = new Map<string, PageTask>();
  private edgeCaseGenerationJob: PageTask | null = null;
  private trajectoryJob: PageTask | null = null;
  private previewMonitorJob: AbortController | null = null;
  private simulationJob: PageTask | null = null;
  private simulationWatcher: LiveTopicWatcher<InstanceTopicState> | null = null;
  private readonly loads = new Map<WorkbenchPage, AbortController>();
  /** Between two polls of an entry's task; tests make it short. */
  pollMs = 1000;
  /** Between two polls of a followed job without its live topic (`followJob` default when undefined); tests make it short. */
  jobPollMs: number | undefined = undefined;
  /** The monitor's judged frames of a recorded run (the frames route); tests replace it. */
  runFrames: typeof framesOfRun = framesOfRun;

  constructor(access: () => ClusterAccess = () => NO_CLUSTER, dispatch: (message: ParsedServerMessage) => void = () => undefined) {
    this.access = access;
    this.dispatch = dispatch;
  }

  /** The cluster jobs go to from now on (the active cluster as the workbench sees it). */
  setCluster(access: ClusterAccess): void {
    this.access = () => access;
  }

  /** Where job reports go from now on. */
  setDispatch(dispatch: (message: ParsedServerMessage) => void): void {
    this.dispatch = dispatch;
  }

  setSimulationHooks(hooks: SimulationPageHooks): void {
    this.hooks = hooks;
  }

  /** Why the active cluster cannot run a job of the type with these components now (its subsystem's when left out), null when it can. */
  blocker(jobType: string, components?: readonly string[]): string | null {
    const { cluster, resources } = this.access();
    const blocker = resources(jobType, components).blocker;
    return cluster === null ? blocker ?? "No cluster is selected." : blocker;
  }

  /** The step monitor of an entry: post-hoc when a worker node monitors, else none, so the task does not wait for a job no worker node takes. */
  private stepMonitor(): "post_hoc" | "empty" {
    return this.blocker(MONITORING_JOB) === null ? "post_hoc" : "empty";
  }

  private follow(signal: AbortSignal): EntryFollowOptions {
    return { signal, pollMs: this.pollMs };
  }

  private async createEntry(cluster: WorkbenchCluster, yaml: string, name: string, origin: CampaignOrigin, task: PageTask): Promise<string> {
    const entry = await createCampaign(cluster.client, yaml, { name, start: true, kind: "workbench", origin });
    task.entryId = entry.campaign_id;
    if (task.controller.signal.aborted) {
      this.stopEntry(task);
    }
    return entry.campaign_id;
  }

  /** Stops the entry a page created (or, on the user's Stop, a followed workbench entry); the engine cancels its jobs. */
  private stopEntry(task: PageTask, byUser = false): void {
    const cluster = this.access().cluster;
    if (cluster !== null && task.entryId !== null && (task.ownEntry || (byUser && task.workbenchEntry))) {
      void cluster.client.controlCampaign(task.entryId, "stop").catch(() => undefined);
    }
  }

  private abortTask(task: PageTask | null, byUser = false): void {
    if (task === null) {
      return;
    }
    task.controller.abort();
    this.stopEntry(task, byUser);
  }

  private newTask(ownEntry: boolean, entryId: string | null = null): PageTask {
    return { controller: new AbortController(), entryId, ownEntry, workbenchEntry: false };
  }

  // Edge case generation

  /**
   * Generates edge cases as a one-step workbench entry: the edge case generation task's job reports its
   * status on the page while it runs, then the page loads the generated FECs from the entry.
   */
  async generateEdgeCases(request: EdgeCaseGenerationEntryRequest): Promise<void> {
    this.abortTask(this.edgeCaseGenerationJob);
    this.cancelLoad("edgeCaseGeneration");
    const page = PAGE_STORES.edgeCaseGeneration;
    const cluster = this.access().cluster;
    const blocker = this.blocker(EDGE_CASE_GENERATION_JOB);
    if (cluster === null || blocker !== null) {
      page.getState().setStatus("failed", blocker ?? "No cluster is selected.", null);
      return;
    }
    const task = this.newTask(true);
    this.edgeCaseGenerationJob = task;
    clearPageOutput("edgeCaseGeneration");
    useEdgeCaseGenerationStore.getState().setRunning({ message: null, progress: null });
    page.getState().setStatus("running", "Creating the workbench entry...", null);
    try {
      const signal = task.controller.signal;
      const config = edgeCasesEntryConfig({
        name: entryName("Edge case generation", `${request.label}, ${request.scope.trim()}`),
        specification: request.specification,
        scope: request.scope,
        maxFecs: request.maxFecs,
        timeoutSeconds: request.timeoutSeconds,
        seed: takeEntrySeed(),
      });
      const entryId = await this.createEntry(cluster, toConfigYaml(config), config.name, WORKBENCH_ORIGIN.edgeCaseGeneration, task);
      if (signal.aborted) {
        // Stopped while the entry was made: createEntry stopped it, and the page already says so
        return;
      }
      page.getState().setStatus("running", "Waiting for the entry's edge case generation job...", entryId);
      const taskView = await waitForTask(cluster.client, entryId, { fecId: EDGE_CASE_GENERATION_FEC_ID, step: "edge_case_generation" }, this.follow(signal));
      await this.followEdgeCaseGenerationTask(cluster, { campaignId: entryId, taskId: taskView.task_id }, task);
    } catch (error) {
      this.edgeCaseGenerationFailure(error, task);
    } finally {
      if (this.edgeCaseGenerationJob === task) {
        this.edgeCaseGenerationJob = null;
        useEdgeCaseGenerationStore.getState().setRunning(null);
      }
    }
  }

  private edgeCaseGenerationFailure(error: unknown, task: PageTask): void {
    if (this.edgeCaseGenerationJob !== task) {
      return;
    }
    const page = PAGE_STORES.edgeCaseGeneration.getState();
    useEdgeCaseGenerationStore.getState().setRunning(null);
    if (isAbort(error) || task.controller.signal.aborted) {
      page.setStatus("idle", null, null);
      return;
    }
    if (isGone(error)) {
      this.clearPage("edgeCaseGeneration", "The entry was deleted.");
      return;
    }
    page.setStatus("failed", `The edge case generation on the cluster failed: ${describe(error)}`, null);
  }

  /** Follows the edge case generation job of an entry's edge case generation task, then loads the generated FECs once the task ended. */
  private async followEdgeCaseGenerationTask(cluster: WorkbenchCluster, entry: { campaignId: string; taskId: number }, task: PageTask): Promise<void> {
    const signal = task.controller.signal;
    const page = PAGE_STORES.edgeCaseGeneration;
    const { jobId, detail } = await waitForStageJob(cluster.client, entry.campaignId, entry.taskId, "generate_edge_cases", this.follow(signal));
    if (jobId === null) {
      throw new Error(taskEndMessage(detail));
    }
    const job = await followJob(cluster.client, jobId, {
      pollIntervalMs: this.jobPollMs,
      channel: cluster.channel,
      signal,
      onProgress: ({ job: view, status }) => {
        if (this.edgeCaseGenerationJob !== task) {
          return;
        }
        const running = view.state === "leased" || view.state === "running";
        useEdgeCaseGenerationStore.getState().setRunning({ message: running ? (status?.message ?? null) : null, progress: running ? (status?.progress ?? null) : null });
        page.getState().setStatus("running", view.state === "queued" ? "Waiting for a free slot on the cluster..." : "Generating edge cases...", entry.campaignId);
      },
    });
    if (job.state === "cancelled") {
      throw new DOMException("The edge case generation was stopped.", "AbortError");
    }
    if (job.state !== "succeeded") {
      throw new Error(jobFailureMessage(job));
    }
    useEdgeCaseGenerationStore.getState().setRunning(null);
    const target: WorkbenchTarget = { page: "edgeCaseGeneration", campaignId: entry.campaignId, taskId: entry.taskId, step: "edge_case_generation" };
    await this.finishEntry(target, task, "Loading the generated FECs...");
  }

  /** Stops the page's edge case generation (and its entry when the page made it, or on the user's Stop a followed workbench entry). */
  stopEdgeCaseGeneration(byUser = false): void {
    if (this.edgeCaseGenerationJob !== null) {
      this.abortTask(this.edgeCaseGenerationJob, byUser);
      this.edgeCaseGenerationJob = null;
      useEdgeCaseGenerationStore.getState().setRunning(null);
      PAGE_STORES.edgeCaseGeneration.getState().setStatus("idle", null, null);
    }
  }

  // Scene generation

  /** One scene as a workbench entry, shown on the scene page as it arrives; resolves with its outcome once generated (the monitor follows). */
  async generateScene(requestId: string, input: SceneEntryRequest): Promise<SceneJobOutcome> {
    this.cancelLoad("sceneGeneration");
    useScenePlaybackStore.getState().setActiveSceneGenerationRequestId(requestId);
    const outcome = await this.runSceneEntry(requestId, input);
    if (useScenePlaybackStore.getState().activeSceneGenerationRequestId === requestId) {
      useScenePlaybackStore.getState().setActiveSceneGenerationRequestId(null);
    }
    return outcome;
  }

  private async runSceneEntry(requestId: string, input: SceneEntryRequest): Promise<SceneJobOutcome> {
    const blocker = this.blocker(SCENE_GENERATION_JOB);
    const cluster = this.access().cluster;
    if (blocker !== null || cluster === null) {
      return { ok: false, message: blocker ?? "No cluster is selected.", stopped: false };
    }
    const task = this.newTask(true);
    this.sceneJobs.set(requestId, task);
    const page = PAGE_STORES.sceneGeneration.getState();
    page.setStatus("running", "Creating the workbench entry...", null);
    try {
      const signal = task.controller.signal;
      const ref = await uploadedRef(cluster.client, input.functionalScenarioContent, "functional_scenario", "text/plain", signal);
      const name = scenarioInputName(input.label);
      const config = sceneEntryConfig({
        name: entryName("Scene generation", input.label),
        scenarios: [{ name, ref }],
        domain: input,
        timeoutSeconds: input.timeoutSeconds,
        enforceLowTcpa: input.enforceLowTcpa,
        seed: takeEntrySeed(),
        monitor: this.stepMonitor(),
      });
      const entryId = await this.createEntry(cluster, toConfigYaml(config), config.name, WORKBENCH_ORIGIN.sceneGeneration, task);
      PAGE_STORES.sceneGeneration.getState().setStatus("running", "Waiting for the entry's scene generation job...", entryId);
      const taskView = await waitForTask(cluster.client, entryId, { fecId: scenarioClassId(name), step: "scene_generation" }, this.follow(signal));
      return await this.followSceneTask(cluster, requestId, { campaignId: entryId, taskId: taskView.task_id }, task, false);
    } catch (error) {
      return this.sceneFailure(error, task);
    } finally {
      if (this.sceneJobs.get(requestId) === task) {
        this.sceneJobs.delete(requestId);
      }
    }
  }

  private sceneFailure(error: unknown, task: PageTask): SceneJobOutcome {
    const stopped = isAbort(error) || task.controller.signal.aborted;
    const message = stopped ? STOPPED_MESSAGE : `Scene generation on the cluster failed: ${describe(error)}`;
    const page = PAGE_STORES.sceneGeneration.getState();
    if (page.activeEntryId === task.entryId || page.activeEntryId === null) {
      page.setStatus(stopped ? "idle" : "failed", stopped ? null : message, null);
    }
    return { ok: false, message, stopped };
  }

  /**
   * Follows the scene generation of an entry's task: previews while its job runs, the scene once
   * it succeeded, then (not in a batch) the monitored scene loaded from the entry.
   */
  private async followSceneTask(
    cluster: WorkbenchCluster,
    requestId: string,
    entry: { campaignId: string; taskId: number },
    task: PageTask,
    batch: boolean
  ): Promise<SceneJobOutcome> {
    const signal = task.controller.signal;
    const { jobId, detail } = await waitForStageJob(cluster.client, entry.campaignId, entry.taskId, "generate_scene", this.follow(signal));
    if (jobId === null) {
      return { ok: false, message: taskEndMessage(detail), stopped: detail.state === "cancelled" };
    }
    const previews = new PreviewFollower(cluster, "scene_generation", (preview) => this.dispatchSample(requestId, preview as SceneSample));
    let job: JobView;
    try {
      job = await followJob(cluster.client, jobId, {
        pollIntervalMs: this.jobPollMs,
        channel: cluster.channel,
        signal,
        onProgress: (event) => {
          if (batch) {
            useBatchGenerationStore.getState().setBatchRequestStatus(requestId, event.job.state === "running" ? "running" : "pending");
          }
          previews.follow(event, useUiStore.getState().sceneGenerationLivePreview);
        },
      });
    } finally {
      previews.stop();
    }
    if (job.state !== "succeeded") {
      return { ok: false, message: jobFailureMessage(job), stopped: job.state === "cancelled" };
    }
    const result = await sceneJobResult(cluster, job, signal);
    const parsed = parseScenarioFile(JSON.stringify(result.evaluationData));
    this.dispatch({ kind: "generated_scene", requestId, valid: result.valid, scene: parsed.scene, evaluationData: parsed.evaluationData });
    const target = { page: "sceneGeneration", campaignId: entry.campaignId, taskId: entry.taskId, step: "scene_generation" } as const;
    if (batch) {
      useBatchGenerationStore.getState().setBatchRequestTarget(requestId, target);
    } else {
      void this.finishEntry(target, task, "Monitoring the scene on the cluster...");
    }
    return { ok: true, valid: result.valid, scene: parsed.scene, evaluationData: parsed.evaluationData, scenario: result.evaluationData };
  }

  /**
   * After the step's output: waits for the task to end (its monitor job) and loads the entry's
   * output on the page, which then shows the latest loaded entry.
   */
  private async finishEntry(target: WorkbenchTarget, task: PageTask, message: string): Promise<void> {
    const cluster = this.access().cluster;
    if (cluster === null) {
      return;
    }
    const page = PAGE_STORES[target.page];
    page.getState().setStatus("running", message, target.campaignId);
    try {
      await waitForTaskEnd(cluster.client, target.campaignId, target.taskId, this.follow(task.controller.signal));
      await this.loadTarget(target, { quiet: true });
    } catch (error) {
      if (!isAbort(error) && page.getState().activeEntryId === target.campaignId) {
        page.getState().setStatus("failed", `The entry's output could not be loaded: ${describe(error)}`, null);
      }
    }
  }

  /** Every selected scenario as one batch entry with a task per scenario; each row follows its task. Resolves once every row ended. */
  async generateBatch(rows: BatchSceneRow[], input: Omit<SceneGenerationInput, "functionalScenarioContent">): Promise<void> {
    const batch = useBatchGenerationStore.getState();
    const blocker = this.blocker(SCENE_GENERATION_JOB);
    const cluster = this.access().cluster;
    if (blocker !== null || cluster === null) {
      for (const row of rows) {
        batch.setBatchRequestStatus(row.requestId, "error", blocker ?? "No cluster is selected.");
      }
      return;
    }
    const task = this.newTask(true);
    for (const row of rows) {
      this.sceneJobs.set(row.requestId, task);
    }
    const signal = task.controller.signal;
    try {
      const taken = new Set<string>();
      const scenarios = await Promise.all(
        rows.map(async (row) => {
          const name = scenarioInputName(row.label, taken);
          taken.add(name);
          return { row, name, ref: await uploadedRef(cluster.client, row.functionalScenarioContent, "functional_scenario", "text/plain", signal) };
        })
      );
      const config = sceneEntryConfig({
        name: entryName("Batch scene generation", `${rows.length} scenarios`),
        scenarios: scenarios.map(({ name, ref }) => ({ name, ref })),
        domain: input,
        timeoutSeconds: input.timeoutSeconds,
        enforceLowTcpa: input.enforceLowTcpa,
        seed: takeEntrySeed(),
        monitor: this.stepMonitor(),
      });
      const entryId = await this.createEntry(cluster, toConfigYaml(config), config.name, WORKBENCH_ORIGIN.sceneGeneration, task);
      const waiter = createTaskWaiter(cluster.client, entryId, "scene_generation", this.follow(signal));
      await Promise.all(
        scenarios.map(async ({ row, name }) => {
          try {
            const taskView = await waiter.waitFor(scenarioClassId(name));
            const outcome = await this.followSceneTask(cluster, row.requestId, { campaignId: entryId, taskId: taskView.task_id }, task, true);
            if (outcome.ok && !outcome.valid) {
              useBatchGenerationStore.getState().setBatchRequestStatus(row.requestId, "timeout", "No valid scene within the timeout.");
            } else if (!outcome.ok) {
              useBatchGenerationStore.getState().setBatchRequestStatus(row.requestId, outcome.stopped ? "cancelled" : "error", outcome.stopped ? "Stopped" : outcome.message);
            }
          } catch (error) {
            const stopped = isAbort(error) || signal.aborted;
            useBatchGenerationStore.getState().setBatchRequestStatus(row.requestId, stopped ? "cancelled" : "error", stopped ? "Stopped" : describe(error));
          }
        })
      );
    } catch (error) {
      const stopped = isAbort(error) || signal.aborted;
      for (const row of rows) {
        useBatchGenerationStore.getState().setBatchRequestStatus(row.requestId, stopped ? "cancelled" : "error", stopped ? "Stopped" : describe(error));
      }
    } finally {
      for (const row of rows) {
        if (this.sceneJobs.get(row.requestId) === task) {
          this.sceneJobs.delete(row.requestId);
        }
      }
    }
  }

  /** Stops the scene page's runs and follows; `byUser` for the page's Stop button. */
  stopScenes(byUser = false): void {
    const tasks = new Set(this.sceneJobs.values());
    for (const task of tasks) {
      this.abortTask(task, byUser);
    }
    this.sceneJobs.clear();
  }

  get runningScenes(): number {
    return this.sceneJobs.size;
  }

  /** A search sample while the job runs: progress only, so it never ends the request early. */
  private dispatchSample(requestId: string, sample: SceneSample): void {
    if (sample.final || sample.scene === undefined || sample.scene === null) {
      return;
    }
    try {
      const evaluationData = typeof sample.evaluation_data === "object" && sample.evaluation_data !== null ? (sample.evaluation_data as EvaluationData) : null;
      this.dispatch({ kind: "generated_scene", requestId, valid: false, scene: parseFrame(sample.scene), evaluationData });
    } catch {
      // A sample that does not parse is only a missed preview.
    }
  }

  /**
   * Monitors one scene loaded from a file with the cluster's post-hoc monitor and merges the
   * verdicts into the shown scene. Without a worker node that monitors, the scene stays as it is.
   */
  async monitorScene(requestId: string, scenario: Record<string, unknown>, colregsConstraintsContent: string): Promise<void> {
    const cluster = this.access().cluster;
    if (cluster === null || this.blocker(MONITORING_JOB) !== null) {
      return;
    }
    const trajectories = singleSceneTrajectories(scenario);
    if (trajectories === null) {
      return;
    }
    useScenePlaybackStore.getState().beginSceneMonitor(requestId);
    try {
      const job = await runClusterJob(cluster, monitoringSubmission(trajectories, colregsConstraintsContent, requestId));
      if (job.state === "succeeded") {
        const frames = await monitoredFrames(cluster, job);
        if (frames[0]) {
          useScenePlaybackStore.getState().applySceneMonitorResult(requestId, frames[0]);
        }
      }
    } catch {
      // The scene stays unmonitored, as with no worker node that monitors.
    }
  }

  /**
   * Monitors the trajectories loaded on the simulation page on the cluster and replaces the
   * preview's frames with the monitored ones, while the same scenario is still loaded.
   */
  async monitorPreview(scenarioId: string, raw: unknown, colregsConstraintsContent: string): Promise<void> {
    this.previewMonitorJob?.abort();
    const playback = usePlaybackStore.getState();
    if (raw === null) {
      return;
    }
    if (!isFullTrajectoryScenario(raw)) {
      playback.setPreviewMonitor({ status: "idle", scenarioId, message: null });
      return;
    }
    const cluster = this.access().cluster;
    const blocker = this.blocker(MONITORING_JOB);
    if (cluster === null || blocker !== null) {
      playback.setPreviewMonitor({ status: "unavailable", scenarioId, message: blocker });
      return;
    }
    const controller = new AbortController();
    this.previewMonitorJob = controller;
    const trajectories = (raw as { trajectories: Record<string, unknown> }).trajectories;
    playback.setPreviewMonitor({ status: "running", scenarioId, message: "Monitoring the trajectory on the cluster..." });
    const stillLoaded = () => usePlaybackStore.getState().activeScenarioId === scenarioId && !controller.signal.aborted;
    try {
      const job = await runClusterJob(cluster, monitoringSubmission(trajectories, colregsConstraintsContent, scenarioId), { signal: controller.signal });
      if (!stillLoaded()) {
        return;
      }
      if (job.state !== "succeeded") {
        usePlaybackStore.getState().setPreviewMonitor({ status: "failed", scenarioId, message: jobFailureMessage(job) });
        return;
      }
      const frames = await monitoredFrames(cluster, job, controller.signal);
      if (!stillLoaded()) {
        return;
      }
      usePlaybackStore.getState().setTrajectoryPreviewFrames(frames);
      usePlaybackStore.getState().setPreviewMonitor({ status: "done", scenarioId, message: null });
    } catch (error) {
      if (stillLoaded()) {
        usePlaybackStore.getState().setPreviewMonitor({ status: "failed", scenarioId, message: describe(error) });
      }
    } finally {
      if (this.previewMonitorJob === controller) {
        this.previewMonitorJob = null;
      }
    }
  }

  /** The monitoring of a former preview no longer counts: another scenario is loaded, which needs none. */
  cancelPreviewMonitor(): void {
    this.previewMonitorJob?.abort();
    this.previewMonitorJob = null;
  }

  // Trajectory generation

  /** Plans trajectories for the page's input scene as a workbench entry; the trajectory page follows the previews and the result. */
  async generateTrajectories(requestId: string, request: TrajectoryEntryRequest): Promise<void> {
    this.abortTask(this.trajectoryJob);
    this.cancelLoad("trajectoryGeneration");
    // The input scene stays on the canvas until the first preview replaces it, so the canvas is not empty while the job waits for a worker node.
    const playback = useTrajectoryPlaybackStore.getState();
    const inputScene = useTrajectoryGenerationStore.getState().handoffScene?.scene;
    playback.clearPreviewFrames();
    if (inputScene) {
      playback.setTrajectoryPreviewFrames([inputScene]);
    }
    useTrajectoryGenerationStore.getState().startRun(requestId);
    const cluster = this.access().cluster;
    const blocker = this.blocker(TRAJECTORY_GENERATION_JOB);
    if (cluster === null || blocker !== null) {
      this.dispatchTrajectoryResult(requestId, blocker ?? "No cluster is selected.");
      return;
    }
    const task = this.newTask(true);
    this.trajectoryJob = task;
    const page = PAGE_STORES.trajectoryGeneration;
    page.getState().setStatus("running", "Creating the workbench entry...", null);
    try {
      const signal = task.controller.signal;
      const item = await resolveInputItem(cluster.client, request.input, request.scenarioContent, "scene", signal);
      const config = trajectoryEntryConfig({
        name: entryName("Trajectory generation", request.input.label),
        scene: item,
        colregsConstraintsContent: request.colregsConstraintsContent,
        params: request.params,
        seed: takeEntrySeed(),
        monitor: this.stepMonitor(),
      });
      const entryId = await this.createEntry(cluster, toConfigYaml(config), config.name, WORKBENCH_ORIGIN.trajectoryGeneration, task);
      page.getState().setStatus("running", "Waiting for the entry's trajectory generation job...", entryId);
      const taskView = await waitForTask(cluster.client, entryId, { fecId: null, step: "trajectory_generation" }, this.follow(signal));
      await this.followTrajectoryTask(cluster, requestId, { campaignId: entryId, taskId: taskView.task_id }, task);
    } catch (error) {
      this.trajectoryFailure(requestId, error, task);
    } finally {
      if (this.trajectoryJob === task) {
        this.trajectoryJob = null;
      }
    }
  }

  private trajectoryFailure(requestId: string, error: unknown, task: PageTask): void {
    if (isAbort(error) || task.controller.signal.aborted) {
      useTrajectoryGenerationStore.getState().markStopped();
      PAGE_STORES.trajectoryGeneration.getState().setStatus("idle", null, null);
      return;
    }
    const message = isGone(error) ? "The entry was deleted." : `Trajectory generation on the cluster failed: ${describe(error)}`;
    this.dispatchTrajectoryResult(requestId, message);
    PAGE_STORES.trajectoryGeneration.getState().setStatus("failed", message, null);
  }

  private async followTrajectoryTask(cluster: WorkbenchCluster, requestId: string, entry: { campaignId: string; taskId: number }, task: PageTask): Promise<void> {
    const signal = task.controller.signal;
    const { jobId, detail } = await waitForStageJob(cluster.client, entry.campaignId, entry.taskId, "generate_trajectories", this.follow(signal));
    if (jobId === null) {
      this.dispatchTrajectoryResult(requestId, taskEndMessage(detail));
      return;
    }
    const previews = new PreviewFollower(cluster, "trajectory_generation", (preview) =>
      this.dispatch({ kind: "trajectory_generation_preview", requestId, trajectoryData: (preview as TrajectoryPreview).trajectories as Record<string, unknown> })
    );
    let job: JobView;
    try {
      job = await followJob(cluster.client, jobId, { pollIntervalMs: this.jobPollMs, channel: cluster.channel, signal, onProgress: (event) => previews.follow(event, true) });
    } finally {
      previews.stop();
    }
    if (job.state === "cancelled") {
      useTrajectoryGenerationStore.getState().markStopped();
      return;
    }
    if (job.state !== "succeeded") {
      this.dispatchTrajectoryResult(requestId, jobFailureMessage(job));
      return;
    }
    const result = await trajectoryJobResult(cluster, job, signal);
    this.dispatch({ kind: "trajectory_generation_result", requestId, ...result });
    const target: WorkbenchTarget = { page: "trajectoryGeneration", campaignId: entry.campaignId, taskId: entry.taskId, step: "trajectory_generation" };
    await this.finishEntry(target, task, "Monitoring the planned trajectories on the cluster...");
  }

  stopTrajectories(byUser = false): void {
    this.abortTask(this.trajectoryJob, byUser);
    this.trajectoryJob = null;
    useTrajectoryGenerationStore.getState().markStopped();
  }

  // Simulation

  /**
   * Runs the page's input trajectories as a workbench entry on the plan's stack (kinematic, or
   * ArduPilot SITL or Gazebo); its frames fill the simulation stream as the worker node sends them.
   */
  async runSimulationEntry(plan: ClusterRunPlan, request: SimulationEntryRequest): Promise<void> {
    this.abortTask(this.simulationJob);
    this.cancelLoad("simulation");
    const run = useClusterRunStore.getState();
    const cluster = this.access().cluster;
    const blocker = this.blocker(plan.jobType, plan.components);
    if (cluster === null || blocker !== null) {
      run.update({ status: "failed", jobId: null, workerNodeId: null, phase: null, groundControlPorts: {}, vesselStates: {}, workerNodeAddress: null, message: blocker ?? "No cluster is selected." });
      return;
    }
    const task = this.newTask(true);
    this.simulationJob = task;
    const signal = task.controller.signal;
    usePlaybackStore.getState().clearSimulationTrajectories();
    run.update({ status: "queued", jobId: null, workerNodeId: null, phase: null, groundControlPorts: {}, vesselStates: {}, workerNodeAddress: null, message: "Creating the workbench entry..." });
    try {
      const item = await resolveInputItem(cluster.client, request.input, request.scenarioContent, "trajectories", signal);
      const config = simulationEntryConfig({
        name: entryName("Simulation", request.input.label),
        trajectories: item,
        plan,
        colregsConstraintsContent: request.colregsConstraintsContent,
        seed: takeEntrySeed(),
        geofence: request.geofence,
      });
      const entryId = await this.createEntry(cluster, toConfigYaml(config), config.name, WORKBENCH_ORIGIN.simulation, task);
      PAGE_STORES.simulation.getState().setStatus("running", null, entryId);
      useClusterRunStore.getState().update({ message: "Waiting for a free slot on the cluster..." });
      const taskView = await waitForTask(cluster.client, entryId, { fecId: null, step: "simulation" }, this.follow(signal));
      await this.followSimulationTask(cluster, { campaignId: entryId, taskId: taskView.task_id }, task);
    } catch (error) {
      this.simulationFailure(error, task);
    } finally {
      if (this.simulationJob === task) {
        this.simulationJob = null;
      }
    }
  }

  private simulationFailure(error: unknown, task: PageTask): void {
    if (this.simulationJob !== task) {
      return;
    }
    const stopped = isAbort(error) || task.controller.signal.aborted;
    const message = stopped ? "Stopped." : isGone(error) ? "The entry was deleted." : `The run on the cluster failed: ${describe(error)}`;
    useClusterRunStore.getState().update({ status: stopped ? "stopped" : "failed", message });
    PAGE_STORES.simulation.getState().setStatus(stopped ? "idle" : "failed", stopped ? null : message, null);
  }

  /**
   * Follows the simulation of an entry's task: the run is watched at the run store's speed as the
   * worker node sends its frames; when it ended before the observation reached its worker node, the frames come
   * from the entry's run record (the frames route).
   */
  private async followSimulationTask(cluster: WorkbenchCluster, entry: { campaignId: string; taskId: number }, task: PageTask): Promise<void> {
    const signal = task.controller.signal;
    const { jobId, detail } = await waitForStageJob(cluster.client, entry.campaignId, entry.taskId, "simulate", this.follow(signal));
    if (jobId === null) {
      useClusterRunStore.getState().update({ status: "failed", message: taskEndMessage(detail) });
      return;
    }
    const job = await this.watchSimulation(cluster, task, (onProgress) => followJob(cluster.client, jobId, { pollIntervalMs: this.jobPollMs, channel: cluster.channel, signal, onProgress }));
    if (job === null || this.simulationJob !== task) {
      return;
    }
    const { value: runRecordId } = await pollTask(cluster.client, entry.campaignId, entry.taskId, (current) => current.run_records[0]?.run_record_id ?? null, this.follow(signal));
    const planned = await this.plannedSteps(cluster, job, signal);
    if (runRecordId !== null && planned > usePlaybackStore.getState().simulationFrames.length) {
      useClusterRunStore.getState().update({ status: "finishing", message: "The run ended before it was watched: loading its frames from the entry..." });
      usePlaybackStore.getState().applyMergedSimulationFrames(await framesOfRun(cluster.client, entry.campaignId, runRecordId, signal));
    }
    if (this.simulationJob !== task) {
      return;
    }
    useClusterRunStore.getState().update({ status: "done", message: `Finished: ${usePlaybackStore.getState().simulationFrames.length} frames.` });
    if (runRecordId !== null) {
      const target: WorkbenchTarget = { page: "simulation", campaignId: entry.campaignId, taskId: entry.taskId, step: "simulation", runRecordId };
      PAGE_STORES.simulation.getState().setLoaded(target, null);
      if (!task.ownEntry) {
        // A followed run of another page or section: its input and setup come with it, so it can run again.
        await this.loadTarget(target, { quiet: true });
      }
    } else {
      PAGE_STORES.simulation.getState().setStatus("shown", null, null);
    }
  }

  private async plannedSteps(cluster: WorkbenchCluster, job: JobView, signal: AbortSignal): Promise<number> {
    const result = isRecord(job.result) ? job.result : {};
    if (result.trajectories === undefined || result.trajectories === null) {
      return 0;
    }
    try {
      const trajectories = await readResultField(cluster.client, result.trajectories, { signal });
      return isRecord(trajectories) && Array.isArray(trajectories.scene_list) ? trajectories.scene_list.length : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Watches a simulation job: its status in the run store, its frames in the simulation stream,
   * observed on its instance topic at the run store's speed. Resolves with the job once it
   * succeeded, null when it ended otherwise (the run store says why).
   */
  private async watchSimulation(cluster: WorkbenchCluster, task: PageTask, follow: (onProgress: (event: JobProgressEvent) => void) => Promise<JobView>): Promise<JobView | null> {
    const frames = new FrameBuffer(INSTANCE_FRAMES_KEPT);
    let watchedKey: string | null = null;
    let addressOf: string | null = null;
    let unwatch: () => void = () => {};
    const stopWatching = () => {
      unwatch();
      unwatch = () => {};
      this.simulationWatcher = null;
    };
    const current = () => this.simulationJob === task;
    try {
      const job = await follow(({ job, status }) => {
        if (!current()) {
          return;
        }
        const running = job.state === "leased" || job.state === "running";
        useClusterRunStore.getState().update({
          jobId: job.job_id,
          workerNodeId: job.lease_owner,
          ...(job.state === "queued" ? { status: "queued" } : running ? { status: "running", message: status?.message ?? "Running on the cluster" } : {}),
          ...attendedRunDetail(status?.detail),
        });
        if (running && job.lease_owner && job.lease_owner !== addressOf) {
          // Where Mission Planner reaches the job's vessels: the worker node's address as the control node sees it
          addressOf = job.lease_owner;
          void cluster.client
            .getWorkerNode(job.lease_owner)
            .then((workerNode) => current() && useClusterRunStore.getState().update({ workerNodeAddress: workerNode.address ?? null }))
            .catch(() => undefined);
        }
        const key = running && job.lease_owner ? `${job.lease_owner}/${jobInstanceName(job.job_id, job.attempt)}` : null;
        if (key === null || key === watchedKey || cluster.channel === null) {
          return;
        }
        stopWatching();
        watchedKey = key;
        const watcher = new LiveTopicWatcher(cluster.channel, instanceTopic(job.lease_owner as string, jobInstanceName(job.job_id, job.attempt)), instanceReducer, {
          speed: useClusterRunStore.getState().speed,
        });
        this.simulationWatcher = watcher;
        unwatch = watcher.subscribe(() => {
          const data = watcher.getState().data;
          if (data && current()) {
            usePlaybackStore.getState().applyMergedSimulationFrames(frames.sync(data.frames, data.frameCount));
          }
        });
      });
      if (!current()) {
        return null;
      }
      if (job.state !== "succeeded") {
        useClusterRunStore.getState().update({ status: job.state === "cancelled" ? "stopped" : "failed", message: jobFailureMessage(job) });
        return null;
      }
      return job;
    } finally {
      stopWatching();
    }
  }

  /**
   * Runs a simulation as one direct job, for trajectories the page has no input for (the entry
   * route needs one). A run that ended before the observation reached its worker node is monitored
   * over its result trajectories.
   */
  async runSimulation(submission: JobSubmission, colregsConstraintsContent: string): Promise<void> {
    this.abortTask(this.simulationJob);
    this.cancelLoad("simulation");
    const run = useClusterRunStore.getState();
    const cluster = this.access().cluster;
    const blocker = this.blocker(submission.job_type, jobComponents(submission.job_type, submission.payload));
    if (cluster === null || blocker !== null) {
      run.update({ status: "failed", jobId: null, workerNodeId: null, phase: null, groundControlPorts: {}, vesselStates: {}, workerNodeAddress: null, message: blocker ?? "No cluster is selected." });
      return;
    }
    const task = this.newTask(false);
    this.simulationJob = task;
    const signal = task.controller.signal;
    usePlaybackStore.getState().clearSimulationTrajectories();
    PAGE_STORES.simulation.getState().setStatus("running", null, null);
    run.update({ status: "queued", jobId: null, workerNodeId: null, phase: null, groundControlPorts: {}, vesselStates: {}, workerNodeAddress: null, message: "Waiting for a free slot on the cluster..." });
    try {
      const job = await this.watchSimulation(cluster, task, (onProgress) => runClusterJob(cluster, submission, { signal, onProgress }));
      if (job === null) {
        return;
      }
      const result = isRecord(job.result) ? job.result : {};
      const trajectories = await readResultField(cluster.client, result.trajectories, { signal });
      const planned = isRecord(trajectories) && Array.isArray(trajectories.scene_list) ? trajectories.scene_list.length : 0;
      const shown = usePlaybackStore.getState().simulationFrames.length;
      if (planned > shown && isRecord(trajectories) && this.blocker(MONITORING_JOB) === null) {
        useClusterRunStore.getState().update({ status: "finishing", message: "The run ended before it was watched: monitoring its result on the cluster..." });
        const monitorJob = await runClusterJob(cluster, monitoringSubmission(trajectories, colregsConstraintsContent, job.job_id), { signal });
        if (monitorJob.state === "succeeded" && this.simulationJob === task) {
          usePlaybackStore.getState().applyMergedSimulationFrames(await monitoredFrames(cluster, monitorJob, signal));
        }
      }
      if (this.simulationJob === task) {
        useClusterRunStore.getState().update({ status: "done", message: `Finished: ${usePlaybackStore.getState().simulationFrames.length} frames.` });
        PAGE_STORES.simulation.getState().setStatus("shown", null, null);
      }
    } catch (error) {
      this.simulationFailure(error, task);
    } finally {
      if (this.simulationJob === task) {
        this.simulationJob = null;
      }
    }
  }

  /** Changes the pace a running kinematic simulation is watched and run at; an ArduPilot run keeps its speedup (the watch speed only thins its frames). */
  setSimulationSpeed(speed: number): void {
    useClusterRunStore.getState().update({ speed });
    this.simulationWatcher?.configure({ speed });
  }

  /** The operator's Start of an attended run that reported it is ready. */
  async startSimulation(): Promise<void> {
    const { jobId } = useClusterRunStore.getState();
    const cluster = this.access().cluster;
    if (jobId === null || cluster === null) {
      return;
    }
    try {
      await cluster.client.startJob(jobId);
      useClusterRunStore.getState().update({ message: "Starting the run..." });
    } catch (error) {
      useClusterRunStore.getState().update({ message: `The run did not start: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  stopSimulation(byUser = false): void {
    if (this.simulationJob !== null) {
      this.abortTask(this.simulationJob, byUser);
      useClusterRunStore.getState().update({ status: "stopped", message: "Stopped." });
      PAGE_STORES.simulation.getState().setStatus("idle", null, null);
    }
    this.simulationJob = null;
  }

  // Targets from Campaign History and the pages' own loaded entries

  /**
   * Shows a target on its page: follows the running job when the target is live (scene previews,
   * trajectory previews, a simulation watched at the run store's speed), else loads the output.
   * The page's own run, if any, is stopped first: the page shows one thing.
   */
  async openTarget(target: WorkbenchTarget): Promise<void> {
    if (target.live) {
      await this.followTarget(target);
      return;
    }
    await this.loadTarget(target);
  }

  private async followTarget(target: WorkbenchTarget): Promise<void> {
    const cluster = this.access().cluster;
    if (cluster === null) {
      PAGE_STORES[target.page].getState().setStatus("failed", "No cluster is selected.", null);
      return;
    }
    const entry = { campaignId: target.campaignId, taskId: target.taskId };
    const page = PAGE_STORES[target.page].getState();
    const task = this.newTask(false, target.campaignId);
    void cluster.client
      .getCampaign(target.campaignId, task.controller.signal)
      .then((campaign) => {
        task.workbenchEntry = campaign.kind === "workbench";
      })
      .catch(() => undefined);
    page.setStatus("following", "Following the running entry...", target.campaignId);
    switch (target.page) {
      case "edgeCaseGeneration": {
        this.abortTask(this.edgeCaseGenerationJob);
        this.edgeCaseGenerationJob = task;
        clearPageOutput("edgeCaseGeneration");
        useEdgeCaseGenerationStore.getState().setRunning({ message: null, progress: null });
        try {
          await this.followEdgeCaseGenerationTask(cluster, entry, task);
        } catch (error) {
          this.edgeCaseGenerationFailure(error, task);
        } finally {
          if (this.edgeCaseGenerationJob === task) {
            this.edgeCaseGenerationJob = null;
            useEdgeCaseGenerationStore.getState().setRunning(null);
          }
        }
        return;
      }
      case "sceneGeneration": {
        this.stopScenes();
        const requestId = `follow-${target.campaignId}-${target.taskId}`;
        this.sceneJobs.set(requestId, task);
        useScenePlaybackStore.getState().setActiveSceneGenerationRequestId(requestId);
        try {
          const outcome = await this.followSceneTask(cluster, requestId, entry, task, false);
          if (!outcome.ok) {
            this.sceneFailure(new Error(outcome.message), task);
          }
        } catch (error) {
          if (isGone(error)) {
            this.clearPage("sceneGeneration", "The entry was deleted.");
          } else {
            this.sceneFailure(error, task);
          }
        } finally {
          this.sceneJobs.delete(requestId);
          if (useScenePlaybackStore.getState().activeSceneGenerationRequestId === requestId) {
            useScenePlaybackStore.getState().setActiveSceneGenerationRequestId(null);
          }
        }
        return;
      }
      case "trajectoryGeneration": {
        this.abortTask(this.trajectoryJob);
        const requestId = `follow-${target.campaignId}-${target.taskId}`;
        this.trajectoryJob = task;
        useTrajectoryPlaybackStore.getState().clearPreviewFrames();
        useTrajectoryGenerationStore.getState().startRun(requestId);
        try {
          await this.followTrajectoryTask(cluster, requestId, entry, task);
        } catch (error) {
          this.trajectoryFailure(requestId, error, task);
        } finally {
          if (this.trajectoryJob === task) {
            this.trajectoryJob = null;
          }
        }
        return;
      }
      case "simulation": {
        this.abortTask(this.simulationJob);
        this.simulationJob = task;
        usePlaybackStore.getState().clearSimulationTrajectories();
        useClusterRunStore.getState().update({ status: "queued", jobId: null, workerNodeId: null, phase: null, groundControlPorts: {}, vesselStates: {}, workerNodeAddress: null, message: "Following the running entry..." });
        try {
          await this.followSimulationTask(cluster, entry, task);
        } catch (error) {
          this.simulationFailure(error, task);
        } finally {
          if (this.simulationJob === task) {
            this.simulationJob = null;
          }
        }
      }
    }
  }

  /**
   * Loads a target's output on its page. With `quiet`, a failure other than a deleted entry
   * leaves the page as it is (a page refreshing its loaded entry after a reload).
   */
  async loadTarget(target: WorkbenchTarget, options: { quiet?: boolean } = {}): Promise<void> {
    const cluster = this.access().cluster;
    const page = PAGE_STORES[target.page];
    if (cluster === null) {
      if (!options.quiet) {
        page.getState().setStatus("failed", "No cluster is selected.", null);
      }
      return;
    }
    this.cancelLoad(target.page);
    const controller = new AbortController();
    this.loads.set(target.page, controller);
    if (!options.quiet) {
      // The page shows one thing: it stops following its own run (which goes on as an entry of Campaign History).
      this.releasePage(target.page);
      page.getState().setStatus("loading", "Loading the entry's output...", target.campaignId);
    }
    try {
      const loaded = await loadEntryOutput(cluster.client, target, { signal: controller.signal });
      if (controller.signal.aborted) {
        return;
      }
      await this.showLoaded(target, loaded);
      if (loaded.step === "simulation" && !loaded.monitored && !controller.signal.aborted) {
        await this.judgeLoadedRun(cluster, target, loaded, controller.signal);
      }
    } catch (error) {
      if (controller.signal.aborted || isAbort(error)) {
        return;
      }
      if (isGone(error)) {
        this.clearPage(target.page, "The entry was deleted, so the page no longer shows it.");
      } else if (!options.quiet) {
        page.getState().setStatus("failed", `The entry's output could not be loaded: ${describe(error)}`, null);
      }
    } finally {
      if (this.loads.get(target.page) === controller) {
        this.loads.delete(target.page);
      }
    }
  }

  private async showLoaded(target: WorkbenchTarget, loaded: LoadedOutput): Promise<void> {
    switch (loaded.step) {
      case "edge_case_generation":
        showLoadedEdgeCaseGeneration(target, loaded);
        return;
      case "scene_generation":
        showLoadedScene(target, loaded);
        return;
      case "trajectory_generation":
        showLoadedTrajectories(target, loaded);
        return;
      case "simulation": {
        if (loaded.scenario !== null) {
          await this.hooks.loadSimulationInput(JSON.stringify(loaded.scenario), `run_${target.campaignId}_${target.taskId}.json`, loaded.frames);
          if (loaded.input !== null) {
            PAGE_STORES.simulation.getState().setInput({ label: loaded.input.label, origin: "history", ref: loaded.input.ref, source: loaded.input.source });
          }
        } else {
          usePlaybackStore.getState().clearSimulationTrajectories();
          usePlaybackStore.getState().applyMergedSimulationFrames(loaded.frames);
        }
        this.hooks.fillSetup(loaded);
        usePlaybackStore.getState().requestAutoFit();
        PAGE_STORES.simulation.getState().setLoaded({ ...target, runRecordId: loaded.runRecord.run_record_id, taskPath: loaded.taskPath }, null);
      }
    }
  }

  /**
   * The monitor's judgment of a run the page already shows from its state log: a job of the monitor
   * over the state log, which takes a while. The page says how far it is, and the judged frames
   * replace the recorded ones. When they do not come, the run stays shown as it was recorded.
   */
  private async judgeLoadedRun(cluster: WorkbenchCluster, target: WorkbenchTarget, loaded: LoadedRun, signal: AbortSignal): Promise<void> {
    const page = PAGE_STORES.simulation.getState();
    const runRecordId = loaded.runRecord.run_record_id;
    const shown = () => {
      const now = PAGE_STORES.simulation.getState().loaded;
      return !signal.aborted && now !== null && now.campaignId === target.campaignId && now.runRecordId === runRecordId;
    };
    const say = (text: string) => {
      if (shown()) {
        PAGE_STORES.simulation.getState().setNote({ tone: "busy", text: `${text} The run is shown as it was recorded meanwhile.` });
      }
    };
    page.setNote({ tone: "busy", text: "Asking the monitor to judge the run... The run is shown as it was recorded meanwhile." });
    try {
      const frames = await this.runFrames(cluster.client, target.campaignId, runRecordId, signal, say);
      if (shown()) {
        this.hooks.replaceRunFrames(frames);
        PAGE_STORES.simulation.getState().setNote(null);
      }
    } catch (error) {
      if (signal.aborted || isAbort(error)) {
        return;
      }
      if (shown()) {
        PAGE_STORES.simulation.getState().setNote({ tone: "warning", text: `The run is shown without the monitor's judgment: ${describe(error)}` });
      }
    }
  }

  /** A load still under way for the page no longer counts: a run or another load replaces it. */
  private cancelLoad(page: WorkbenchPage): void {
    this.loads.get(page)?.abort();
    this.loads.delete(page);
  }

  /** The page stops following its own trajectory planning or simulation run, so what it loads next is not overwritten. */
  private releasePage(page: WorkbenchPage): void {
    if (page === "edgeCaseGeneration" && this.edgeCaseGenerationJob !== null) {
      this.abortTask(this.edgeCaseGenerationJob);
      this.edgeCaseGenerationJob = null;
      useEdgeCaseGenerationStore.getState().setRunning(null);
    } else if (page === "trajectoryGeneration" && this.trajectoryJob !== null) {
      this.abortTask(this.trajectoryJob);
      this.trajectoryJob = null;
      useTrajectoryGenerationStore.getState().markStopped();
    } else if (page === "simulation") {
      this.stopSimulation();
    }
  }

  /** The loaded entry is gone: the page drops its output (its input stays). */
  clearPage(page: WorkbenchPage, message: string | null): void {
    clearPageOutput(page);
    if (page === "simulation") {
      useClusterRunStore.getState().update({ status: "idle", jobId: null, workerNodeId: null, phase: null, groundControlPorts: {}, vesselStates: {}, workerNodeAddress: null, message: null });
    }
    PAGE_STORES[page].getState().clearLoaded(message);
  }

  /** Stops everything this driver follows (the workbench is closed or switched to another cluster). */
  stopAll(): void {
    this.abortTask(this.edgeCaseGenerationJob);
    this.edgeCaseGenerationJob = null;
    this.stopScenes();
    this.abortTask(this.trajectoryJob);
    this.trajectoryJob = null;
    this.previewMonitorJob?.abort();
    this.stopSimulation();
    for (const controller of this.loads.values()) {
      controller.abort();
    }
    this.loads.clear();
  }

  private dispatchTrajectoryResult(requestId: string, errorMessage: string): void {
    this.dispatch({ kind: "trajectory_generation_result", requestId, trajectoryData: null, valid: false, complete: null, errorMessage });
  }
}


/** Follows the previews of a job on the pool of whichever worker node holds it, switching worker nodes on a retry. */
class PreviewFollower {
  private readonly cluster: WorkbenchCluster;
  private readonly kind: PoolKind;
  private readonly onPreview: (preview: SceneSample | TrajectoryPreview) => void;
  private watched: string | null = null;
  private unwatch: () => void = () => {};

  constructor(cluster: WorkbenchCluster, kind: PoolKind, onPreview: (preview: SceneSample | TrajectoryPreview) => void) {
    this.cluster = cluster;
    this.kind = kind;
    this.onPreview = onPreview;
  }

  follow({ job }: JobProgressEvent, wanted: boolean): void {
    const key = previewKey(job);
    if (!wanted || this.cluster.channel === null || key === null) {
      if (!wanted || key === null) {
        this.stop();
      }
      return;
    }
    if (key === this.watched) {
      return;
    }
    this.stop();
    this.watched = key;
    this.unwatch = watchPoolPreviews(this.cluster.channel, job.lease_owner as string, this.kind, poolRequestId(job), this.onPreview);
  }

  stop(): void {
    this.unwatch();
    this.unwatch = () => {};
    this.watched = null;
  }
}

function previewKey(job: JobView): string | null {
  if ((job.state !== "leased" && job.state !== "running") || !job.lease_owner) {
    return null;
  }
  return `${job.lease_owner}/${poolRequestId(job)}`;
}

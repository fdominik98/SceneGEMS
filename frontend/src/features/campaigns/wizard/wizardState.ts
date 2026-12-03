import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import type { ConfigArtifactRef, InputItemSource, StepMonitor } from "../../../domain/cluster/campaignApi";
import { IMPLIED_STEPS, type CampaignStep } from "../../../domain/cluster/schemas";
import { DEFAULT_EDGE_CASE_GENERATION_TIMEOUT_S, DEFAULT_MAX_FECS } from "../../../domain/edgeCases/edgeCasesConfig";
import { quotasThatCount, replicasOfQuotas } from "./quotaReplicas";
import { normalizeSteps } from "./stepPlan";

/**
 * The state of the create wizard. It holds what the operator entered, in plain JSON, and leaves
 * out everything the control node derives: `configBuilder.ts` turns it into the campaign config, and the
 * stored draft survives a reload (one per browser).
 */

export const WIZARD_STEPS = ["steps", "input", "domain", "edgeCaseGeneration", "scenes", "trajectories", "runs", "resources", "policy", "review"] as const;
export type WizardStepId = (typeof WIZARD_STEPS)[number];

export const WIZARD_STEP_LABELS: Record<WizardStepId, string> = {
  steps: "Steps",
  input: "Input",
  domain: "Domain",
  edgeCaseGeneration: "Edge case generation",
  scenes: "Scene generation",
  trajectories: "Trajectory generation",
  runs: "Simulation",
  resources: "Resources",
  policy: "Policy",
  review: "Review",
};

/** Values by parameter key; a key that is absent is left out of the config. */
export type ParamValues = Record<string, unknown>;

/** The most new tries a step's task may get (`MAX_FAILURE_BUDGET` of the config). */
export const MAX_FAILURE_BUDGET = 20;
/** New tries of a failed or timed-out task unless set otherwise: three tries in all. */
export const DEFAULT_FAILURE_BUDGET = 2;
/** The most replicas a step may have (`MAX_REPLICAS` of the config). */
export const MAX_REPLICAS = 100;
/** A step's replicas unless set otherwise. */
export const DEFAULT_REPLICAS = 1;
/** The most independent scopes of a campaign's edge case generation (`MAX_EDGE_CASE_GENERATION_SCOPES` of the config). */
export const MAX_EDGE_CASE_GENERATION_SCOPES = 20;

export interface ScopeEntryDraft {
  id: string;
  /** Class ids of the catalog. */
  classes: string[];
  /** Folder patterns (no slash) or class id patterns (with a slash), shell wildcards. */
  patterns: string[];
}

/** How long an uploaded file stays on the control node unless a campaign uses it (`artifact_reference.expires_at` of an upload). */
export const UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;

/**
 * Where a functional scenario taken from Campaign History came from: a FEC an edge case generation found. The
 * config's `input.functional_scenarios` has no source, so this stays in the draft (the page shows it).
 */
export interface ScenarioSource {
  campaign_id: string;
  /** The entry's name when it was picked. */
  entry: string;
  /** The generated FEC, `generated/0.0/00012`. */
  fec_id: string;
}

/** A functional scenario for scene generation, uploaded as a file or taken from Campaign History: a class of its own, `scenario/<name>`. */
export interface ScenarioFileDraft {
  id: string;
  /** The file's name as it was picked; for a FEC of Campaign History, the FEC and its entry. */
  fileName: string;
  /** Set for a FEC an edge case generation of Campaign History found; absent for a file. */
  source?: ScenarioSource;
  /** The scenario's name in the campaign (the class id is `scenario/<name>`). */
  name: string;
  ref: ConfigArtifactRef;
  /** When the file was uploaded (ms since the epoch); it expires 24 hours later unless a campaign uses it. Null for a file of an entry of Campaign History, which the control node keeps. */
  uploadedAt: number | null;
}

/** A scene (trajectory generation) or a trajectory set (simulation) a campaign starts from. */
export interface InputItemDraft {
  id: string;
  name: string;
  ref: ConfigArtifactRef;
  source: InputItemSource;
  /** Set for an uploaded file; null for an output of Campaign History, which the control node keeps. */
  uploadedAt: number | null;
}

export interface InputDraft {
  scenarios: ScenarioFileDraft[];
  items: InputItemDraft[];
}

/** The edge case generation of a campaign that starts with it: its specification, scopes, replicas and limits. */
export interface EdgeCaseGenerationDraft {
  /** The metamodel and the well-formedness constraints (the first part of a FEC specification). */
  specification: string;
  /** Where the text came from (the control node's default, a file), null for one written here. Not written to the config. */
  specificationLabel: string | null;
  /** The independent scopes, each run on its own (1 to `MAX_EDGE_CASE_GENERATION_SCOPES`). */
  scopes: string[];
  /** Each scope's edge case generation stops at this many FECs; null for every FEC. */
  maxFecs: number | null;
  /** The time limit of each scope's edge case generation, each try. */
  timeoutS: number | null;
  /** How often each scope is generated, each time with another seed; null while the box is empty. */
  replicas: number | null;
  /** New tries of a failed edge case generation; null while the box is empty. */
  failureBudget: number | null;
}

export interface DomainDraft {
  /** False: the fields stay out of the config and the control node's defaults apply. */
  custom: boolean;
  colregsConstants: string;
  vesselTypes: string;
  obstacleTypes: string;
  enforceLowTcpa: boolean;
}

/**
 * The replicas, tries and time limits of one step's tasks (config format 4): the step runs as many tasks as it has
 * replicas, each with a seed of its own, and a task that fails or times out starts over, up to the failure budget,
 * each try with the same time limit. A number is null while its box is empty.
 */
export interface StepLimitsDraft {
  /** The tasks of the step per FEC (the first step) or per finished task of the step before. */
  replicas: number | null;
  timeoutS: number | null;
  /** New tries of a failed or timed-out task of the step, its monitor included. */
  failureBudget: number | null;
  /** The time limit of the step's post hoc monitor, each try; only used while the step is monitored post hoc. */
  monitorTimeoutS: number | null;
}

export interface TrajectoriesDraft extends StepLimitsDraft {
  generator: string;
  /** The generator's own parameters (search parameters, or the straight generator's timespan). */
  parameters: ParamValues;
}

/** The simulation step's limits; an empty run timeout means each stack's own default. */
export interface ExecutionDraft extends StepLimitsDraft {
  /** The time limit of the calibration, each try; only used while a run has repeats. */
  calibrationTimeoutS: number | null;
}

export interface RunDraft {
  id: string;
  name: string;
  stackId: string;
  monitor: string;
  earlyStop: boolean;
  seed: number | null;
  repeats: number | null;
  /** Parameters of the stack itself (`dt`, `steps`). */
  stackParameters: ParamValues;
  /** Parameter groups by key; a group that is absent is left out and derived per scene. */
  groups: Record<string, ParamValues>;
  windVector: number[] | null;
  waves: ParamValues | null;
}

export type RetentionPolicy = "all" | "failures" | "verdicts_only";

export interface PolicyDraft {
  retention: RetentionPolicy;
  keepFrames: boolean;
  seed: number | null;
  /** No new tasks of the first step after this many. */
  maxTasks: number | null;
  maxFailedVerdicts: number | null;
  maxDurationS: number | null;
}

export interface WizardDraft {
  name: string;
  description: string;
  /** The consecutive part of the chain the campaign runs. */
  steps: CampaignStep[];
  /** The monitor after scene generation: post hoc judges each scene as a one-scene log. */
  sceneMonitor: StepMonitor;
  /** The monitor after trajectory generation: post hoc judges the planned trajectories. */
  trajectoryMonitor: StepMonitor;
  /** Catalog classes; only used when the campaign starts with scene generation. */
  scope: ScopeEntryDraft[];
  /** Uploaded scenario files and the items of earlier outputs or uploaded files. */
  input: InputDraft;
  /** Only used when the campaign starts with the edge case generation. */
  edgeCaseGeneration: EdgeCaseGenerationDraft;
  domain: DomainDraft;
  /** Only used when the campaign generates scenes. */
  scenes: StepLimitsDraft;
  trajectories: TrajectoriesDraft;
  runs: RunDraft[];
  /** The simulation step's limits, the same for every run. */
  execution: ExecutionDraft;
  policy: PolicyDraft;
  /**
   * The quotas of a stored draft or loaded config that differed, ascending: format 4 has none, so the largest became
   * the replicas of scene generation, and the review says so. Null otherwise.
   */
  mergedQuotas: number[] | null;
}

/** The queue depth stages and the config's defaults (`QueueDepthCaps`). */
export const QUEUE_DEPTH_DEFAULTS: Record<string, number> = {
  generate_scene: 16,
  generate_trajectories: 16,
  simulate: 32,
  monitor: 32,
  calibrate: 8,
};

export const DEFAULT_SCENE_GENERATION_TIMEOUT_S = 60;
export const DEFAULT_TRAJECTORY_TIMEOUT_S = 1800;
export const DEFAULT_MONITOR_TIMEOUT_S = 600;
export const DEFAULT_CALIBRATION_TIMEOUT_S = 600;
export const DEFAULT_CAMPAIGN_SEED = 0;

let idCounter = 0;

/** An id for a list entry of the draft (stable while the entry exists). */
export function newEntryId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

export function emptyScopeEntry(): ScopeEntryDraft {
  return { id: newEntryId("scope"), classes: [], patterns: [] };
}

/** A step's limits before the operator changes them; `timeoutS` is the step's own default time limit (null: none of its own). */
export function defaultStepLimits(timeoutS: number | null): StepLimitsDraft {
  return { replicas: DEFAULT_REPLICAS, timeoutS, failureBudget: DEFAULT_FAILURE_BUDGET, monitorTimeoutS: DEFAULT_MONITOR_TIMEOUT_S };
}

export function emptyEdgeCaseGeneration(): EdgeCaseGenerationDraft {
  return {
    specification: "",
    specificationLabel: null,
    scopes: [""],
    maxFecs: DEFAULT_MAX_FECS,
    timeoutS: DEFAULT_EDGE_CASE_GENERATION_TIMEOUT_S,
    replicas: DEFAULT_REPLICAS,
    failureBudget: DEFAULT_FAILURE_BUDGET,
  };
}

export function emptyRun(stackId = "", monitor = "post_hoc"): RunDraft {
  return {
    id: newEntryId("run"),
    name: "",
    stackId,
    monitor,
    earlyStop: false,
    seed: null,
    repeats: 1,
    stackParameters: {},
    groups: {},
    windVector: null,
    waves: null,
  };
}

export function emptyDraft(): WizardDraft {
  return {
    name: "",
    description: "",
    // The chain without the edge case generation, which a campaign runs only when asked to
    steps: [...IMPLIED_STEPS],
    sceneMonitor: "empty",
    trajectoryMonitor: "empty",
    scope: [emptyScopeEntry()],
    input: { scenarios: [], items: [] },
    edgeCaseGeneration: emptyEdgeCaseGeneration(),
    domain: {
      custom: false,
      colregsConstants: "",
      vesselTypes: "",
      obstacleTypes: "",
      enforceLowTcpa: false,
    },
    scenes: defaultStepLimits(DEFAULT_SCENE_GENERATION_TIMEOUT_S),
    trajectories: { generator: "monitor_driven_rrt", parameters: {}, ...defaultStepLimits(DEFAULT_TRAJECTORY_TIMEOUT_S) },
    runs: [emptyRun()],
    execution: { ...defaultStepLimits(null), calibrationTimeoutS: DEFAULT_CALIBRATION_TIMEOUT_S },
    policy: { retention: "all", keepFrames: false, seed: DEFAULT_CAMPAIGN_SEED, maxTasks: null, maxFailedVerdicts: null, maxDurationS: null },
    mergedQuotas: null,
  };
}

export interface WizardState {
  step: WizardStepId;
  draft: WizardDraft;
  /** Steps the operator has left at least once (they show their problems in the stepper). */
  visited: WizardStepId[];
  /** Where the draft came from when another section put it here (the config of an entry of Campaign History); not stored. */
  notice: string | null;
  setStep: (step: WizardStepId) => void;
  /** Applies a change to the draft; the function gets a copy it may change in place. */
  update: (change: (draft: WizardDraft) => void) => void;
  /** Starts over from another draft (a preset, a stored config): the first page, nothing visited yet. `notice` says where it came from. */
  replaceDraft: (draft: WizardDraft, notice?: string) => void;
  reset: () => void;
}

export const WIZARD_STORAGE_KEY = "scenegems:campaign-wizard";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** The generator parameter the wizard hides: the search's own time limit, which the step's timeout replaces. */
export const HIDDEN_SEARCH_PARAMETER = "timeout";

/** The parameters of a generator without the search's own timeout (a draft or config of an older build may hold one). */
export function withoutHiddenParameters(parameters: ParamValues): ParamValues {
  const { [HIDDEN_SEARCH_PARAMETER]: _hidden, ...rest } = parameters;
  void _hidden;
  return rest;
}

/** An entry of a list of the draft without the per-FEC failure budget and quota drafts held before both moved to the steps. */
function withoutEntryLimits<T extends object>(entry: T): T {
  const { failureBudget: _budget, quota: _quota, ...rest } = entry as T & { failureBudget?: unknown; quota?: unknown };
  void _budget;
  void _quota;
  return rest as unknown as T;
}

/** The parts of a stored draft that may still hold what drafts of before had: quotas of cases, the one scope, a case limit. */
interface StoredCasesDraft {
  scope?: { classes?: unknown[]; patterns?: unknown[]; quota?: unknown }[];
  input?: { scenarios?: { quota?: unknown }[] };
  edgeCaseGeneration?: { quota?: unknown };
}

/** The edge case generation of a stored draft with its scopes (a draft of before holds one scope as text) and without a quota. */
function storedEdgeCaseGeneration(stored: unknown): EdgeCaseGenerationDraft {
  const base = emptyEdgeCaseGeneration();
  const { scope, quota: _quota, ...rest } = (stored ?? {}) as Partial<EdgeCaseGenerationDraft> & { scope?: unknown; quota?: unknown };
  void _quota;
  const given: unknown[] = Array.isArray(rest.scopes) ? rest.scopes : [scope];
  const scopes = given.filter((text): text is string => typeof text === "string");
  return { ...base, ...rest, scopes: scopes.length > 0 ? scopes : base.scopes };
}

/** The policy of a stored draft: the case limit of before is the limit on the first step's tasks now. */
function storedPolicy(stored: unknown): PolicyDraft {
  const { maxCases, ...rest } = (stored ?? {}) as Partial<PolicyDraft> & { maxCases?: number | null };
  return { ...emptyDraft().policy, ...(maxCases === undefined ? {} : { maxTasks: maxCases }), ...rest };
}

/**
 * A draft stored before each step had its own limits (it has no `scenes`) with them: the scene generation
 * timeout moves out of the domain, and the edge case generation's failure budget (which was every generated FEC's)
 * starts from the default.
 */
function withStepLimits(draft: Partial<WizardDraft>): Partial<WizardDraft> {
  if (draft.scenes) {
    return draft;
  }
  const { sceneGenerationTimeoutS, ...domain } = (draft.domain ?? {}) as Partial<DomainDraft> & { sceneGenerationTimeoutS?: number | null };
  const scenes = defaultStepLimits(sceneGenerationTimeoutS === undefined ? DEFAULT_SCENE_GENERATION_TIMEOUT_S : sceneGenerationTimeoutS);
  const edgeCaseGeneration = draft.edgeCaseGeneration ? { ...draft.edgeCaseGeneration, failureBudget: DEFAULT_FAILURE_BUDGET } : draft.edgeCaseGeneration;
  return { ...draft, domain: domain as DomainDraft, scenes, edgeCaseGeneration };
}

/** The persisted draft with every section present (a draft stored by an older build may lack newer fields). */
export function normalizeDraft(stored: unknown): WizardDraft {
  const base = emptyDraft();
  if (!stored || typeof stored !== "object") {
    return base;
  }
  const before = stored as StoredCasesDraft;
  const draft = withStepLimits(stored as Partial<WizardDraft>);
  // A draft saved before Phase 6 has no steps: it was the full chain
  const steps = Array.isArray(draft.steps) ? normalizeSteps(draft.steps) : base.steps;
  // A draft of the current shape states no quota, so nothing here changes it
  const quotas = replicasOfQuotas(
    quotasThatCount(steps, {
      scope: (before.scope ?? []).map((entry) => ({ named: (entry.classes?.length ?? 0) + (entry.patterns?.length ?? 0) > 0, quota: entry.quota })),
      scenarios: (before.input?.scenarios ?? []).map((scenario) => scenario.quota),
      edgeCaseGeneration: before.edgeCaseGeneration?.quota,
    })
  );
  const trajectories = { ...base.trajectories, ...(draft.trajectories ?? {}) };
  return {
    name: typeof draft.name === "string" ? draft.name : base.name,
    description: typeof draft.description === "string" ? draft.description : base.description,
    steps,
    sceneMonitor: draft.sceneMonitor === "post_hoc" ? "post_hoc" : "empty",
    trajectoryMonitor: draft.trajectoryMonitor === "post_hoc" ? "post_hoc" : "empty",
    scope: Array.isArray(draft.scope) && draft.scope.length > 0 ? draft.scope.map(withoutEntryLimits) : base.scope,
    input: {
      scenarios: Array.isArray(draft.input?.scenarios) ? draft.input.scenarios.map(withoutEntryLimits) : base.input.scenarios,
      items: Array.isArray(draft.input?.items) ? draft.input.items : base.input.items,
    },
    edgeCaseGeneration: storedEdgeCaseGeneration(draft.edgeCaseGeneration),
    domain: { ...base.domain, ...(draft.domain ?? {}) },
    scenes: { ...base.scenes, ...(draft.scenes ?? {}), ...(quotas.replicas === undefined ? {} : { replicas: quotas.replicas }) },
    trajectories: { ...trajectories, parameters: withoutHiddenParameters(trajectories.parameters ?? {}) },
    runs: Array.isArray(draft.runs) && draft.runs.length > 0 ? draft.runs.map((run) => ({ ...emptyRun(), ...run })) : base.runs,
    execution: { ...base.execution, ...(draft.execution ?? {}) },
    policy: storedPolicy(draft.policy),
    mergedQuotas: quotas.differing ?? (Array.isArray(draft.mergedQuotas) ? draft.mergedQuotas : base.mergedQuotas),
  };
}

/** The step id a build before Phase 6 stored for the scope page is the input page now. */
const LEGACY_STEP_IDS: Record<string, WizardStepId> = { scope: "input" };

function knownStep(value: unknown): WizardStepId | null {
  if (typeof value !== "string") {
    return null;
  }
  const mapped = LEGACY_STEP_IDS[value] ?? value;
  return WIZARD_STEPS.includes(mapped as WizardStepId) ? (mapped as WizardStepId) : null;
}

export interface StoredWizard {
  /** Null when the stored step is not one this build knows. */
  step: WizardStepId | null;
  draft: WizardDraft;
  visited: WizardStepId[];
}

/**
 * A stored wizard (version 1: the scope page and no steps, the full chain implied; version 2: a failure
 * budget per FEC and no limits per step; version 3: a quota of cases per FEC, one edge case generation scope and a
 * case limit; version 4: this shape) as the current one: legacy step ids renamed, unknown ones dropped,
 * the draft with every field present, each step's limits and replicas instead of quotas. The scope page of
 * a version 1 draft is the input page now and its new first page is not marked as visited, so the stepper
 * does not report what the operator never saw.
 */
export function migrateStoredWizard(stored: unknown): StoredWizard {
  const state = (stored && typeof stored === "object" ? stored : {}) as { step?: unknown; draft?: unknown; visited?: unknown };
  const visited = Array.isArray(state.visited) ? state.visited.map(knownStep).filter((step): step is WizardStepId => step !== null) : [];
  return { step: knownStep(state.step), draft: normalizeDraft(state.draft), visited: [...new Set(visited)] };
}

/** The wizard store, kept per browser. Tests pass an in-memory storage. */
export function createWizardStore(storage?: StateStorage) {
  return create<WizardState>()(
    persist(
      (set) => ({
        step: "steps",
        draft: emptyDraft(),
        visited: [],
        notice: null,
        setStep: (step) =>
          set((state) => ({ step, visited: state.visited.includes(state.step) ? state.visited : [...state.visited, state.step] })),
        update: (change) =>
          set((state) => {
            const draft = clone(state.draft);
            change(draft);
            return { draft };
          }),
        replaceDraft: (draft, notice) => set({ step: "steps", draft: clone(draft), visited: [], notice: notice ?? null }),
        reset: () => set({ step: "steps", draft: emptyDraft(), visited: [], notice: null }),
      }),
      {
        name: WIZARD_STORAGE_KEY,
        version: 4,
        storage: createJSONStorage(() => storage ?? localStorage),
        partialize: (state) => ({ step: state.step, draft: state.draft, visited: state.visited }),
        migrate: (stored) => {
          const migrated = migrateStoredWizard(stored);
          return { step: migrated.step ?? "steps", draft: migrated.draft, visited: migrated.visited };
        },
        merge: (persisted, current) => {
          const stored = migrateStoredWizard(persisted);
          return { ...current, step: stored.step ?? current.step, draft: stored.draft, visited: stored.visited };
        },
      }
    )
  );
}

export const useWizardStore = createWizardStore();

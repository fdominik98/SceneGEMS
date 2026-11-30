import { z } from "zod";

/**
 * Zod schemas of the control node's operator API views. They mirror
 * `backend/src/scenegems_tool/cluster/control_node/api/views.py` (worker node, job, control node status) and
 * `campaign_views.py` (campaigns, FECs, cases, verdicts, run records, events). Times are
 * ISO strings as the server sends them. Enum fields that grow with the backend (job type,
 * event kind, monitor) are plain strings; the `*_VALUES` lists name the known ones.
 */

const isoTime = z.string();
const nullableTime = isoTime.nullable();
const stringMap = z.record(z.string(), z.string());
const jsonObject = z.record(z.string(), z.unknown());

export const workerNodeStatusSchema = z.enum(["online", "draining", "offline"]);
export const jobStateSchema = z.enum(["queued", "leased", "running", "succeeded", "failed", "cancelled"]);
export const campaignDesiredStateSchema = z.enum(["running", "paused", "draining", "stopped"]);
export const campaignActualStateSchema = z.enum([
  "created",
  "running",
  "paused",
  "draining",
  "stalled",
  "stopped",
  "completed",
]);
/** partial: every case of the FEC ended and fewer than its quota completed (a control node with tries per step); abandoned: the campaign stopped it. */
export const classStateSchema = z.enum(["open", "complete", "partial", "abandoned"]);
export const pipelineStageSchema = z.enum([
  "explore_design_space",
  "generate_scene",
  "monitor_scene",
  "generate_trajectories",
  "monitor_trajectories",
  "simulate",
  "monitor",
  "calibrate",
  "verdict",
]);
export const caseStateSchema = z.enum(["active", "complete", "dropped", "failed", "cancelled"]);
export const verdictStateSchema = z.enum(["passed", "failed", "unmonitored"]);

// Phase 6: partial campaigns (design doc 6.3). The chain a campaign runs a consecutive part of, in order.
// The design space exploration enumerates the FECs of a specification and scope; it has no monitor and no verdicts.
export const CAMPAIGN_STEPS = ["design_space_exploration", "scene_generation", "trajectory_generation", "simulation"] as const;
export const campaignStepSchema = z.enum(CAMPAIGN_STEPS);
/** The steps of a config or an entry that names none (format 1, a control node before Phase 6): the chain before the design space exploration. */
export const IMPLIED_STEPS = ["scene_generation", "trajectory_generation", "simulation"] as const;
/** The step a verdict belongs to: `scene` and `trajectories` verdicts have run index 0. */
export const verdictStepSchema = z.enum(["scene", "trajectories", "simulation"]);
export const campaignKindSchema = z.enum(["campaign", "workbench"]);
export const CAMPAIGN_ORIGINS = ["wizard", "cli", "design_space_exploration", "scene_generation", "trajectory_generation", "simulation", "live_session"] as const;
export const campaignOriginSchema = z.enum(CAMPAIGN_ORIGINS);
/** Where a run record came from: a cluster job or a recorded live session. */
export const runSourceSchema = z.enum(["job", "live_session"]);
export type JobState = z.infer<typeof jobStateSchema>;
export type CampaignDesiredState = z.infer<typeof campaignDesiredStateSchema>;
export type CampaignActualState = z.infer<typeof campaignActualStateSchema>;
export type ClassState = z.infer<typeof classStateSchema>;
export type PipelineStage = z.infer<typeof pipelineStageSchema>;
export type CaseState = z.infer<typeof caseStateSchema>;
export type VerdictState = z.infer<typeof verdictStateSchema>;
export type CampaignStep = z.infer<typeof campaignStepSchema>;
export type VerdictStep = z.infer<typeof verdictStepSchema>;
export type CampaignKind = z.infer<typeof campaignKindSchema>;
export type CampaignOrigin = z.infer<typeof campaignOriginSchema>;

// Worker nodes and the control node (views.py, operator_routes.py)

export const fingerprintMismatchSchema = z.object({
  image: z.string(),
  required: z.string(),
  /** Null when the worker node has no fingerprinted image of that name. */
  actual: z.string().nullable(),
});

export const workerNodeResourcesSchema = z.object({
  cpus: z.number(),
  memory_mb: z.number(),
  free_memory_mb: z.number(),
  free_disk_mb: z.number(),
  load_average: z.number().default(0),
});

export const slotUsageSchema = z.object({
  slots: z.number().int(),
  slots_in_use: z.number().int(),
});

/** A component the worker node offers (`views.component_views`): its images, and out_of_date while one of them differs from the release. */
export const workerNodeComponentSchema = z.object({
  component: z.string(),
  images: z.array(z.string()),
  state: z.enum(["usable", "out_of_date"]),
});

const workerNodeViewFields = z.object({
  worker_node_id: z.string(),
  name: z.string(),
  /** The machine the worker node runs on (P5.1); missing or null from control nodes before it. */
  machine: z.string().nullable().optional(),
  /** Where the worker node's control link comes from, while it is connected: where Mission Planner reaches the ports its jobs publish. */
  address: z.string().nullable().optional(),
  status: workerNodeStatusSchema,
  connected: z.boolean(),
  /** Some component's images differ from the release; those components get no jobs, the others do. */
  out_of_date: z.boolean(),
  fingerprint_mismatches: z.array(fingerprintMismatchSchema),
  software_revision: z.string(),
  labels: stringMap,
  resources: workerNodeResourcesSchema,
  /** Job type to its slots and slots in use. */
  slots: z.record(z.string(), slotUsageSchema),
  /** The components the worker node runs its jobs with, in catalog order. */
  components: z.array(workerNodeComponentSchema),
  leases: z.array(z.string()),
  registered_at: isoTime,
  last_seen_at: isoTime,
});

/** A worker node of the operator API. */
export const workerNodeViewSchema = workerNodeViewFields;

export const workerNodeListSchema = z.array(workerNodeViewSchema);

export const controlNodeStatusSchema = z.object({
  control_node_id: z.string(),
  expected_fingerprints: z.object({
    state: z.string(),
    error: z.string().nullable(),
    images: stringMap,
  }),
  connected_worker_nodes: z.array(z.string()),
});
export type WorkerNodeView = z.infer<typeof workerNodeViewSchema>;
export type ControlNodeStatus = z.infer<typeof controlNodeStatusSchema>;

// Jobs (views.py)

export const jobRequirementsSchema = z.object({
  labels: stringMap,
  /** The components a worker node must offer (protocol 6). */
  components: z.array(z.string()).default([]),
  fingerprints: stringMap,
  min_memory_mb: z.number(),
  min_cpus: z.number(),
});

/** The latest status a running job reported (`JobProgress`), kept in the control node's memory. */
export const jobProgressSchema = z.object({
  lease_id: z.string(),
  progress: z.number().nullable(),
  message: z.string(),
  at: isoTime,
  /** What the job said beyond its message: an attended simulation's phase and the ports of its ground control stations. */
  detail: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const logLineSchema = z.object({
  timestamp: isoTime,
  stream: z.string(),
  source: z.string(),
  text: z.string(),
});

export const jobViewSchema = z.object({
  job_id: z.string(),
  job_type: z.string(),
  state: jobStateSchema,
  priority: z.number().int(),
  attempt: z.number().int(),
  failed_attempts: z.number().int(),
  max_attempts: z.number().int(),
  idempotency_key: z.string(),
  requirements: jobRequirementsSchema,
  lease_owner: z.string().nullable(),
  lease_expires_at: nullableTime,
  submitted_at: isoTime,
  /** Not claimed before this time; far in the future while the job is held. */
  available_at: isoTime,
  started_at: nullableTime,
  finished_at: nullableTime,
  result: jsonObject.nullable(),
  error: z.string().nullable(),
  progress: jobProgressSchema.nullable(),
});

export const jobEventSchema = z.object({
  at: isoTime,
  kind: z.string(),
  from_state: jobStateSchema.nullable(),
  to_state: jobStateSchema,
  attempt: z.number().int(),
  lease_id: z.string().nullable(),
  worker_node_id: z.string().nullable(),
  detail: z.unknown(),
});

export const jobDetailSchema = jobViewSchema.extend({
  payload: jsonObject,
  events: z.array(jobEventSchema),
  /** The recent log lines the control node keeps (at most 200). */
  log_lines: z.array(logLineSchema),
});

/** The answer to an operator's Start of an attended simulation. */
export const startJobResultSchema = z.object({ started: z.boolean(), job: z.lazy(() => jobViewSchema) });

export const cancelJobResultSchema = z.object({
  cancelled: z.boolean(),
  job: jobViewSchema,
});

export const workerNodeRemovedSchema = z.object({ removed: z.string() });
export type JobProgress = z.infer<typeof jobProgressSchema>;
export type LogLine = z.infer<typeof logLineSchema>;
export type JobView = z.infer<typeof jobViewSchema>;

export const artifactRefSchema = z.object({
  sha256: z.string(),
  size_bytes: z.number().int().nonnegative(),
  kind: z.string(),
  media_type: z.string().default("application/json"),
  /** JSON pointer into the document, such as "/trajectories"; the whole document when null. */
  pointer: z.string().nullish(),
});

export type ArtifactRef = z.infer<typeof artifactRefSchema>;

// Campaigns (campaign_views.py)

/** What a list row says about a campaign's input (6.5): the first step it runs and how many items it takes. */
export const campaignInputSummarySchema = z.object({
  first_step: campaignStepSchema,
  item_count: z.number().int().nonnegative(),
});

export const campaignSummarySchema = z.object({
  campaign_id: z.string(),
  name: z.string(),
  desired_state: campaignDesiredStateSchema,
  actual_state: campaignActualStateSchema,
  state_reason: z.string().nullable(),
  config_version: z.number().int(),
  pinned_fingerprints: stringMap,
  created_at: isoTime,
  updated_at: isoTime,
  started_at: nullableTime,
  finished_at: nullableTime,
  // Phase 6 (6.5): optional, so a control node without Phase 6 still parses.
  kind: campaignKindSchema.optional(),
  /** Null for campaigns created before migration 0005, which recorded no origin. */
  origin: campaignOriginSchema.nullish(),
  steps: z.array(campaignStepSchema).optional(),
  input: campaignInputSummarySchema.optional(),
  /** Campaign ids the items of this campaign came from. */
  made_from: z.array(z.string()).optional(),
});

/**
 * The `totals` of a list row (6.5): verdicts by step and state, and the tasks by step and state (a control node with
 * campaign tasks) or the cases by state (one before them). Not the detail's `campaignTotalsSchema`.
 */
export const campaignRowTotalsSchema = z.object({
  cases: z.record(z.string(), z.number().int()).optional(),
  tasks: z.record(z.string(), z.record(z.string(), z.number().int())).optional(),
  verdicts: z.record(z.string(), z.record(z.string(), z.number().int())),
});

/** An exploration task that found a FEC, and where in its result. */
export const fecFinderSchema = z.object({
  task_id: z.number().int(),
  path: z.string(),
  scope_index: z.number().int(),
  replica_index: z.number().int(),
  index: z.number().int(),
});

/** Per step a FEC plans: its tasks planned, complete, lost (dropped or failed), in flight, cancelled and not reached. */
export const stepCoverageSchema = z.object({
  planned: z.number().int(),
  complete: z.number().int(),
  lost: z.number().int(),
  in_flight: z.number().int(),
  cancelled: z.number().int(),
  not_reached: z.number().int(),
});

/** One row of `GET /cluster/campaigns`: the summary plus the row totals, so the list needs no detail call per row. */
export const campaignRowSchema = campaignSummarySchema.extend({
  totals: campaignRowTotalsSchema.optional(),
});

/** Run index (as a string) to verdict state to count. */
export const verdictCountsSchema = z.record(z.string(), z.record(z.string(), z.number().int()));

export const classViewSchema = z.object({
  fec_id: z.string(),
  state: classStateSchema,
  state_reason: z.string().nullable(),
  content_hash: z.string(),
  vessel_count: z.number().int(),
  obstacle_count: z.number().int(),
  /** The cases the FEC was to complete: a control node before campaign tasks. One with them sends `replicas` instead. */
  quota: z.number().int().optional(),
  /**
   * A control node with campaign tasks: the root tasks the FEC starts (`replicas`), its tasks per step and state (`tasks`)
   * and against the plan (`steps`), and for an explored FEC the exploration tasks that found it. `complete`, `dropped` and
   * `in_flight` then count the tasks of every step.
   */
  replicas: z.number().int().optional(),
  tasks: z.record(z.string(), z.record(z.string(), z.number().int())).optional(),
  steps: z.record(z.string(), stepCoverageSchema).optional(),
  found_by: z.array(fecFinderSchema).nullish(),
  /** Both null when the failure budget is unlimited: the class is never abandoned. Both absent from a control node with a
   * failure budget per step instead (config format 4): it replaces no case, so a FEC has no budget of cases. */
  failure_budget: z.number().int().nullish(),
  failure_budget_left: z.number().int().nullish(),
  complete: z.number().int(),
  dropped: z.number().int(),
  in_flight: z.number().int(),
  verdicts: verdictCountsSchema,
  created_at: isoTime,
  updated_at: isoTime,
  finished_at: nullableTime,
});

export const campaignTotalsSchema = z.object({
  fecs: z.number().int(),
  fecs_open: z.number().int(),
  fecs_complete: z.number().int(),
  fecs_abandoned: z.number().int(),
  /** Absent from a control node without the partial state. */
  fecs_partial: z.number().int().optional(),
  /** The FECs' quotas added up (a control node before campaign tasks) or their replicas (one with them). */
  quota: z.number().int().optional(),
  replicas: z.number().int().optional(),
  complete: z.number().int(),
  dropped: z.number().int(),
  in_flight: z.number().int(),
  /** Verdict state to count over every class and run. */
  verdicts: z.record(z.string(), z.number().int()),
});

export const campaignDetailSchema = campaignSummarySchema.extend({
  totals: campaignTotalsSchema,
  fecs: z.array(classViewSchema),
});

export const caseViewSchema = z.object({
  case_id: z.number().int(),
  campaign_id: z.string(),
  fec_id: z.string(),
  case_index: z.number().int(),
  seed: z.number().int(),
  config_version: z.number().int(),
  stage: pipelineStageSchema,
  state: caseStateSchema,
  scene_artifact: z.string().nullable(),
  trajectories_artifact: z.string().nullable(),
  trajectories_complete: z.boolean().nullable(),
  /** The artifact the case started from (a functional scenario or an item), null for a catalog class; an older control node leaves it out. */
  input_artifact: z.string().nullish(),
  input_source: z.record(z.string(), z.unknown()).nullish(),
  reason: z.string().nullable(),
  created_at: isoTime,
  updated_at: isoTime,
  finished_at: nullableTime,
});

export const caseJobSchema = z.object({
  stage: pipelineStageSchema,
  run_index: z.number().int().nullable(),
  repeat_index: z.number().int().nullable(),
  idempotency_key: z.string(),
  job_id: z.string().nullable(),
  intent: z.boolean(),
  created_at: isoTime,
  submitted_at: nullableTime,
  job: z
    .object({
      job_type: z.string(),
      state: jobStateSchema,
      priority: z.number().int(),
      attempt: z.number().int(),
      failed_attempts: z.number().int(),
      max_attempts: z.number().int(),
      lease_owner: z.string().nullable(),
      available_at: nullableTime,
      started_at: nullableTime,
      finished_at: nullableTime,
      error: z.string().nullable(),
    })
    .nullable(),
});

export const runRecordSchema = z.object({
  run_record_id: z.number().int(),
  case_id: z.number().int(),
  /** The case's index in its class (P5.1); missing from control nodes before it. */
  case_index: z.number().int().optional(),
  campaign_id: z.string(),
  fec_id: z.string(),
  run_index: z.number().int(),
  repeat_index: z.number().int(),
  /** Null for trajectories taken from an item or a live session (Phase 6). */
  trajectory_generator: z.string().nullable(),
  trajectories_complete: z.boolean(),
  /** Phase 6; missing from control nodes before it, which only ran jobs. */
  source: runSourceSchema.optional(),
  stack: jsonObject,
  repeatability_tier: z.string().nullable(),
  environment: jsonObject,
  seed: z.number().int(),
  dt: z.number().nullable(),
  steps: z.number().int().nullable(),
  state_digest: z.string().nullable(),
  /** Artifact role to sha256. */
  artifacts: stringMap,
  job_id: z.string().nullable(),
  worker_node_id: z.string().nullable(),
  fingerprints: stringMap,
  durations_s: z.record(z.string(), z.number()),
  created_at: isoTime,
});

export const verdictSchema = z.object({
  verdict_id: z.number().int(),
  case_id: z.number().int(),
  /** The case's index in its class (P5.1); missing from control nodes before it. */
  case_index: z.number().int().optional(),
  campaign_id: z.string(),
  fec_id: z.string(),
  /** Phase 6; missing from control nodes before it, whose verdicts are all of the simulation. */
  step: verdictStepSchema.optional(),
  run_index: z.number().int(),
  run_record_id: z.number().int().nullable(),
  state: verdictStateSchema,
  monitor: z.string(),
  rule_outcomes: jsonObject,
  failed_rules: z.array(z.string()),
  first_failure_time_s: z.number().nullable(),
  margin: z.number().nullable(),
  sensitive: z.boolean(),
  early_stop_time_s: z.number().nullable(),
  /**
   * Phase 7: per relation (keyed like `rule_outcomes`, for example `os - ts1`) the encounter types
   * in order of first appearance; null for a verdict stored before them. Missing from an older control node,
   * which also cannot sort the verdict list (see `fetchVerdictPage`).
   */
  encounters: z.record(z.string(), z.array(z.string())).nullable().optional(),
  created_at: isoTime,
});

export const caseDetailSchema = caseViewSchema.extend({
  progress: jsonObject,
  jobs: z.array(caseJobSchema),
  run_records: z.array(runRecordSchema),
  verdicts: z.array(verdictSchema),
});

// Tasks (a control node with campaign tasks): a FEC runs a tree of tasks, one per step and replica. They replace the cases:
// the case schemas above stay for Results until Campaign History reads tasks.

export const taskStateSchema = caseStateSchema;

/**
 * A task: one replica of one step for one FEC. `path` names it within its FEC (`2/1/0.3`: scene replica 2, trajectories
 * replica 1, run 0 replica 3); a root task (the first step's, or the exploration's per scope) has no parent. Its output is
 * the scene or the trajectory data it made; a simulation task's are its run records.
 */
export const taskViewSchema = z.object({
  task_id: z.number().int(),
  campaign_id: z.string(),
  fec_id: z.string(),
  step: campaignStepSchema,
  parent_id: z.number().int().nullable(),
  path: z.string(),
  replica_index: z.number().int(),
  /** The scope an exploration task explores; null for every other step. */
  scope_index: z.number().int().nullable(),
  /** The run config a simulation task runs; null for every other step. */
  run_index: z.number().int().nullable(),
  seed: z.number().int(),
  config_version: z.number().int(),
  stage: pipelineStageSchema,
  state: taskStateSchema,
  output_artifact: z.string().nullable(),
  output_complete: z.boolean().nullable(),
  /** What a root task's step took (a functional scenario, a scene or trajectories); null for a catalog FEC and for later tasks. */
  input_artifact: z.string().nullable(),
  input_source: z.record(z.string(), z.unknown()).nullable(),
  reason: z.string().nullable(),
  created_at: isoTime,
  updated_at: isoTime,
  finished_at: nullableTime,
});

/** One execution of a job: an attempt a worker node worked on. Missing from a control node without tries and runtimes in its task API. */
export const jobExecutionSchema = z.object({
  attempt: z.number().int(),
  worker_node_id: z.string().nullable(),
  started_at: nullableTime,
  ended_at: nullableTime,
  runtime_s: z.number().nullable(),
  outcome: z.string(),
  error: z.string().nullable(),
});

/** One try of a job of a task: try 0 and every new try the engine started, with how the engine judged it. */
export const taskJobSchema = caseJobSchema.extend({
  try_index: z.number().int(),
  outcome: z.string().nullable(),
  outcome_reason: z.string().nullable(),
  seed: z.number().int().nullable().optional(),
  timeout_s: z.number().nullable().optional(),
  executions: z.array(jobExecutionSchema).optional(),
});

/** A run record of a simulation task (one per repeat). */
export const taskRunRecordSchema = runRecordSchema.omit({ case_id: true, case_index: true }).extend({
  task_id: z.number().int(),
  path: z.string().nullable(),
  replica_index: z.number().int().nullable(),
});

/** The verdict of a task: a scene or trajectory task's monitor result, or a simulation task's run. */
export const taskVerdictSchema = verdictSchema.omit({ case_id: true, case_index: true }).extend({
  task_id: z.number().int(),
  path: z.string().nullable(),
  replica_index: z.number().int().nullable(),
});

/** A task with its progress, its chain of parents (root first), its jobs (every stage and try), run records, verdict and children. */
export const taskDetailSchema = taskViewSchema.extend({
  progress: jsonObject,
  parents: z.array(taskViewSchema),
  jobs: z.array(taskJobSchema),
  run_records: z.array(taskRunRecordSchema),
  verdict: taskVerdictSchema.nullable(),
  children: z.array(taskViewSchema),
});

export const campaignEventSchema = z.object({
  event_id: z.number().int(),
  at: isoTime,
  kind: z.string(),
  fec_id: z.string().nullable(),
  detail: jsonObject,
});

export const configVersionSchema = z.object({
  version: z.number().int(),
  config_hash: z.string(),
  created_at: isoTime,
  config: jsonObject,
});

export const campaignConfigSchema = z.object({
  current_version: z.number().int(),
  versions: z.array(configVersionSchema),
});
export type CampaignRowTotals = z.infer<typeof campaignRowTotalsSchema>;
export type CampaignRow = z.infer<typeof campaignRowSchema>;
export type CampaignSummary = z.infer<typeof campaignSummarySchema>;
export type ClassView = z.infer<typeof classViewSchema>;
export type CampaignTotals = z.infer<typeof campaignTotalsSchema>;
export type CampaignDetail = z.infer<typeof campaignDetailSchema>;
export type CaseView = z.infer<typeof caseViewSchema>;
export type CaseJob = z.infer<typeof caseJobSchema>;
export type RunRecord = z.infer<typeof runRecordSchema>;
export type Verdict = z.infer<typeof verdictSchema>;
export type CaseDetail = z.infer<typeof caseDetailSchema>;
export type TaskState = z.infer<typeof taskStateSchema>;
export type TaskView = z.infer<typeof taskViewSchema>;
export type TaskJob = z.infer<typeof taskJobSchema>;
export type JobExecution = z.infer<typeof jobExecutionSchema>;
export type TaskRunRecord = z.infer<typeof taskRunRecordSchema>;
export type TaskVerdict = z.infer<typeof taskVerdictSchema>;
export type TaskDetail = z.infer<typeof taskDetailSchema>;
export type FecFinder = z.infer<typeof fecFinderSchema>;
export type StepCoverage = z.infer<typeof stepCoverageSchema>;
export type CampaignEvent = z.infer<typeof campaignEventSchema>;
export type CampaignConfig = z.infer<typeof campaignConfigSchema>;

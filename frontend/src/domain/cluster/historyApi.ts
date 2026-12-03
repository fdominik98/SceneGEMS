import { z } from "zod";
import type { ListPage, OperatorClient } from "./operatorApi";
import {
  artifactRefSchema,
  campaignRowSchema,
  campaignStepSchema,
  taskViewSchema,
  verdictStateSchema,
  type ArtifactRef,
  type CampaignActualState,
  type CampaignKind,
  type CampaignOrigin,
  type CampaignStep,
  type TaskState,
} from "./schemas";

/**
 * The Phase 6 routes of Campaign History (design doc 6.5): the entry list with its filters and
 * row fields, deleting an entry, the tasks of a step, the findings of a step, and the upload
 * of a file as an artifact. The campaign list, verdicts (`step` filter) and run records
 * (`source`) are served by `OperatorClient` and `schemas.ts`; this module reuses that client and its
 * `OperatorApiError`, and adds no second one. A control node without Phase 6 answers the older list rows
 * (the new fields are optional) and 404 for the new routes.
 */

const CAMPAIGNS_PATH = "/cluster/campaigns";
const ARTIFACTS_PATH = "/cluster/artifacts";

// Entry list

export interface HistoryFilters {
  kind?: CampaignKind;
  origin?: CampaignOrigin;
  /** The name contains this text. */
  q?: string;
  state?: CampaignActualState[];
  limit?: number;
  offset?: number;
}

/** Entries (campaigns and workbench runs) newest first, one row each with kind, origin, steps, input, made-from links and totals. */
export async function listHistory(client: OperatorClient, filters: HistoryFilters = {}, signal?: AbortSignal) {
  const { data, total } = await client.request("GET", CAMPAIGNS_PATH, campaignRowSchema.array(), { query: { ...filters }, signal });
  return { items: data, total } satisfies ListPage<(typeof data)[number]>;
}

/** Deletes a final entry, its rows and references. The control node answers 409 unless the campaign is final (stop it first) and 404 when it is gone. */
export async function deleteCampaign(client: OperatorClient, campaignId: string): Promise<void> {
  await client.request("DELETE", campaignPath(campaignId), z.null());
}

// What a task's verdict and input look like

/** Where a task's input came from, as the control node reports it; both forms may be absent once the source entry was deleted. */
export const inputSourceSchema = z.object({
  campaign_id: z.string().optional(),
  /** The task that made the input (a control node with campaign tasks; config format 4). */
  task_id: z.number().int().optional(),
  /** The case that made it: configs before format 4. */
  case_id: z.number().int().optional(),
  step: z.string().optional(),
  file: z.string().optional(),
});

export const outputVerdictSchema = z.object({
  state: verdictStateSchema,
  failed_rules: z.array(z.string()),
  /** The earliest failure over all rules, in seconds. This and the two below are missing from an older control node. */
  first_failure_time_s: z.number().nullable().optional(),
  /** Per vessel pair (`os - ts1`; `OS_0 - TS_1` in verdicts stored before 2026-11-09), the encounter types in order of first appearance; null for a verdict stored before them. */
  encounters: z.record(z.string(), z.array(z.string())).nullable().optional(),
  /**
   * Per vessel pair and encounter type (OTHER has none), the vessel names by role when the type first
   * appeared; null for a verdict stored before them, or when no pair met in an encounter.
   */
  encounter_roles: z
    .record(z.string(), z.record(z.string(), z.object({ give_way: z.array(z.string()), stand_on: z.array(z.string()) })))
    .nullable()
    .optional(),
});

export type InputSource = z.infer<typeof inputSourceSchema>;
export type OutputVerdict = z.infer<typeof outputVerdictSchema>;

// Tasks of a step

/** A task's verdict in a step's task list: the output verdict, and from a control node with tries and runtimes its monitor, sensitivity, early stop and margin. */
export const taskRowVerdictSchema = outputVerdictSchema.extend({
  monitor: z.string().nullable().optional(),
  sensitive: z.boolean().nullable().optional(),
  early_stop_time_s: z.number().nullable().optional(),
  margin: z.number().nullable().optional(),
});

/**
 * One task of a step with what it made: a scene or trajectory task's own output, a simulation task's first repeat (the
 * run its verdict judges; `repeats` counts its run records). An edge case generation task has no output artifact: the FECs it
 * found are among the campaign's FECs (`found_by`). The tries and runtimes are missing from a control node without them.
 */
export const taskRowSchema = taskViewSchema.extend({
  input_source: inputSourceSchema.nullable(),
  artifact: artifactRefSchema.nullable(),
  valid: z.boolean().nullable(),
  complete: z.boolean().nullable(),
  run_record_id: z.number().int().nullable(),
  repeats: z.number().int(),
  verdict: taskRowVerdictSchema.nullable(),
  /** The tries of the step's own job that exist (0 before its first job) and whether one came after the first. */
  tries: z.number().int().optional(),
  retried: z.boolean().optional(),
  /** The seed of the newest try, and the time limit of each try (null for a run that takes its stack's). */
  try_seed: z.number().int().nullable().optional(),
  timeout_s: z.number().nullable().optional(),
  started_at: z.string().nullable().optional(),
  /** `finished_at` of the task view is when the task ended; `runtime_s` runs from the first start to the last end of its own jobs. */
  runtime_s: z.number().nullable().optional(),
  /** What the worker nodes spent on every job of the task, in executions that ended. */
  total_runtime_s: z.number().nullable().optional(),
});

export type TaskRow = z.infer<typeof taskRowSchema>;

export const TASK_SORTS = ["path", "runtime", "tries", "first_failure", "monitor_result"] as const;
export type TaskSort = (typeof TASK_SORTS)[number];
/** A monitor result to narrow a step's tasks by; `none` names the tasks without one. */
export type MonitorResultFilter = "passed" | "failed" | "unmonitored" | "none";
/** Whether a task failed every named rule (the control node's default) or at least one of them. */
export type FailedRuleMatch = "all" | "any";

/**
 * One condition of the rule filter. `vessel` is `own_ship`, `target_ship` (any target ship), `any` or a vessel's
 * name ("ts2"); `outcome` is `failed` (a rule it names failed), `not_failed` (none of them failed) or `passed` (the
 * monitor judged one of them and none failed); `scope` is `pair` (a rule of an encounter of two vessels),
 * `maneuver` (a rule of a vessel's own manoeuvre) or `any`; `rules` are rule names without the vessel in brackets,
 * none for every rule. A rule of the encounter as a whole ("(os - ts1)") counts for both vessels.
 */
export interface RuleFilterCondition {
  vessel: string;
  outcome: "failed" | "not_failed" | "passed";
  scope: "any" | "pair" | "maneuver";
  rules: readonly string[];
}

/** Conditions a task meets every one of (`all`) or one of (`any`); only tasks whose verdict passed or failed meet them. */
export interface RuleFilter {
  match: FailedRuleMatch;
  conditions: readonly RuleFilterCondition[];
}

/** The `rule_filter` parameter of a filter with conditions. */
export function ruleFilterParam(filter: RuleFilter): string {
  return JSON.stringify({ match: filter.match, conditions: filter.conditions.map(({ vessel, outcome, scope, rules }) => ({ vessel, outcome, scope, rules })) });
}

export interface StepTaskFilters {
  step: CampaignStep;
  state?: TaskState | TaskState[];
  fec_id?: string;
  /** 0 names the root tasks. */
  parent_id?: number;
  monitor_result?: MonitorResultFilter | MonitorResultFilter[];
  /** Rules the task's verdict failed on some vessel pair, named without the pair as the findings name them; a control node before 2026-12-01 ignores it. */
  failed_rule?: string[];
  failed_rule_match?: FailedRuleMatch;
  /** A `RuleFilter` as `ruleFilterParam` writes it; a control node from before the rule filter ignores it. */
  rule_filter?: string;
  run_index?: number;
  sensitive?: boolean;
  retried?: boolean;
  sort?: TaskSort;
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

/** The tasks of one step, a page at a time (`total` is `X-Total-Count`). A control node before campaign tasks answers 404. */
export async function listStepTasks(client: Pick<OperatorClient, "request">, campaignId: string, filters: StepTaskFilters, signal?: AbortSignal) {
  const { data, total } = await client.request("GET", `${campaignPath(campaignId)}/tasks`, taskRowSchema.array(), {
    query: { ...filters },
    signal,
  });
  return { items: data, total } satisfies ListPage<TaskRow>;
}

/** A task as people read it: its FEC and its path with each step's replica counted from 1 ("fec0, 3 / 1 / run 1"). */
export function taskLabel(task: Pick<TaskRow, "fec_id" | "path" | "step">): string {
  return `${task.fec_id}, ${pathLabel(task.path, task.step)}`;
}

/**
 * A task's path with every number counted from 1: replicas as they are ("3 / 1"), an edge case generation task as its scope
 * and replica ("scope 1, replica 2") and a simulation task's last part as its run and replica ("run 1", "run 1, replica 2").
 */
export function pathLabel(path: string, step: CampaignStep): string {
  const segments = path.split("/");
  const parts = segments.map((segment, position) => {
    const numbers = segment.split(".").map((value) => Number(value) + 1);
    if (numbers.length === 1) {
      return String(numbers[0]);
    }
    const last = position === segments.length - 1;
    if (last && step === "edge_case_generation") {
      return `scope ${numbers[0]}, replica ${numbers[1]}`;
    }
    return numbers[1] === 1 ? `run ${numbers[0]}` : `run ${numbers[0]}, replica ${numbers[1]}`;
  });
  return parts.join(" / ");
}

// Findings of a step

const durationSummarySchema = z.object({
  median: z.number().nullable(),
  p90: z.number().nullable(),
});

export const findingsSchema = z.object({
  step: campaignStepSchema,
  /** False for a step without monitoring: `verdicts` and `failed_rules` are then empty and the rest is statistics. */
  monitored: z.boolean(),
  /** Case state to count (a control node before campaign tasks), or task state to count (`tasks`, one with them). */
  cases: z.record(z.string(), z.number().int()).optional(),
  tasks: z.record(z.string(), z.number().int()).optional(),
  /** The tries of the step's own job over its tasks and the tasks retried; missing from a control node without them. */
  tries: z.object({ count: z.number().int(), tasks_retried: z.number().int() }).optional(),
  outputs: z.object({ count: z.number().int(), valid: z.number().int(), complete: z.number().int() }),
  verdicts: z.object({ passed: z.number().int(), failed: z.number().int(), unmonitored: z.number().int() }),
  failed_rules: z.array(
    z.object({
      rule: z.string(),
      count: z.number().int(),
      first_failure_time_s: z.object({ min: z.number().nullable(), median: z.number().nullable() }),
      /** A rule of an encounter of two vessels, or of a vessel's own manoeuvre; null when the failed rule names no pair, missing from an older control node. */
      scope: z.enum(["pair", "maneuver"]).nullable().optional(),
    })
  ),
  /** Phase 7: vessel pairs by the first encounter type of each (COLREGSType name); missing from an older control node, empty for an unmonitored step. */
  encounter_types: z.record(z.string(), z.number().int()).optional(),
  fecs: z.array(z.object({ fec_id: z.string(), cases: z.number().int().optional(), tasks: z.number().int().optional(), passed: z.number().int(), failed: z.number().int() })),
  durations_s: durationSummarySchema,
});

export type Findings = z.infer<typeof findingsSchema>;

/** The monitor findings (or, unmonitored, the statistics) of one executed step. The edge case generation has none (the control node answers 422): never ask for it. */
export async function getFindings(client: OperatorClient, campaignId: string, step: CampaignStep, signal?: AbortSignal): Promise<Findings> {
  return (await client.request("GET", `${campaignPath(campaignId)}/findings`, findingsSchema, { query: { step }, signal })).data;
}

// Machine use over an entry's run

/** A count per job type, keyed by the job type's wire name (simulation, scene_generation, ...). */
const perJobTypeSchema = z.record(z.string(), z.number());

/** One bucket of a worker node's samples; t is seconds from the entry's start. */
export const resourceSampleSchema = z.object({
  t: z.number(),
  /** The mean CPU in use, 0 to 1; null when no sample of the bucket reports it. */
  cpu_usage: z.number().nullable(),
  /** The mean one-minute load per CPU. */
  load: z.number(),
  memory_used_mb: z.number(),
  memory_mb: z.number(),
  free_disk_mb: z.number(),
  slots: perJobTypeSchema,
  /** Null for a bucket of only a Hello, which reports no slots in use. */
  slots_in_use: perJobTypeSchema.nullable(),
  /** The mean number of the entry's own jobs running on the worker node, per job type. */
  campaign_jobs: perJobTypeSchema,
});

export const workerNodeUseSchema = z.object({
  worker_node_id: z.string(),
  name: z.string(),
  machine: z.string().nullable(),
  /** The most over the run, null without samples. */
  cpus: z.number().nullable(),
  memory_mb: z.number().nullable(),
  slots: perJobTypeSchema,
  /** The executions of the entry's jobs on the worker node. */
  campaign_executions: z.number().int(),
  samples: z.array(resourceSampleSchema),
});

export const machineUseSchema = z.object({
  /** The entry's first start, null when it never started. */
  start: z.string().nullable(),
  /** Its finish, or now while it runs. */
  end: z.string().nullable(),
  live: z.boolean(),
  bucket_s: z.number().nullable(),
  worker_nodes: z.array(workerNodeUseSchema),
});

export type ResourceSample = z.infer<typeof resourceSampleSchema>;
export type WorkerNodeUse = z.infer<typeof workerNodeUseSchema>;
export type MachineUse = z.infer<typeof machineUseSchema>;

/** The machine use over the entry's run in about `points` buckets. A control node of an older release answers 404. */
export async function getMachineUse(client: Pick<OperatorClient, "request">, campaignId: string, points: number, signal?: AbortSignal): Promise<MachineUse> {
  return (await client.request("GET", `${campaignPath(campaignId)}/resources`, machineUseSchema, { query: { points }, signal })).data;
}

// Uploads

/** What an uploaded file may be: the kinds the operator route accepts. */
export const UPLOAD_KINDS = ["functional_scenario", "scene", "trajectories"] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];

/**
 * Stores a file as an artifact and answers its reference. The reference carries an `upload` hold
 * that expires after 24 hours; a campaign created with it takes over the artifact. The size limit
 * of worker node uploads applies (the control node answers 413 beyond it).
 */
export async function uploadArtifact(
  client: OperatorClient,
  content: Blob | ArrayBuffer | string,
  kind: UploadKind,
  contentType = "application/json",
  signal?: AbortSignal
): Promise<ArtifactRef> {
  // No timeout: a large file takes as long as the link needs; the signal ends it
  return (await client.request("POST", ARTIFACTS_PATH, artifactRefSchema, { query: { kind }, rawBody: content, contentType, signal, timeoutMs: null })).data;
}

function campaignPath(campaignId: string): string {
  return `${CAMPAIGNS_PATH}/${encodeURIComponent(campaignId)}`;
}

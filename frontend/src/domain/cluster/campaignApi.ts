import { z } from "zod";
import { OperatorApiError, type OperatorClient } from "./operatorApi";
import { campaignDetailSchema, campaignStepSchema, type CampaignKind, type CampaignOrigin, type CampaignStep } from "./schemas";

/**
 * The campaign routes the wizard needs besides the ones in `operatorApi.ts`: the class and stack
 * catalogs (`catalog_views.py`), validating a config and creating a campaign (`campaign_routes.py`).
 * Every answer is checked against a schema; a refused config arrives as an `OperatorApiError`
 * with status 422 and the server's reasons.
 */

// Catalog: classes

export const catalogClassSchema = z.object({
  fec_id: z.string(),
  folder: z.string(),
  vessel_count: z.number().int(),
  obstacle_count: z.number().int(),
  content_hash: z.string(),
});

export type CatalogClass = z.infer<typeof catalogClassSchema>;

// Catalog: stacks, monitors, trajectory generators

export const PARAMETER_TYPES = ["number", "integer", "boolean", "string", "number_pair", "number_triple", "number_map", "object"] as const;
export const parameterTypeSchema = z.enum(PARAMETER_TYPES);

/** One configurable value (`catalog_views.parameter`). A `default` of null means it is left out and the system derives it. */
export const catalogParameterSchema = z.object({
  key: z.string(),
  type: parameterTypeSchema,
  default: z.unknown().nullable(),
  required: z.boolean(),
  description: z.string(),
  unit: z.string().nullish(),
  minimum: z.number().nullish(),
  exclusive_minimum: z.number().nullish(),
  maximum: z.number().nullish(),
  choices: z.array(z.string()).nullish(),
});

const stackTripleSchema = z.object({
  asv_system: z.string(),
  control_layer: z.string(),
  simulation_layer: z.string(),
});

export const catalogStackSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  simulation_layer: z.string(),
  /** The control layer of the run's vessels; an older control node leaves it out. */
  control_layer: z.string().nullish(),
  mode: z.string(),
  /**
   * The fields of a run's stack section that pick this option, as the config writes them
   * (simulation_layer and mode, and control_layer for the custom controller); an older control node leaves it out.
   */
  stack_section: z.record(z.string(), z.string()).nullish(),
  available: z.boolean(),
  reasons: z.array(z.string()),
  repeatability_tier: z.string().nullable(),
  /** Whether the live monitor can stop a run on this stack early; an older control node leaves it out (the kinematic stacks can). */
  supports_early_stop: z.boolean().default(true),
  vessels: z.record(z.string(), stackTripleSchema),
  /** wind and waves: `supported`, `unmeasured` or `unsupported`. */
  environment: z.object({
    wind: z.string(),
    waves: z.string(),
    interactive_only: z.boolean(),
  }),
  parameters: z.array(catalogParameterSchema),
  groups: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      optional: z.boolean(),
      derived_when_absent: z.string().nullish(),
      parameters: z.array(catalogParameterSchema),
    })
  ),
});

export const unavailableStackSchema = z.object({
  asv_system: z.string(),
  control_layer: z.string(),
  simulation_layer: z.string(),
  status: z.string(),
  design_status: z.string(),
  available_in_resolver: z.boolean(),
  tier: z.string().nullable(),
  reasons: z.array(z.string()),
});

export const catalogMonitorSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  job_types: z.array(z.string()),
  supports_early_stop: z.boolean(),
});

export const catalogGeneratorSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  /** Where the generator's parameters go in the config (`params`), or null when they are fields of `trajectories`. */
  params_field: z.string().nullable(),
  parameters: z.array(catalogParameterSchema),
  /** Parameters every generator takes (`timeout_s`). */
  common_parameters: z.array(catalogParameterSchema),
});

export const catalogStacksSchema = z.object({
  stacks: z.array(catalogStackSchema),
  unavailable_stacks: z.array(unavailableStackSchema),
  monitors: z.array(catalogMonitorSchema),
  trajectory_generators: z.array(catalogGeneratorSchema),
  run_parameters: z.array(catalogParameterSchema),
  note: z.string(),
  resolver: z.object({ combinations: z.number().int(), available: z.number().int() }),
});
export type CatalogParameter = z.infer<typeof catalogParameterSchema>;
export type CatalogStack = z.infer<typeof catalogStackSchema>;
export type CatalogGenerator = z.infer<typeof catalogGeneratorSchema>;
export type CatalogStacks = z.infer<typeof catalogStacksSchema>;

// Validating a config

export const validatedClassSchema = z.object({
  fec_id: z.string(),
  content_hash: z.string(),
  vessel_count: z.number().int(),
  obstacle_count: z.number().int(),
  /** The tasks of the first step the FEC starts (the cases of a config before format 4); a control node that plans tasks may leave it out. */
  quota: z.number().int().optional(),
  /** A FEC's failure budget of a config before format 4 (null: unlimited); a control node whose steps have their own budgets sends none. */
  failure_budget: z.number().int().nullish(),
});

export const validationResultSchema = z.object({
  valid: z.literal(true),
  name: z.string(),
  config_hash: z.string(),
  fecs: z.array(validatedClassSchema),
  /** The sum of the quotas; a control node that plans tasks may leave it out (the wizard works its planned tasks out itself). */
  cases_planned: z.number().int().optional(),
  runs: z.array(
    z.object({
      run_index: z.number().int(),
      name: z.string().nullable(),
      repeatability_tier: z.string().nullable(),
      warnings: z.array(z.string()),
    })
  ),
});
export type ValidationResult = z.infer<typeof validationResultSchema>;

const CAMPAIGNS_PATH = "/cluster/campaigns";
const CATALOG_PATH = "/cluster/catalog";

/** How long a create may take: the control node checks and expands the config and stores its cases first. */
export const CREATE_TIMEOUT_MS = 60_000;

/** The largest page the catalog route serves. */
export const CATALOG_PAGE_LIMIT = 1000;

export interface CatalogClassPage {
  items: CatalogClass[];
  /** Classes the filters match, including those beyond the page. */
  total: number;
}

/** Every class of the catalog that matches the filters, in catalog order (pages of 1000 are joined). */
export async function listCatalogClasses(
  client: OperatorClient,
  filters: { folder?: string; pattern?: string } = {},
  signal?: AbortSignal
): Promise<CatalogClassPage> {
  const items: CatalogClass[] = [];
  let total = 0;
  for (;;) {
    const { data, total: reported } = await client.request("GET", `${CATALOG_PATH}/fecs`, z.array(catalogClassSchema), {
      query: { ...filters, limit: CATALOG_PAGE_LIMIT, offset: items.length },
      signal,
    });
    items.push(...data);
    total = reported ?? items.length;
    if (data.length === 0 || items.length >= total) {
      break;
    }
  }
  return { items, total };
}

export async function getCatalogStacks(client: OperatorClient, signal?: AbortSignal): Promise<CatalogStacks> {
  return (await client.request("GET", `${CATALOG_PATH}/stacks`, catalogStacksSchema, { signal })).data;
}

/** Checks a config (YAML text) against the catalog and the vessel stack resolver; nothing is stored. Rejects with the reasons on 422. */
export async function validateCampaignConfig(client: OperatorClient, yamlText: string, signal?: AbortSignal): Promise<ValidationResult> {
  return (await client.request("POST", `${CAMPAIGNS_PATH}/validate`, validationResultSchema, { body: { config: yamlText }, signal })).data;
}

export interface CreateCampaignOptions {
  name?: string;
  start?: boolean;
  /** `campaign` (the control node's default) or `workbench`. Travels in the request, not in the config, so the config hash does not change. */
  kind?: CampaignKind;
  /** Who made the entry (`wizard` for the control node's default of a campaign, or the workbench page's subsystem). */
  origin?: CampaignOrigin;
}

/**
 * Creates the campaign from a config (YAML text): paused, or running at once with `start`. A control node
 * with Phase 6 wakes its engine on create, so a workbench entry starts without waiting for a tick.
 */
export async function createCampaign(client: OperatorClient, yamlText: string, options: CreateCampaignOptions = {}) {
  const body: { config: string; name?: string; start: boolean; kind?: CampaignKind; origin?: CampaignOrigin } = {
    config: yamlText,
    start: options.start === true,
  };
  if (options.name !== undefined) {
    body.name = options.name;
  }
  if (options.kind !== undefined) {
    body.kind = options.kind;
  }
  if (options.origin !== undefined) {
    body.origin = options.origin;
  }
  try {
    return (await client.request("POST", CAMPAIGNS_PATH, campaignDetailSchema, { body, timeoutMs: CREATE_TIMEOUT_MS })).data;
  } catch (error) {
    // The control node may have stored it before the answer was lost: creating it again would make a second one
    if (error instanceof OperatorApiError && error.kind === "timeout") {
      throw new OperatorApiError(
        "timeout",
        `${error.message}; the control node may have created it anyway, so check Campaign History before you create it again`,
        error.path
      );
    }
    throw error;
  }
}

// Config format 2 (Phase 6, design doc 6.3). Format 1 still loads on the control node, read as the full chain.

/** The monitor of a step that is not the simulation: a post-hoc judgment, or none (the default). */
export const stepMonitorSchema = z.enum(["post_hoc", "empty"]);
export type StepMonitor = z.infer<typeof stepMonitorSchema>;

/** An artifact reference as the config writes it (`size_bytes` and `media_type` are filled in by the control node). */
export const configArtifactRefSchema = z.object({
  sha256: z.string(),
  kind: z.string(),
  size_bytes: z.number().int().nonnegative().optional(),
  media_type: z.string().optional(),
  pointer: z.string().nullish(),
});
export type ConfigArtifactRef = z.infer<typeof configArtifactRefSchema>;

/**
 * Where an input item came from: an output of a campaign in Campaign History, or an uploaded file. Format 4 names the
 * output by the task that made it (`task_id`), formats before it by its case (`case_id`).
 */
export const inputItemSourceSchema = z.union([
  z.object({ campaign_id: z.string(), task_id: z.number().int(), step: campaignStepSchema }),
  z.object({ campaign_id: z.string(), case_id: z.number().int(), step: campaignStepSchema }),
  z.object({ file: z.string() }),
]);
export type InputItemSource = z.infer<typeof inputItemSourceSchema>;

/** A scenario given as content (scene generation only). Its class id is `scenario/<name>`. */
export const functionalScenarioInputSchema = z.object({
  name: z.string(),
  ref: configArtifactRefSchema,
  /** Formats 1 to 3 only. */
  quota: z.number().int().positive().optional(),
  /** Formats 1 to 3 only. */
  failure_budget: z.union([z.number().int().nonnegative(), z.literal("unlimited")]).optional(),
});

/** A scene (trajectory generation) or a trajectory set (simulation) to start from. Its class id is `item/<n>`. */
export const inputItemSchema = z.object({
  name: z.string(),
  ref: configArtifactRefSchema,
  source: inputItemSourceSchema.optional(),
});

export const campaignInputSchema = z.object({
  functional_scenarios: z.array(functionalScenarioInputSchema).optional(),
  items: z.array(inputItemSchema).optional(),
});
export type CampaignInput = z.infer<typeof campaignInputSchema>;

/**
 * The replicas, tries and time limits a step's section states from format 4 on: the step runs `replicas`
 * tasks (1 to 100, 1 when left out) per FEC or per task of the step before, each with its own seed, and a
 * task that fails or times out starts over, up to `failure_budget` new tries (0 to 20, 2 when left out),
 * each with the same timeout.
 */
export interface StepLimitsFields {
  replicas?: number;
  timeout_s?: number;
  failure_budget?: number;
  /** The time limit of each try of the step's post hoc monitor. */
  monitor_timeout_s?: number;
}

/**
 * The parts of a format 2, 3 or 4 config that formats after the first add (formats 3 and 4 name a scope
 * entry's FECs `fecs`, format 2 `classes`). Format 4 gives each step its replicas and limits
 * (`StepLimitsFields`; `execution` also `calibration_timeout_s`, and no `timeout_s` means each stack's
 * own), lists the edge case generation's scopes under `edge_case_generation.scopes`, limits the tasks of the
 * first step with `policy.stop.max_tasks` and names an item's output by `task_id`; it takes no `quota`,
 * no `failure_budget` of a scope entry or functional scenario and no `domain.scene_generation_timeout_s`.
 * The rest (`domain`, `resources`, `policy`, ...) are as in format 1 and stay loose here; the wizard's
 * `configBuilder.ts` owns their shape.
 */
export interface CampaignConfigFormat2 {
  format: 2 | 3 | 4;
  name: string;
  /** Consecutive, in chain order. */
  steps: CampaignStep[];
  /** Catalog FECs; only when `steps` start with scene generation. */
  scope?: unknown[];
  input?: CampaignInput;
  scene_generation?: StepLimitsFields & { monitor?: StepMonitor; [key: string]: unknown };
  trajectories?: StepLimitsFields & { monitor?: StepMonitor; [key: string]: unknown };
  execution?: StepLimitsFields & { calibration_timeout_s?: number; [key: string]: unknown };
  [section: string]: unknown;
}

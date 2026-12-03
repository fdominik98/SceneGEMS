import { describe, expect, it } from "vitest";
import { catalogStacksSchema } from "../../../domain/cluster/campaignApi";
import { sampleCatalogStacks } from "../../../test/fixtures/campaignCatalog";
import { buildCampaignConfig, type BuilderCatalog } from "./configBuilder";
import { checkDraft } from "./draftChecks";
import { draftFromStoredConfig, namedAllocation, runsWithoutStack } from "./storedConfigDraft";

const parsedCatalog = catalogStacksSchema.parse(sampleCatalogStacks);
const catalog: BuilderCatalog = { stacks: parsedCatalog.stacks, generators: parsedCatalog.trajectory_generators };

const SHA = "ab".repeat(32);
const CLUSTER_DOMAIN = { colregs_constants: "A: 1\n", vessel_types: "Ferry: {}\n", obstacle_types: "Buoy: {}\n" };

/** The sections every stored config has, as `CampaignConfig.to_json` writes them: every default filled in. */
const STORED_RESOURCES = { worker_nodes: [], required_labels: {}, queue_depth: { generate_scene: 16, generate_trajectories: 16, simulate: 32, monitor: 32, calibrate: 8 }, priority: 0 };
const STORED_POLICY = { retention: "all", keep_frames: false, seed: 20261029, stop: { max_cases: null, max_failed_verdicts: null, max_duration_s: null } };
const STORED_ENVIRONMENT = { wind_vector: [0.0, 0.0, 0.0], waves: null };

function storedRun(name: string | null, stack: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { name, stack, environment: STORED_ENVIRONMENT, seed: null, repeats: 1, monitor: "post_hoc", early_stop: false, ...extra };
}

/** `05_usv_navigation_comparison.yaml` as the control node stores it for a campaign on a cluster with `CLUSTER_DOMAIN`. */
const STORED_FULL_CHAIN = {
  format: 3,
  name: "USV Navigation against the planned trajectories",
  description: "Three cases of every two- and three-vessel FEC.",
  steps: ["scene_generation", "trajectory_generation", "simulation"],
  scope: [{ fecs: [], patterns: ["2vessel_*_scenarios", "3vessel_*_scenarios"], quota: 3, failure_budget: 3 }],
  input: { functional_scenarios: [], items: [] },
  domain: { ...CLUSTER_DOMAIN, scene_generation_timeout_s: 120, enforce_low_tcpa: false },
  scene_generation: { monitor: "empty" },
  trajectories: { generator: "monitor_driven_rrt", params: {}, timespan_s: null, timeout_s: 1800.0, monitor: "empty" },
  execution: {
    runs: [
      storedRun("planned trajectories", { simulation_layer: "kinematic", mode: "replay", usv_navigation: null, dt: null, steps: null }),
      storedRun("usv navigation own ship", { simulation_layer: "kinematic", mode: "usv_navigation", usv_navigation: null, dt: null, steps: null }),
    ],
  },
  resources: STORED_RESOURCES,
  policy: STORED_POLICY,
};

/** A campaign that plans and simulates from a scene of Campaign History and an uploaded scene. */
const STORED_FROM_ITEMS = {
  format: 3,
  name: "Planned from case 12",
  description: "",
  steps: ["trajectory_generation"],
  scope: [],
  input: {
    functional_scenarios: [],
    items: [
      { name: "case 12 scene", ref: { sha256: SHA, size_bytes: 900, kind: "scene", media_type: "application/json", pointer: null }, source: { campaign_id: "c-1", case_id: 12, step: "scene_generation", file: null } },
      { name: "uploaded", ref: { sha256: SHA, size_bytes: 5, kind: "scene", media_type: "application/json", pointer: null }, source: { campaign_id: null, case_id: null, step: null, file: "f.json" } },
    ],
  },
  domain: { ...CLUSTER_DOMAIN, scene_generation_timeout_s: 60, enforce_low_tcpa: false },
  scene_generation: { monitor: "empty" },
  trajectories: { generator: "straight", params: {}, timespan_s: 600.0, timeout_s: 1800.0, monitor: "post_hoc" },
  execution: { runs: [storedRun(null, { simulation_layer: "kinematic", mode: "replay", usv_navigation: null, dt: null, steps: null })] },
  resources: STORED_RESOURCES,
  policy: { ...STORED_POLICY, seed: 0 },
};

/** Without the ids the draft gives its list entries. */
function plain(config: Record<string, unknown>) {
  return JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
}

/** The full chain as the control node stores a format 4 campaign: every step's replicas and limits filled in, no quota or budget per FEC and no scene timeout in the domain. */
const STORED_FORMAT_4 = {
  ...STORED_FULL_CHAIN,
  format: 4,
  scope: [{ fecs: [], patterns: ["2vessel_*_scenarios"] }],
  domain: { ...CLUSTER_DOMAIN, enforce_low_tcpa: false },
  scene_generation: { monitor: "empty", replicas: 3, timeout_s: 120, failure_budget: 1, monitor_timeout_s: 600.0 },
  trajectories: { generator: "monitor_driven_rrt", params: {}, timespan_s: null, timeout_s: 900.0, monitor: "post_hoc", failure_budget: 0, replicas: 2, monitor_timeout_s: 300.0 },
  execution: { runs: STORED_FULL_CHAIN.execution.runs, timeout_s: null, failure_budget: 3, monitor_timeout_s: 600.0, calibration_timeout_s: 600.0, replicas: 4 },
  policy: { ...STORED_POLICY, stop: { max_tasks: 40, max_failed_verdicts: null, max_duration_s: null } },
};

describe("draftFromStoredConfig", () => {
  it("reads each step's replicas and limits from a stored format 4 config and writes only those that apply", () => {
    const draft = draftFromStoredConfig(STORED_FORMAT_4, catalog, { clusterDomain: CLUSTER_DOMAIN });
    expect(checkDraft(draft, catalog, 0)).toEqual([]);
    expect(draft.scenes).toEqual({ replicas: 3, timeoutS: 120, failureBudget: 1, monitorTimeoutS: 600 });
    expect(draft.execution).toEqual({ replicas: 4, timeoutS: null, failureBudget: 3, monitorTimeoutS: 600, calibrationTimeoutS: 600 });
    expect([draft.policy.maxTasks, draft.mergedQuotas]).toEqual([40, null]);
    const config = plain(buildCampaignConfig(draft, catalog));
    expect([config.format, config.scope, config.domain]).toEqual([4, [{ patterns: ["2vessel_*_scenarios"] }], { enforce_low_tcpa: false }]);
    expect(config.scene_generation).toEqual({ replicas: 3, timeout_s: 120, failure_budget: 1 });
    expect(config.trajectories).toEqual({ generator: "monitor_driven_rrt", timeout_s: 900, monitor: "post_hoc", failure_budget: 0, replicas: 2, monitor_timeout_s: 300 });
    expect(config.execution).toMatchObject({ failure_budget: 3, monitor_timeout_s: 600, replicas: 4 });
    expect(config.execution).not.toHaveProperty("timeout_s");
    expect(config.execution).not.toHaveProperty("calibration_timeout_s");
    expect(config.policy).toMatchObject({ stop: { max_tasks: 40 } });
  });

  it("reads the scopes of a stored format 4 edge case generation and the outputs its items name by task", () => {
    const edgeCaseCampaign = {
      ...STORED_FORMAT_4,
      steps: ["edge_case_generation", "scene_generation"],
      scope: [],
      edge_case_generation: { specification: "class OS.\n", scopes: ["TS = 2", "TS = 3"], replicas: 2, max_fecs: null, timeout_s: 600.0, failure_budget: 2 },
    };
    const draft = draftFromStoredConfig(edgeCaseCampaign, catalog, { clusterDomain: CLUSTER_DOMAIN });
    expect(checkDraft(draft, catalog, 0)).toEqual([]);
    expect(draft.edgeCaseGeneration).toMatchObject({ scopes: ["TS = 2", "TS = 3"], replicas: 2, maxFecs: null });
    expect(plain(buildCampaignConfig(draft, catalog)).edge_case_generation).toEqual({ specification: "class OS.\n", scopes: ["TS = 2", "TS = 3"], max_fecs: null, timeout_s: 600, replicas: 2, failure_budget: 2 });

    const source = { campaign_id: "c-1", task_id: 41, case_id: null, step: "scene_generation", file: null };
    const item = { name: "task 41 scene", ref: { sha256: SHA, size_bytes: 900, kind: "scene", media_type: "application/json", pointer: null }, source };
    const fromTasks = draftFromStoredConfig({ ...STORED_FORMAT_4, steps: ["trajectory_generation"], scope: [], input: { functional_scenarios: [], items: [item] } }, catalog);
    expect(fromTasks.input.items.map((entry) => entry.source)).toEqual([{ campaign_id: "c-1", task_id: 41, step: "scene_generation" }]);
  });

  it("turns the quota of every generated FEC of a stored config before format 4 into the scene generation replicas", () => {
    const edgeCaseCampaign = {
      ...STORED_FULL_CHAIN,
      steps: ["edge_case_generation", "scene_generation"],
      scope: [],
      edge_case_generation: { specification: "class OS.\n", scope: "TS = 2", max_fecs: 1000, timeout_s: 600.0, quota: 4, failure_budget: 0 },
    };
    const draft = draftFromStoredConfig(edgeCaseCampaign, catalog, { clusterDomain: CLUSTER_DOMAIN });
    expect([draft.edgeCaseGeneration.scopes, draft.edgeCaseGeneration.replicas, draft.scenes.replicas, draft.mergedQuotas]).toEqual([["TS = 2"], 1, 4, null]);
  });

  it("takes the largest of the quotas of a stored config before format 4 as the scene generation replicas, its scenarios' included", () => {
    const scenario = { name: "mine", ref: { sha256: SHA, size_bytes: 120, kind: "functional_scenario", media_type: "text/plain", pointer: null }, quota: 1, failure_budget: 0 };
    const scope = [{ fecs: ["2vessel_0obstacle_scenarios/fec1"], patterns: [], quota: 5, failure_budget: 0 }, { fecs: [], patterns: ["3vessel_*_scenarios"], quota: 2, failure_budget: 0 }];
    const draft = draftFromStoredConfig({ ...STORED_FULL_CHAIN, scope, input: { functional_scenarios: [scenario], items: [] } }, catalog);
    expect([draft.scenes.replicas, draft.mergedQuotas]).toEqual([5, [1, 2, 5]]);
  });

  it("builds the config the operator wrote from a stored one with every default filled in", () => {
    const draft = draftFromStoredConfig(STORED_FULL_CHAIN, catalog, { clusterDomain: CLUSTER_DOMAIN });
    expect(checkDraft(draft, catalog, 0)).toEqual([]);
    expect(plain(buildCampaignConfig(draft, catalog))).toEqual({
      format: 4,
      name: STORED_FULL_CHAIN.name,
      description: STORED_FULL_CHAIN.description,
      steps: STORED_FULL_CHAIN.steps,
      scope: [{ patterns: ["2vessel_*_scenarios", "3vessel_*_scenarios"] }],
      domain: { enforce_low_tcpa: false },
      scene_generation: { replicas: 3, timeout_s: 120, failure_budget: 2 },
      trajectories: { generator: "monitor_driven_rrt", timeout_s: 1800, failure_budget: 2, replicas: 1 },
      execution: {
        runs: [
          { name: "planned trajectories", stack: { simulation_layer: "kinematic", mode: "replay" }, repeats: 1, monitor: "post_hoc" },
          { name: "usv navigation own ship", stack: { simulation_layer: "kinematic", mode: "usv_navigation" }, repeats: 1, monitor: "post_hoc" },
        ],
        failure_budget: 2,
        monitor_timeout_s: 600,
        replicas: 1,
      },
      resources: { priority: 0 },
      policy: { retention: "all", keep_frames: false, seed: 20261029 },
    });
  });

  it("reads a group nobody set as left out, so the run does not ask for its required parameters", () => {
    const draft = draftFromStoredConfig(STORED_FULL_CHAIN, catalog);
    expect(draft.runs.map((run) => [run.stackId, run.groups, run.stackParameters, run.windVector])).toEqual([
      ["kinematic.replay", {}, {}, null],
      ["kinematic.usv_navigation", {}, {}, null],
    ]);
    expect(runsWithoutStack(draft)).toBe(0);
  });

  it("keeps the stack parameters, groups, wind and stop conditions that were set, without the retired run length", () => {
    const run = storedRun(
      "sitl",
      { simulation_layer: "ardupilot_sim", mode: "replay", speedup: 10, dt: null, steps: 30, geofence: { latitude: 58.0, longitude: 16.6, radius_meters: 20.0 } },
      { environment: { wind_vector: [0, 3, 0], waves: null }, seed: 7, repeats: 3 }
    );
    const stored = { ...STORED_FULL_CHAIN, execution: { runs: [run] }, policy: { ...STORED_POLICY, retention: "failures", stop: { max_cases: 10, max_failed_verdicts: null, max_duration_s: null } } };
    const draft = draftFromStoredConfig(stored, catalog);
    expect(draft.runs[0]).toMatchObject({
      stackId: "ardupilot_sim.replay",
      seed: 7,
      repeats: 3,
      stackParameters: { speedup: 10 },
      groups: { geofence: { latitude: 58.0, longitude: 16.6, radius_meters: 20.0 } },
      windVector: [0, 3, 0],
    });
    // A run simulates to the last scene of its trajectories: the stack has no steps parameter any more.
    expect(draft.runs[0].stackParameters).toEqual({ speedup: 10 });
    expect(draft.policy).toMatchObject({ retention: "failures", maxTasks: 10, maxFailedVerdicts: null });
  });

  it("uses the cluster's domain configuration when the stored contents are the cluster's, and keeps contents that differ", () => {
    expect(draftFromStoredConfig(STORED_FULL_CHAIN, catalog, { clusterDomain: CLUSTER_DOMAIN }).domain).toMatchObject({ custom: false, colregsConstants: "" });
    // Line endings alone are no difference
    const windows = { ...CLUSTER_DOMAIN, vessel_types: "Ferry: {}\r\n" };
    expect(draftFromStoredConfig(STORED_FULL_CHAIN, catalog, { clusterDomain: windows }).domain.custom).toBe(false);

    const changed = { ...CLUSTER_DOMAIN, vessel_types: "Tanker: {}\n" };
    expect(draftFromStoredConfig(STORED_FULL_CHAIN, catalog, { clusterDomain: changed }).domain).toMatchObject({ custom: true, vesselTypes: "Ferry: {}\n", colregsConstants: "A: 1\n" });
    // Without the cluster's configuration nothing says the contents are its own
    expect(draftFromStoredConfig(STORED_FULL_CHAIN, catalog).domain.custom).toBe(true);
  });

  it("keeps the input items with their sources, as files the control node holds", () => {
    const draft = draftFromStoredConfig(STORED_FROM_ITEMS, catalog, { clusterDomain: CLUSTER_DOMAIN });
    expect(draft.input.items.map(({ name, source, uploadedAt }) => ({ name, source, uploadedAt }))).toEqual([
      { name: "case 12 scene", source: { campaign_id: "c-1", case_id: 12, step: "scene_generation" }, uploadedAt: null },
      { name: "uploaded", source: { file: "f.json" }, uploadedAt: null },
    ]);
    // Far in the future: a file an entry uses does not expire
    expect(checkDraft(draft, catalog, Date.UTC(2100, 0, 1))).toEqual([]);
    const config = plain(buildCampaignConfig(draft, catalog));
    expect(config.input).toEqual({
      items: [
        { name: "case 12 scene", ref: { sha256: SHA, size_bytes: 900, kind: "scene" }, source: { campaign_id: "c-1", case_id: 12, step: "scene_generation" } },
        { name: "uploaded", ref: { sha256: SHA, size_bytes: 5, kind: "scene" }, source: { file: "f.json" } },
      ],
    });
    // The straight generator has no parameter section of its own: the planner's empty one is not a parameter
    expect(config.trajectories).toEqual({ generator: "straight", timespan_s: 600, timeout_s: 1800, monitor: "post_hoc", failure_budget: 2, replicas: 1, monitor_timeout_s: 600 });
    expect([config.scope, config.execution]).toEqual([undefined, undefined]);
  });

  it("keeps uploaded scenario files, their quota as the scene generation replicas and without the failure budget of formats 1 to 3", () => {
    const scenario = { name: "my_head_on", ref: { sha256: SHA, size_bytes: 120, kind: "functional_scenario", media_type: "text/plain; charset=utf-8", pointer: null }, quota: 3, failure_budget: "unlimited" };
    const stored = { ...STORED_FULL_CHAIN, steps: ["scene_generation"], scope: [], input: { functional_scenarios: [scenario], items: [] } };
    const draft = draftFromStoredConfig(stored, catalog, { clusterDomain: CLUSTER_DOMAIN });
    expect(draft.input.scenarios).toEqual([expect.objectContaining({ name: "my_head_on", fileName: "my_head_on", uploadedAt: null })]);
    expect(Object.keys(draft.input.scenarios[0])).not.toContain("failureBudget");
    expect(Object.keys(draft.input.scenarios[0])).not.toContain("quota");
    expect([draft.scenes.replicas, draft.mergedQuotas]).toEqual([3, null]);
    expect(checkDraft(draft, catalog, Date.UTC(2100, 0, 1))).toEqual([]);
    const config = plain(buildCampaignConfig(draft, catalog));
    expect(config.input).toEqual({
      functional_scenarios: [{ name: "my_head_on", ref: { sha256: SHA, size_bytes: 120, kind: "functional_scenario", media_type: "text/plain; charset=utf-8" } }],
    });
    expect(config.scope).toBeUndefined();
  });

  it("leaves out an input entry it cannot read", () => {
    const stored = { ...STORED_FROM_ITEMS, input: { functional_scenarios: [{ name: "no ref" }], items: [{ name: "no source", ref: { sha256: SHA, kind: "scene" }, source: {} }, "text"] } };
    expect(draftFromStoredConfig(stored, catalog).input).toEqual({ scenarios: [], items: [] });
  });

  it("uses every machine whatever the campaign named, and says what it named", () => {
    expect(namedAllocation(STORED_FULL_CHAIN)).toEqual([]);
    const resources = { ...STORED_RESOURCES, worker_nodes: ["worker-node-2"], required_labels: { gpu: "yes" }, queue_depth: { ...STORED_RESOURCES.queue_depth, simulate: 4 }, priority: 5 };
    const stored = { ...STORED_FULL_CHAIN, resources };
    const named = draftFromStoredConfig(stored, catalog);
    // The new campaign names no machines, no labels and no priority: the wizard offers none of them
    expect(buildCampaignConfig(named, catalog).resources).toEqual({ priority: 0 });
    expect(namedAllocation(stored)).toEqual(["one chosen machine", "machine labels", "priority 5"]);
    expect(namedAllocation({ ...stored, resources: { ...resources, worker_nodes: ["a", "b"], required_labels: {}, priority: 0 } })).toEqual(["2 chosen machines"]);
    expect(namedAllocation({})).toEqual([]);
  });

  it("reads a config stored before the steps existed as the whole chain, with its FECs under classes", () => {
    const stored = { name: "lab", scope: [{ classes: ["2vessel_0obstacle_scenarios/fec1"], patterns: [], quota: 2, failure_budget: 0 }], execution: STORED_FULL_CHAIN.execution, resources: STORED_RESOURCES, policy: STORED_POLICY };
    const draft = draftFromStoredConfig(stored, catalog);
    expect(draft.steps).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(draft.scope.map((entry) => entry.classes)).toEqual([["2vessel_0obstacle_scenarios/fec1"]]);
  });

  it("counts the runs whose stack the control node does not offer, only when the campaign simulates", () => {
    const carla = { ...STORED_FULL_CHAIN, execution: { runs: [storedRun("x", { simulation_layer: "carla", mode: "replay" })] } };
    expect(runsWithoutStack(draftFromStoredConfig(carla, catalog))).toBe(1);
    expect(runsWithoutStack(draftFromStoredConfig({ ...carla, steps: ["scene_generation"] }, catalog))).toBe(0);
  });
});

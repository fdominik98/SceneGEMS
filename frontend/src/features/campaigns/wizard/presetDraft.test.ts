import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { catalogStacksSchema } from "../../../domain/cluster/campaignApi";
import { sampleCatalogStacks } from "../../../test/fixtures/campaignCatalog";
import { buildCampaignConfig, type BuilderCatalog } from "./configBuilder";
import { draftFromConfig, draftHasEntries, presetConfigOf, stackIdOf } from "./presetDraft";
import { emptyDraft, emptyRun } from "./wizardState";

const parsedCatalog = catalogStacksSchema.parse(sampleCatalogStacks);
const catalog: BuilderCatalog = { stacks: parsedCatalog.stacks, generators: parsedCatalog.trajectory_generators };

/** `backend/assets/campaign_presets/05_usv_navigation_comparison.yaml` as the control node serves it (a preset holds no input). */
const USV_PRESET = parse(`
format: 4
name: "USV Navigation against the planned trajectories"
description: >-
  Three cases of every two- and three-vessel FEC, each simulated twice on the kinematic layer:
  once replaying the planned trajectories and once with USV Navigation steering the own ship.
  Comparing the verdicts of the two runs shows where the controller departs from a compliant plan.
steps: [scene_generation, trajectory_generation, simulation]
scope:
  - patterns: [2vessel_*_scenarios, 3vessel_*_scenarios]
domain:
  enforce_low_tcpa: false
scene_generation:
  replicas: 3
  timeout_s: 120
  failure_budget: 2
trajectories:
  generator: monitor_driven_rrt
  timeout_s: 1800
  failure_budget: 2
execution:
  runs:
    - name: planned trajectories
      stack: {simulation_layer: kinematic, mode: replay}
      repeats: 1
      monitor: post_hoc
    - name: usv navigation own ship
      stack: {simulation_layer: kinematic, mode: usv_navigation}
      repeats: 1
      monitor: post_hoc
  failure_budget: 2
  monitor_timeout_s: 600
policy:
  retention: all
  seed: 20261029
`) as Record<string, unknown>;

/** The same preset as it was in format 3: a quota and a failure budget per FEC, the scene generation's timeout in the domain and no limits per step. */
const USV_PRESET_FORMAT_3 = parse(`
format: 3
name: "USV Navigation against the planned trajectories"
steps: [scene_generation, trajectory_generation, simulation]
scope:
  - patterns: [2vessel_*_scenarios, 3vessel_*_scenarios]
    quota: 3
    failure_budget: 3
domain:
  scene_generation_timeout_s: 90
  enforce_low_tcpa: false
trajectories:
  generator: monitor_driven_rrt
  timeout_s: 900
  params: {timeout: 60, maxIterations: 4000}
execution:
  runs:
    - name: planned trajectories
      stack: {simulation_layer: kinematic, mode: replay}
      repeats: 1
      monitor: post_hoc
policy:
  retention: all
  seed: 20261029
`) as Record<string, unknown>;

/** Without the ids the draft gives its list entries. */
function withoutIds(config: Record<string, unknown>) {
  return JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
}

describe("draftFromConfig", () => {
  it("turns a shipped preset into a draft that builds the same config", () => {
    const draft = draftFromConfig(USV_PRESET, catalog);
    expect(draft.name).toBe("USV Navigation against the planned trajectories");
    expect(draft.runs.map((run) => [run.name, run.stackId])).toEqual([
      ["planned trajectories", "kinematic.replay"],
      ["usv navigation own ship", "kinematic.usv_navigation"],
    ]);
    expect(draft.domain).toMatchObject({ custom: false });
    expect(draft.scenes).toEqual({ replicas: 3, timeoutS: 120, failureBudget: 2, monitorTimeoutS: 600 });
    expect(draft.mergedQuotas).toBeNull();
    const stated = (name: string) => ({ ...(USV_PRESET[name] as Record<string, unknown>), replicas: 1 });
    // The builder states every step's replicas, which the preset leaves to their default after the first step
    expect(withoutIds(buildCampaignConfig(draft, catalog))).toEqual({
      ...USV_PRESET,
      trajectories: stated("trajectories"),
      execution: stated("execution"),
      resources: { priority: 0 },
      policy: { retention: "all", keep_frames: false, seed: 20261029 },
    });
  });

  it("keeps the replicas and limits a format 4 config states, each step its own", () => {
    const config = {
      ...USV_PRESET,
      scene_generation: { monitor: "post_hoc", replicas: 4, timeout_s: 30, failure_budget: 0, monitor_timeout_s: 45 },
      trajectories: { generator: "monitor_driven_rrt", timeout_s: 700, failure_budget: 5, replicas: 5, monitor: "post_hoc", monitor_timeout_s: 90 },
      execution: {
        runs: [{ stack: { simulation_layer: "kinematic", mode: "replay" }, repeats: 2, monitor: "post_hoc" }],
        timeout_s: 1200,
        failure_budget: 20,
        monitor_timeout_s: 100,
        calibration_timeout_s: 200,
        replicas: 6,
      },
    };
    const draft = draftFromConfig(config, catalog);
    expect(draft.scenes).toEqual({ replicas: 4, timeoutS: 30, failureBudget: 0, monitorTimeoutS: 45 });
    expect(draft.trajectories).toMatchObject({ replicas: 5, timeoutS: 700, failureBudget: 5, monitorTimeoutS: 90, parameters: {} });
    expect(draft.execution).toEqual({ replicas: 6, timeoutS: 1200, failureBudget: 20, monitorTimeoutS: 100, calibrationTimeoutS: 200 });
    const built = buildCampaignConfig(draft, catalog);
    expect([built.scene_generation, built.trajectories, built.execution]).toEqual([
      config.scene_generation,
      config.trajectories,
      { ...config.execution, runs: config.execution.runs.map((run) => ({ ...run })) },
    ]);
  });

  it("gives a config before format 4 the limits per step: its timeouts, the default budgets, none of its FEC budgets", () => {
    const draft = draftFromConfig(USV_PRESET_FORMAT_3, catalog);
    expect(draft.scenes).toEqual({ replicas: 3, timeoutS: 90, failureBudget: 2, monitorTimeoutS: 600 });
    expect(draft.trajectories).toMatchObject({ replicas: 1, timeoutS: 900, failureBudget: 2, monitorTimeoutS: 600, parameters: { maxIterations: 4000 } });
    expect(draft.execution).toEqual({ replicas: 1, timeoutS: null, failureBudget: 2, monitorTimeoutS: 600, calibrationTimeoutS: 600 });
    expect(draft.mergedQuotas).toBeNull();
    const built = buildCampaignConfig(draft, catalog);
    expect(built.format).toBe(4);
    expect(built.scope).toEqual([{ patterns: ["2vessel_*_scenarios", "3vessel_*_scenarios"] }]);
    expect(built.domain).toEqual({ enforce_low_tcpa: false });
    expect(built.scene_generation).toEqual({ replicas: 3, timeout_s: 90, failure_budget: 2 });
    // The search's own timeout is not offered any more: the step's timeout limits each try
    expect(built.trajectories).toEqual({ generator: "monitor_driven_rrt", params: { maxIterations: 4000 }, timeout_s: 900, failure_budget: 2, replicas: 1 });
  });

  it("takes the largest of differing quotas as the scene generation replicas, and keeps them for the review", () => {
    const scope = [
      { fecs: ["2vessel_0obstacle_scenarios/fec1"], quota: 2 },
      { patterns: ["3vessel_*_scenarios"], quota: 7 },
      { patterns: ["4vessel_*_scenarios"], quota: 2 },
    ];
    const draft = draftFromConfig({ ...USV_PRESET_FORMAT_3, scope }, catalog);
    expect([draft.scenes.replicas, draft.mergedQuotas]).toEqual([7, [2, 7]]);
    // A later start has items of one case each: its quotas, if a config kept any, say nothing
    const later = draftFromConfig({ ...USV_PRESET_FORMAT_3, steps: ["trajectory_generation", "simulation"], scope }, catalog);
    expect([later.scenes.replicas, later.mergedQuotas]).toEqual([1, null]);
  });

  it("keeps the replicas a config states over any quota it still has", () => {
    const draft = draftFromConfig({ ...USV_PRESET, scope: [{ patterns: ["2vessel_*"], quota: 9 }] }, catalog);
    expect([draft.scenes.replicas, draft.mergedQuotas]).toEqual([3, null]);
  });

  it("reads the quota of a saved preset of format 4 that states no replicas", () => {
    const draft = draftFromConfig({ ...USV_PRESET, scope: [{ patterns: ["2vessel_*"], quota: 9 }], scene_generation: { timeout_s: 60 } }, catalog);
    expect(draft.scenes.replicas).toBe(9);
  });

  it("does not read the trajectories' replicas as a parameter of the straight generator", () => {
    const draft = draftFromConfig({ ...USV_PRESET, trajectories: { generator: "straight", timespan_s: 60, replicas: 3 } }, catalog);
    expect([draft.trajectories.replicas, draft.trajectories.parameters]).toEqual([3, { timespan_s: 60 }]);
  });

  it("does not read limits from a config before format 4, which refuses them", () => {
    const draft = draftFromConfig({ ...USV_PRESET_FORMAT_3, scene_generation: { failure_budget: 9 }, execution: { runs: [], failure_budget: 9, timeout_s: 9 } }, catalog);
    expect([draft.scenes.failureBudget, draft.execution.failureBudget, draft.execution.timeoutS]).toEqual([2, 2, null]);
    expect(draftFromConfig({ ...USV_PRESET_FORMAT_3, execution: { runs: [], replicas: 9 } }, catalog).execution.replicas).toBe(1);
  });

  it("keeps the stack parameters, groups, environment and policy of a run", () => {
    const config = {
      format: 2,
      name: "sitl nightly",
      steps: ["simulation"],
      domain: { colregs_constants: "A: 1\n", vessel_types: "Ferry: {}\n", obstacle_types: "Buoy: {}\n" },
      execution: { runs: [{ stack: { simulation_layer: "ardupilot_sim", mode: "replay", speedup: 10, geofence: { radius_meters: 900 } }, repeats: 3, monitor: "post_hoc", seed: 7 }] },
      resources: { worker_nodes: ["worker-node-2"], required_labels: { gpu: "yes" }, queue_depth: { simulate: 4 }, priority: 5 },
      policy: { retention: "failures", keep_frames: true, seed: 3, stop: { max_cases: 10 } },
    };
    const draft = draftFromConfig(config, catalog);
    const [run] = draft.runs;
    expect(run).toMatchObject({ stackId: "ardupilot_sim.replay", repeats: 3, seed: 7, stackParameters: { speedup: 10 }, groups: { geofence: { radius_meters: 900 } } });
    expect(draft.domain).toMatchObject({ custom: true, colregsConstants: "A: 1\n" });
    // What the config says about machines, queues and priority is not taken over: the wizard has no such settings
    expect(Object.keys(draft)).not.toContain("resources");
    expect(buildCampaignConfig(draft, catalog).resources).toEqual({ priority: 0 });
    expect(draft.policy).toMatchObject({ retention: "failures", keepFrames: true, seed: 3, maxTasks: 10 });
    expect(buildCampaignConfig(draft, catalog).policy).toMatchObject({ stop: { max_tasks: 10 } });
    expect(draftFromConfig({ ...config, format: 4, policy: { stop: { max_tasks: 12 } } }, catalog).policy.maxTasks).toBe(12);
    expect(draft.steps).toEqual(["simulation"]);
  });

  it("reads a preset saved in format 2, whose entries list their FECs under classes, and writes it as format 4 without their budgets", () => {
    const draft = draftFromConfig({ ...USV_PRESET_FORMAT_3, format: 2, scope: [{ classes: ["2vessel_0obstacle_scenarios/fec1"], quota: 2, failure_budget: "unlimited" }] }, catalog);
    expect(draft.scope.map((entry) => entry.classes)).toEqual([["2vessel_0obstacle_scenarios/fec1"]]);
    expect(Object.keys(draft.scope[0])).not.toContain("failureBudget");
    expect(Object.keys(draft.scope[0])).not.toContain("quota");
    const config = buildCampaignConfig(draft, catalog);
    expect([config.format, config.scope, draft.scenes.replicas]).toEqual([4, [{ fecs: ["2vessel_0obstacle_scenarios/fec1"] }], 2]);
  });

  it("leaves a run without a stack the control node does not offer", () => {
    expect(stackIdOf({ simulation_layer: "carla" }, catalog)).toBe("");
    expect(stackIdOf({}, catalog)).toBe("kinematic.replay");
  });

  it("tells the stacks of a layer apart by their mode and control layer", () => {
    expect(stackIdOf({ simulation_layer: "ardupilot_sim" }, catalog)).toBe("ardupilot_sim.replay");
    expect(stackIdOf({ simulation_layer: "ardupilot_sim", mode: "usv_navigation" }, catalog)).toBe("ardupilot_sim.usv_navigation");
    expect(stackIdOf({ simulation_layer: "ardupilot_sim", control_layer: "ardupilot" }, catalog)).toBe("ardupilot_sim.replay"); // the implied control layer named
    expect(stackIdOf({ simulation_layer: "gazebo", control_layer: "custom" }, catalog)).toBe("gazebo_custom.replay");
    expect(stackIdOf({ simulation_layer: "gazebo", control_layer: "custom", mode: "usv_navigation" }, catalog)).toBe("gazebo_custom.usv_navigation");
    expect(stackIdOf({ simulation_layer: "gazebo" }, catalog)).toBe(""); // ArduPilot on Gazebo is not in the sample catalog
  });

  it("reads a custom controller run back with its parameters, groups and environment", () => {
    const usvNavigation = { goal: [100, 0], speed: 4, safety_radius: 30, control_horizon: 60 };
    const run = {
      stack: { simulation_layer: "gazebo", control_layer: "custom", mode: "usv_navigation", dt: 2, usv_navigation: usvNavigation },
      environment: { wind_vector: [0, 3, 0] },
      monitor: "live",
    };
    const draft = draftFromConfig({ ...USV_PRESET, execution: { runs: [run] } }, catalog);
    expect(draft.runs[0].stackId).toBe("gazebo_custom.usv_navigation");
    expect(draft.runs[0].stackParameters).toEqual({ dt: 2 });
    expect(draft.runs[0].groups).toEqual({ usv_navigation: usvNavigation });
    const written = (buildCampaignConfig(draft, catalog).execution as { runs: Record<string, unknown>[] }).runs[0];
    expect(written.stack).toEqual(run.stack);
    expect(written.environment).toEqual({ wind_vector: [0, 3, 0] });
  });
});

describe("presetConfigOf", () => {
  it("leaves out the input and the queue caps of full usage", () => {
    const draft = emptyDraft();
    draft.name = "from files";
    draft.steps = ["trajectory_generation", "simulation"];
    draft.input.items = [{ id: "i", name: "scene", ref: { sha256: "a".repeat(64), size_bytes: 1, kind: "scene" }, source: { file: "s.json" }, uploadedAt: 0 }];
    draft.runs = [{ ...emptyRun("kinematic.replay"), id: "r" }];
    const config = presetConfigOf(draft, { ...catalog, slots: { simulation: 64 } });
    expect(config.input).toBeUndefined();
    expect(config.resources).toEqual({ priority: 0 });
    expect(draftFromConfig(config, catalog).steps).toEqual(["trajectory_generation", "simulation"]);
  });
});

describe("draftHasEntries", () => {
  it("is false for an empty draft and true once something was entered", () => {
    expect(draftHasEntries(emptyDraft())).toBe(false);
    const named = emptyDraft();
    named.name = "x";
    expect(draftHasEntries(named)).toBe(true);
    const scoped = emptyDraft();
    scoped.scope[0].patterns = ["2vessel_*"];
    expect(draftHasEntries(scoped)).toBe(true);
  });
});

import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { catalogStacksSchema } from "../../../domain/cluster/campaignApi";
import { sampleCatalogStacks } from "../../../test/fixtures/campaignCatalog";
import { buildCampaignConfig, buildCampaignYaml, configToYaml, supportsEnvironment, type BuilderCatalog } from "./configBuilder";
import { emptyDraft, emptyRun, type WizardDraft } from "./wizardState";

/** The Phase 4 exit campaign (`backend/src/tests/scenegems_tool/assurance/campaign/data/exit_campaign.yaml`) as the wizard writes it: format 4 with the whole chain, each step's own limits. */
const EXIT_CAMPAIGN_YAML = `
format: 4
name: phase 4 exit campaign
description: Two- and three-vessel FECs with 15 scene generation replicas and USV Navigation on the kinematic layer.
steps: [scene_generation, trajectory_generation, simulation]
scope:
  - patterns: [2vessel_*_scenarios, 3vessel_*_scenarios]
domain:
  enforce_low_tcpa: false
scene_generation:
  replicas: 15
  timeout_s: 60
  failure_budget: 2
trajectories:
  generator: monitor_driven_rrt
  timeout_s: 1800
  failure_budget: 2
  replicas: 1
execution:
  runs:
    - name: usv_navigation
      stack:
        simulation_layer: kinematic
        mode: usv_navigation
      repeats: 1
      monitor: post_hoc
  failure_budget: 2
  monitor_timeout_s: 600
  replicas: 1
resources:
  priority: 0
policy:
  retention: all
  keep_frames: false
  seed: 20261025
`;

const parsedCatalog = catalogStacksSchema.parse(sampleCatalogStacks);
const catalog: BuilderCatalog = { stacks: parsedCatalog.stacks, generators: parsedCatalog.trajectory_generators };

function exitDraft(): WizardDraft {
  const draft = emptyDraft();
  draft.name = "phase 4 exit campaign";
  draft.description = "Two- and three-vessel FECs with 15 scene generation replicas and USV Navigation on the kinematic layer.";
  draft.scope = [{ id: "s1", classes: [], patterns: ["2vessel_*_scenarios", "3vessel_*_scenarios"] }];
  draft.scenes.replicas = 15;
  draft.runs = [{ ...emptyRun("kinematic.usv_navigation", "post_hoc"), id: "r1", name: "usv_navigation" }];
  draft.policy.seed = 20261025;
  return draft;
}

describe("buildCampaignConfig", () => {
  it("builds the exit campaign from the wizard's state", () => {
    expect(parse(buildCampaignYaml(exitDraft(), catalog))).toEqual(parse(EXIT_CAMPAIGN_YAML));
  });

  it("writes the sections in the config's order", () => {
    expect(Object.keys(buildCampaignConfig(exitDraft(), catalog))).toEqual([
      "format",
      "name",
      "description",
      "steps",
      "scope",
      "domain",
      "scene_generation",
      "trajectories",
      "execution",
      "resources",
      "policy",
    ]);
  });

  it("leaves the domain texts out while the control node's defaults are used, and writes them when customized", () => {
    const draft = exitDraft();
    expect(Object.keys(buildCampaignConfig(draft, catalog).domain as object)).toEqual(["enforce_low_tcpa"]);
    draft.domain.custom = true;
    draft.domain.colregsConstants = "# c\nA: 1\r\nB: 2\n";
    draft.domain.vesselTypes = "Unspecified:\n  length: 10\n";
    draft.domain.obstacleTypes = "Rock:\n  radius: 4\n";
    draft.domain.enforceLowTcpa = true;
    const domain = buildCampaignConfig(draft, catalog).domain as Record<string, unknown>;
    expect(Object.keys(domain)).toEqual(["colregs_constants", "vessel_types", "obstacle_types", "enforce_low_tcpa"]);
    expect(domain.colregs_constants).toBe("# c\nA: 1\nB: 2\n");
    expect(domain.enforce_low_tcpa).toBe(true);
  });

  it("keeps multi-line domain content intact through the YAML text", () => {
    const draft = exitDraft();
    draft.domain.custom = true;
    draft.domain.colregsConstants = "# Section: head on\nHEAD_ON_ANGLE: 0.3 # radians\n\nOTHER:\n  nested: 1.5\n";
    draft.domain.vesselTypes = "Unspecified:\n  length: 10\n  beam: 2\n";
    draft.domain.obstacleTypes = "Rock:\n  radius: 4\n";
    const text = buildCampaignYaml(draft, catalog);
    const parsed = parse(text) as { domain: Record<string, string> };
    expect(parsed.domain.colregs_constants).toBe(draft.domain.colregsConstants);
    expect(parsed.domain.vessel_types).toBe(draft.domain.vesselTypes);
    expect(text).toContain("colregs_constants: |");
  });

  it("writes the search parameters under params by their wire keys, and the straight timespan as a field", () => {
    const draft = exitDraft();
    draft.trajectories.parameters = { maxIterations: 4000, includeMonitorResults: false, bestRandomNodesK: 5, timeout: null };
    let trajectories = buildCampaignConfig(draft, catalog).trajectories as Record<string, unknown>;
    expect(trajectories).toEqual({
      generator: "monitor_driven_rrt",
      params: { bestRandomNodesK: 5, maxIterations: 4000, includeMonitorResults: false },
      timeout_s: 1800,
      failure_budget: 2,
      replicas: 1,
    });
    draft.trajectories.generator = "straight";
    draft.trajectories.parameters = { timespan_s: 120 };
    trajectories = buildCampaignConfig(draft, catalog).trajectories as Record<string, unknown>;
    expect(trajectories).toEqual({ generator: "straight", timespan_s: 120, timeout_s: 1800, failure_budget: 2, replicas: 1 });
  });

  it("does not write the search's own timeout: the step's timeout limits each try", () => {
    const draft = exitDraft();
    draft.trajectories.parameters = { timeout: 90, maxIterations: 4000 };
    expect(buildCampaignConfig(draft, catalog).trajectories).toMatchObject({ params: { maxIterations: 4000 }, timeout_s: 1800 });
    draft.trajectories.parameters = { timeout: 90 };
    expect(buildCampaignConfig(draft, catalog).trajectories).not.toHaveProperty("params");
  });

  it("writes each step's timeout and failure budget", () => {
    const draft = exitDraft();
    Object.assign(draft.scenes, { timeoutS: 120, failureBudget: 0 });
    Object.assign(draft.trajectories, { timeoutS: 900, failureBudget: 20 });
    Object.assign(draft.execution, { timeoutS: 2400, failureBudget: 1 });
    const config = buildCampaignConfig(draft, catalog);
    expect(config.scene_generation).toEqual({ replicas: 15, timeout_s: 120, failure_budget: 0 });
    expect(config.trajectories).toEqual({ generator: "monitor_driven_rrt", timeout_s: 900, failure_budget: 20, replicas: 1 });
    expect(config.execution).toMatchObject({ timeout_s: 2400, failure_budget: 1 });
  });

  it("writes each step's replicas, and no quota anywhere", () => {
    const draft = exitDraft();
    draft.scenes.replicas = 2;
    draft.trajectories.replicas = 3;
    draft.execution.replicas = 100;
    const config = buildCampaignConfig(draft, catalog);
    expect([config.scene_generation, config.trajectories, config.execution].map((section) => (section as { replicas: number }).replicas)).toEqual([2, 3, 100]);
    expect(buildCampaignYaml(draft, catalog)).not.toMatch(/quota|max_cases/);
  });

  it("leaves the replicas out while a box is empty, which the draft check reports", () => {
    const draft = exitDraft();
    draft.scenes.replicas = null;
    expect(buildCampaignConfig(draft, catalog).scene_generation).not.toHaveProperty("replicas");
  });

  it("leaves the run timeout out while it is empty, which is each stack's own default", () => {
    expect(buildCampaignConfig(exitDraft(), catalog).execution).not.toHaveProperty("timeout_s");
  });

  it("writes a monitor's time limit only where the step is monitored post hoc, and the calibration's only with repeats", () => {
    const draft = exitDraft();
    Object.assign(draft.scenes, { monitorTimeoutS: 100 });
    Object.assign(draft.trajectories, { monitorTimeoutS: 200 });
    Object.assign(draft.execution, { monitorTimeoutS: 300, calibrationTimeoutS: 400 });
    draft.runs[0].monitor = "live";
    let config = buildCampaignConfig(draft, catalog);
    for (const section of [config.scene_generation, config.trajectories, config.execution]) {
      expect(section).not.toHaveProperty("monitor_timeout_s");
    }
    expect(config.execution).not.toHaveProperty("calibration_timeout_s");

    draft.sceneMonitor = "post_hoc";
    draft.trajectoryMonitor = "post_hoc";
    draft.runs.push({ ...emptyRun("kinematic.replay", "post_hoc"), id: "r2", repeats: 3 });
    config = buildCampaignConfig(draft, catalog);
    expect(config.scene_generation).toMatchObject({ monitor: "post_hoc", monitor_timeout_s: 100 });
    expect(config.trajectories).toMatchObject({ monitor: "post_hoc", monitor_timeout_s: 200 });
    expect(config.execution).toMatchObject({ monitor_timeout_s: 300, calibration_timeout_s: 400 });
  });

  it("builds a run with its seed, repeats, live monitor, early stop and stack parameters", () => {
    const draft = exitDraft();
    Object.assign(draft.runs[0], { monitor: "live", earlyStop: true, seed: 7, repeats: 3, stackParameters: { dt: 0.5 } });
    const run = (buildCampaignConfig(draft, catalog).execution as { runs: Record<string, unknown>[] }).runs[0];
    expect(run).toEqual({
      name: "usv_navigation",
      stack: { simulation_layer: "kinematic", mode: "usv_navigation", dt: 0.5 },
      seed: 7,
      repeats: 3,
      monitor: "live",
      early_stop: true,
    });
  });

  it("writes the USV Navigation group only when it is set, with numbers and the runtime options", () => {
    const draft = exitDraft();
    const stackOf = () => ((buildCampaignConfig(draft, catalog).execution as { runs: { stack: Record<string, unknown> }[] }).runs[0].stack);
    expect(stackOf()).not.toHaveProperty("usv_navigation");
    draft.runs[0].groups = {
      usv_navigation: { goal: [100, -20.5], speed: 4, safety_radius: 30, control_horizon: 60, runtime_options: { K: 2 } },
    };
    expect(stackOf().usv_navigation).toEqual({ goal: [100, -20.5], speed: 4, safety_radius: 30, control_horizon: 60, runtime_options: { K: 2 } });
    const text = buildCampaignYaml(draft, catalog);
    expect(text).toContain("goal: [100, -20.5]");
  });

  it("writes the stack section that picks the catalog option: the control layer only for the custom controller", () => {
    const draft = exitDraft();
    const stackOf = (stackId: string) => {
      draft.runs[0] = { ...draft.runs[0], stackId, stackParameters: {}, groups: {} };
      return (buildCampaignConfig(draft, catalog).execution as { runs: { stack: Record<string, unknown> }[] }).runs[0].stack;
    };
    expect(stackOf("ardupilot_sim.usv_navigation")).toEqual({ simulation_layer: "ardupilot_sim", mode: "usv_navigation" });
    expect(stackOf("ardupilot_sim.replay")).toEqual({ simulation_layer: "ardupilot_sim", mode: "replay" });
    expect(stackOf("gazebo_custom.replay")).toEqual({ simulation_layer: "gazebo", control_layer: "custom", mode: "replay" });
    const older = { ...catalog, stacks: catalog.stacks.map((stack) => ({ ...stack, stack_section: undefined })) };
    draft.runs[0].stackId = "kinematic.usv_navigation";
    expect((buildCampaignConfig(draft, older).execution as { runs: { stack: Record<string, unknown> }[] }).runs[0].stack).toEqual({
      simulation_layer: "kinematic",
      mode: "usv_navigation",
    }); // an older control node's catalog
  });

  it("keeps the wind and waves of the custom controller, which supports them", () => {
    const draft = exitDraft();
    Object.assign(draft.runs[0], { stackId: "gazebo_custom.replay", groups: {}, windVector: [0, 3, 0], waves: { amplitude: 0.5, period: 5, steepness: 0, direction: [1, 0] } });
    const run = (buildCampaignConfig(draft, catalog).execution as { runs: Record<string, unknown>[] }).runs[0];
    expect(run.environment).toEqual({ wind_vector: [0, 3, 0], waves: { amplitude: 0.5, period: 5, steepness: 0, direction: [1, 0] } });
  });

  it("drops the environment of a stack that does not support it", () => {
    const draft = exitDraft();
    Object.assign(draft.runs[0], { windVector: [1, 2, 0], waves: { amplitude: 1, period: 2, steepness: 0.1, direction: [1, 0] } });
    const run = (buildCampaignConfig(draft, catalog).execution as { runs: Record<string, unknown>[] }).runs[0];
    expect(run).not.toHaveProperty("environment");
    const permissive: BuilderCatalog = {
      ...catalog,
      stacks: catalog.stacks.map((stack) => ({ ...stack, environment: { wind: "supported", waves: "unmeasured", interactive_only: false } })),
    };
    const withEnvironment = (buildCampaignConfig(draft, permissive).execution as { runs: Record<string, unknown>[] }).runs[0];
    expect(withEnvironment.environment).toEqual({ wind_vector: [1, 2, 0], waves: { amplitude: 1, period: 2, steepness: 0.1, direction: [1, 0] } });
    expect(supportsEnvironment(catalog.stacks[0])).toEqual({ wind: false, waves: false });
    expect(supportsEnvironment(undefined)).toEqual({ wind: false, waves: false });
  });

  it("names no worker nodes, labels or priority of its own, and sizes the queues to the cluster's slots", () => {
    const draft = exitDraft();
    // Every machine takes the campaign's jobs: the config names none, so machines that join later count too
    expect(buildCampaignConfig(draft, catalog).resources).toEqual({ priority: 0 });
    const cluster: BuilderCatalog = { ...catalog, slots: { scene_generation: 40, simulation: 12, "monitoring.post_hoc": 64 } };
    // A cap below the slots would leave slots without work: the caps follow the cluster, never below the defaults
    expect(buildCampaignConfig(draft, cluster).resources).toEqual({ queue_depth: { generate_scene: 40, monitor: 64 }, priority: 0 });
  });

  it("holds no allocation settings in the draft", () => {
    expect(Object.keys(exitDraft())).not.toContain("resources");
  });

  it("writes the stop conditions that are set", () => {
    const draft = exitDraft();
    Object.assign(draft.policy, { retention: "failures", keepFrames: true, maxTasks: 500, maxDurationS: 3600 });
    expect(buildCampaignConfig(draft, catalog).policy).toEqual({
      retention: "failures",
      keep_frames: true,
      seed: 20261025,
      stop: { max_tasks: 500, max_duration_s: 3600 },
    });
  });

  it("writes several scope entries, classes and patterns apart", () => {
    const draft = exitDraft();
    draft.scope = [
      { id: "a", classes: ["3vessel_0obstacle_scenarios/fec5"], patterns: [] },
      { id: "b", classes: [], patterns: ["4vessel_*_scenarios"] },
    ];
    expect(buildCampaignConfig(draft, catalog).scope).toEqual([{ fecs: ["3vessel_0obstacle_scenarios/fec5"] }, { patterns: ["4vessel_*_scenarios"] }]);
  });
});

describe("configToYaml", () => {
  it("does not fold long text and keeps lists of numbers inline", () => {
    const long = "word ".repeat(60).trim();
    const text = configToYaml({ description: long, point: [1, 2], names: ["a", "b"] });
    expect(text).toContain(`description: ${long}`);
    expect(text).toContain("point: [1, 2]");
    expect(text).toMatch(/names:\n {2}- a\n {2}- b/);
  });
});

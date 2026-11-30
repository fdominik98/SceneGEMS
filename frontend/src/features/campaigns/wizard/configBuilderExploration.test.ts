import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { catalogStacksSchema } from "../../../domain/cluster/campaignApi";
import { campaignPresetSchema } from "../../../domain/cluster/presetsApi";
import { sampleCatalogStacks } from "../../../test/fixtures/campaignCatalog";
import { requiredCapabilities } from "../resourcePlan";
import { buildCampaignConfig, type BuilderCatalog } from "./configBuilder";
import { checkDraft } from "./draftChecks";
import { describeSteps, presetFacts, scopeTags } from "./presetCatalog";
import { draftFromConfig, draftHasEntries, presetConfigOf, withDefaultSpecification } from "./presetDraft";
import { parseReason } from "./reasons";
import { inputKindOf, normalizeSteps, stepRange, visibleWizardSteps } from "./stepPlan";
import { emptyDraft, emptyRun, normalizeDraft, type WizardDraft } from "./wizardState";

/** A campaign that starts with the design space exploration: the draft, the config section, its inverse and its checks. */

const parsedCatalog = catalogStacksSchema.parse(sampleCatalogStacks);
const catalog: BuilderCatalog = { stacks: parsedCatalog.stacks, generators: parsedCatalog.trajectory_generators };

const SPECIFICATION = "abstract class Vessel.\nclass OS extends Vessel.\n";

function exploring(steps: WizardDraft["steps"] = ["design_space_exploration", "scene_generation"]): WizardDraft {
  const draft = emptyDraft();
  draft.name = "explore";
  draft.steps = steps;
  draft.exploration = { specification: SPECIFICATION, specificationLabel: "the control node's default", scopes: ["TS = 2, StaticObstacle = 0"], maxFecs: 50, timeoutS: 300, replicas: 2, failureBudget: 4 };
  draft.runs = [{ ...emptyRun("kinematic.replay"), id: "r1" }];
  return draft;
}

/** `backend/assets/campaign_presets/13_design_space_exploration.yaml` as the control node serves it: no specification, the control node's default applies. */
const PRESET_13 = parse(`
format: 4
name: "Design space exploration: every three-vessel FEC, one case each"
description: >-
  The design space exploration finds every FEC of the default specification with two target
  ships and no static obstacle (28 FECs, the three-vessel family of the catalog). One case of each
  runs through scene generation, trajectory generation and a kinematic replay, judged by the post
  hoc monitor. Change the scope to explore another family; the campaign's FECs are whatever the
  exploration finds.
steps: [design_space_exploration, scene_generation, trajectory_generation, simulation]
design_space_exploration:
  # The specification is left out: the control node's default (backend/assets/design_space/) is explored.
  scopes: ["TS = 2, StaticObstacle = 0"]
  max_fecs: 1000
  timeout_s: 600
  replicas: 1
  failure_budget: 2
domain:
  enforce_low_tcpa: false
scene_generation:
  timeout_s: 60
  failure_budget: 2
trajectories:
  generator: monitor_driven_rrt
  timeout_s: 1800
  failure_budget: 2
execution:
  runs:
    - name: kinematic replay
      stack: {simulation_layer: kinematic, mode: replay}
      repeats: 1
      monitor: post_hoc
  failure_budget: 2
  monitor_timeout_s: 600
policy:
  retention: all
  seed: 20261110
`) as Record<string, unknown>;

describe("the steps of a campaign that explores", () => {
  it("starts the chain with the exploration, which a default draft does not run", () => {
    expect(emptyDraft().steps).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(normalizeSteps([])).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(normalizeSteps(["simulation", "design_space_exploration"])).toEqual(["design_space_exploration", "scene_generation", "trajectory_generation", "simulation"]);
    expect(stepRange("design_space_exploration", "design_space_exploration")).toEqual(["design_space_exploration"]);
  });

  it("shows the exploration page before scene generation and takes no input", () => {
    expect(visibleWizardSteps(["design_space_exploration", "scene_generation"])).toEqual(["steps", "input", "domain", "exploration", "scenes", "resources", "policy", "review"]);
    expect(visibleWizardSteps(["scene_generation"])).not.toContain("exploration");
    expect(inputKindOf(["design_space_exploration"])).toBe("explored");
  });

  it("keeps a stored draft without the exploration as it was", () => {
    const stored = JSON.parse(JSON.stringify(emptyDraft())) as Record<string, unknown>;
    delete stored.exploration;
    const draft = normalizeDraft(stored);
    expect(draft.steps).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(draft.exploration).toEqual(emptyDraft().exploration);
  });

  it("sends the control node's reasons about the section to the exploration page", () => {
    expect(parseReason("design_space_exploration.scopes: Value error, scope 1: 'TS' is not a scope entry")).toMatchObject({ step: "exploration", field: "scopes" });
  });
});

describe("the config of a campaign that explores", () => {
  it("writes the section and leaves out the scope entries and the input", () => {
    const draft = exploring();
    draft.input.scenarios = [{ id: "f", fileName: "a.problem", name: "a", ref: { sha256: "a".repeat(64), kind: "functional_scenario" }, uploadedAt: 0 }];
    const config = buildCampaignConfig(draft, catalog);
    expect(config.steps).toEqual(["design_space_exploration", "scene_generation"]);
    expect(config.design_space_exploration).toEqual({ specification: SPECIFICATION, scopes: ["TS = 2, StaticObstacle = 0"], max_fecs: 50, timeout_s: 300, replicas: 2, failure_budget: 4 });
    expect(config.scene_generation).toMatchObject({ replicas: 1 });
    expect(config.scope).toBeUndefined();
    expect(config.input).toBeUndefined();
  });

  it("writes every scope, trimmed, in the order given", () => {
    const draft = exploring();
    draft.exploration.scopes = [" TS = 2, StaticObstacle = 0 ", "TS = 3, StaticObstacle = 0..1"];
    expect(buildCampaignConfig(draft, catalog).design_space_exploration).toMatchObject({ scopes: ["TS = 2, StaticObstacle = 0", "TS = 3, StaticObstacle = 0..1"] });
  });

  it("writes null for every FEC and leaves out an empty specification for the control node's default", () => {
    const draft = exploring(["design_space_exploration"]);
    draft.exploration.maxFecs = null;
    draft.exploration.specification = "";
    expect(buildCampaignConfig(draft, catalog).design_space_exploration).toEqual({ scopes: ["TS = 2, StaticObstacle = 0"], max_fecs: null, timeout_s: 300, replicas: 2, failure_budget: 4 });
  });

  it("gives the exploration of a config before format 4 its one scope and the default failure budget: its budget was every explored FEC's", () => {
    const section = { scope: "TS = 2", max_fecs: 100, timeout_s: 120, quota: 3, failure_budget: "unlimited" };
    const draft = draftFromConfig({ format: 3, name: "older", steps: ["design_space_exploration"], design_space_exploration: section }, catalog);
    expect(draft.exploration).toMatchObject({ scopes: ["TS = 2"], maxFecs: 100, timeoutS: 120, replicas: 1, failureBudget: 2 });
    // The exploration alone ran no cases, so its quota says nothing now
    expect([draft.scenes.replicas, draft.mergedQuotas]).toEqual([1, null]);
    const newer = { scopes: ["TS = 2", "TS = 3"], replicas: 4, failure_budget: 0 };
    expect(draftFromConfig({ format: 4, name: "newer", steps: ["design_space_exploration"], design_space_exploration: newer }, catalog).exploration).toMatchObject({
      scopes: ["TS = 2", "TS = 3"],
      replicas: 4,
      failureBudget: 0,
    });
  });

  it("turns the quota of every explored FEC of a config before format 4 into the scene generation replicas", () => {
    const section = { scope: "TS = 2", max_fecs: 100, timeout_s: 120, quota: 3, failure_budget: 0 };
    const draft = draftFromConfig({ format: 3, name: "older", steps: ["design_space_exploration", "scene_generation"], design_space_exploration: section }, catalog);
    expect([draft.exploration.replicas, draft.scenes.replicas, draft.mergedQuotas]).toEqual([1, 3, null]);
    const built = buildCampaignConfig(draft, catalog);
    expect(built.scene_generation).toMatchObject({ replicas: 3 });
    expect(built.design_space_exploration).toMatchObject({ scopes: ["TS = 2"], replicas: 1 });
  });

  it("has no section when the campaign does not explore", () => {
    expect(buildCampaignConfig(emptyDraft(), catalog).design_space_exploration).toBeUndefined();
  });

  it("reads the section back as the draft that builds the same config", () => {
    const config = buildCampaignConfig(exploring(), catalog);
    const draft = draftFromConfig(config, catalog);
    expect(draft.exploration).toMatchObject({ specification: SPECIFICATION, scopes: ["TS = 2, StaticObstacle = 0"], maxFecs: 50, timeoutS: 300, replicas: 2, failureBudget: 4 });
    expect(JSON.parse(JSON.stringify(buildCampaignConfig(draft, catalog)))).toEqual(JSON.parse(JSON.stringify(config)));
    expect(presetConfigOf(exploring(), catalog).design_space_exploration).toEqual(config.design_space_exploration);
  });

  it("reads a preset that leaves the specification to the control node, and builds it again without one", () => {
    const draft = draftFromConfig(PRESET_13, catalog);
    expect(draft.steps).toEqual(["design_space_exploration", "scene_generation", "trajectory_generation", "simulation"]);
    expect(draft.exploration).toMatchObject({ specification: "", scopes: ["TS = 2, StaticObstacle = 0"], maxFecs: 1000, timeoutS: 600, replicas: 1, failureBudget: 2 });
    const stated = (name: string) => ({ ...(PRESET_13[name] as Record<string, unknown>), replicas: 1 });
    // The builder states every step's replicas, which the preset leaves to their default after the first step
    expect(JSON.parse(JSON.stringify(buildCampaignConfig(draft, catalog)))).toEqual({
      ...PRESET_13,
      scene_generation: stated("scene_generation"),
      trajectories: stated("trajectories"),
      execution: stated("execution"),
      resources: { priority: 0 },
      policy: { retention: "all", keep_frames: false, seed: 20261110 },
    });
  });

  it("starts such a preset from the control node's default, which the wizard then shows and sends", () => {
    const draft = draftFromConfig(PRESET_13, catalog);
    const filled = withDefaultSpecification(draft, { specification: "class OS.\r\n" }, "the control node's default");
    expect(filled.exploration).toMatchObject({ specification: "class OS.\n", specificationLabel: "the control node's default" });
    expect(withDefaultSpecification(draft, null, "x")).toBe(draft);
    expect(withDefaultSpecification(exploring(), { specification: "other" }, "x").exploration.specification).toBe(SPECIFICATION);
    expect(withDefaultSpecification(emptyDraft(), { specification: "other" }, "x").exploration.specification).toBe("");
  });

  it("counts an explored specification as an entry a preset would replace", () => {
    expect(draftHasEntries({ ...exploring(), name: "" })).toBe(true);
    expect(draftHasEntries({ ...emptyDraft(), exploration: exploring().exploration })).toBe(false);
  });
});

describe("the checks of a campaign that explores", () => {
  const problems = (draft: WizardDraft) =>
    checkDraft(draft, catalog, 0)
      .filter((reason) => reason.step === "exploration" || reason.step === "input")
      .map((reason) => [reason.step, reason.field, reason.message]);

  it("asks for a specification, a valid scope and the replicas, and no input", () => {
    expect(problems(exploring())).toEqual([]);
    const draft = exploring();
    draft.exploration.specification = " ";
    draft.exploration.scopes = ["TS = 2,"];
    draft.exploration.timeoutS = null;
    draft.exploration.replicas = 0;
    expect(problems(draft)).toEqual([
      ["exploration", "specification", "Write or load the metamodel and the well-formedness constraints."],
      ["exploration", "scopes.0", "The entry 2 is empty. Write Type = n or Type = a..b, separated by commas."],
      ["exploration", "replicas", "Replicas are a whole number from 1 to 100."],
      ["exploration", "timeout_s", "The timeout is above 0 seconds."],
    ]);
  });

  it("asks for scopes that differ, whatever order their entries are in", () => {
    const draft = exploring();
    draft.exploration.scopes = ["TS = 2, StaticObstacle = 0", "TS = 3", "StaticObstacle = 0..0, TS = 2..2", ""];
    expect(problems(draft)).toEqual([
      ["exploration", "scopes.2", "Scope 3 is the same as scope 1: the scopes have to differ."],
      ["exploration", "scopes.3", "Enter a scope, for example TS = 2, StaticObstacle = 0."],
    ]);
    draft.exploration.scopes = ["TS = 2", "TS = 2..3"];
    expect(problems(draft)).toEqual([]);
  });

  it("takes 1 to 20 scopes", () => {
    const draft = exploring();
    draft.exploration.scopes = Array.from({ length: 21 }, (_unused, index) => `TS = ${index + 1}`);
    expect(problems(draft)).toEqual([["exploration", "scopes", "The exploration takes 1 to 20 scopes."]]);
    draft.exploration.scopes = draft.exploration.scopes.slice(0, 20);
    expect(problems(draft)).toEqual([]);
    draft.exploration.scopes = [];
    expect(problems(draft)).toEqual([["exploration", "scopes", "The exploration takes 1 to 20 scopes."]]);
  });

  it("asks for the exploration's own failure budget, also when it runs alone", () => {
    const draft = exploring(["design_space_exploration"]);
    for (const failureBudget of [null, -1, 21, 1.5]) {
      draft.exploration.failureBudget = failureBudget;
      expect(problems(draft)).toEqual([["exploration", "failure_budget", "The failure budget is a whole number from 0 to 20."]]);
    }
    draft.exploration.failureBudget = 20;
    expect(problems(draft)).toEqual([]);
  });
});

describe("what a campaign that explores needs", () => {
  it("needs the exploration's job type and component", () => {
    const [first] = requiredCapabilities(buildCampaignConfig(exploring(), catalog));
    expect(first).toMatchObject({ jobType: "design_space_exploration", components: ["design_space_exploration"], stage: "explore_design_space" });
    expect(requiredCapabilities({ steps: ["scene_generation"] }).some((need) => need.jobType === "design_space_exploration")).toBe(false);
  });
});

describe("a preset that explores", () => {
  const preset = campaignPresetSchema.parse({
    preset_id: "13_design_space_exploration",
    name: "Design space exploration",
    description: "Every FEC of two target ships.",
    builtin: true,
    steps: PRESET_13.steps,
    config: PRESET_13,
    created_at: null,
    updated_at: null,
  });

  it("says that it explores the design space and sorts its steps with the whole chain", () => {
    const facts = presetFacts(preset, catalog, []);
    expect(facts.explores).toBe(true);
    expect(facts.fromInput).toBe(false);
    expect(scopeTags(facts)).toEqual(["Explores the design space, scope TS = 2, StaticObstacle = 0"]);
    const several = { ...preset, config: { ...preset.config, design_space_exploration: { scopes: ["TS = 2", "TS = 3"] } } };
    expect(scopeTags(presetFacts(several, catalog, []))).toEqual(["Explores the design space, 2 scopes"]);
    expect(describeSteps(preset.steps)).toBe("Design space exploration and the whole chain");
    expect(describeSteps(["scene_generation", "trajectory_generation", "simulation"])).toBe("Whole chain");
    expect(describeSteps(["design_space_exploration"])).toBe("Design space exploration");
  });
});

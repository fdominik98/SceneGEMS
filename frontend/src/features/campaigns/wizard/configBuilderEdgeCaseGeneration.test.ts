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

/** A campaign that starts with the edge case generation: the draft, the config section, its inverse and its checks. */

const parsedCatalog = catalogStacksSchema.parse(sampleCatalogStacks);
const catalog: BuilderCatalog = { stacks: parsedCatalog.stacks, generators: parsedCatalog.trajectory_generators };

const SPECIFICATION = "abstract class Vessel.\nclass OS extends Vessel.\n";

function edgeCaseCampaign(steps: WizardDraft["steps"] = ["edge_case_generation", "scene_generation"]): WizardDraft {
  const draft = emptyDraft();
  draft.name = "edge cases";
  draft.steps = steps;
  draft.edgeCaseGeneration = { specification: SPECIFICATION, specificationLabel: "the control node's default", scopes: ["TS = 2, StaticObstacle = 0"], maxFecs: 50, timeoutS: 300, replicas: 2, failureBudget: 4 };
  draft.runs = [{ ...emptyRun("kinematic.replay"), id: "r1" }];
  return draft;
}

/** `backend/assets/campaign_presets/13_edge_case_generation.yaml` as the control node serves it: no specification, the control node's default applies. */
const PRESET_13 = parse(`
format: 4
name: "Edge case generation: every three-vessel FEC, one case each"
description: >-
  The edge case generation finds every FEC of the default specification with two target
  ships and no static obstacle (28 FECs, the three-vessel family of the catalog). One case of each
  runs through scene generation, trajectory generation and a kinematic replay, judged by the post
  hoc monitor. Change the scope to generate another family; the campaign's FECs are whatever the
  edge case generation finds.
steps: [edge_case_generation, scene_generation, trajectory_generation, simulation]
edge_case_generation:
  # The specification is left out: the control node's default (backend/assets/edge_cases/) is taken.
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

describe("the steps of a campaign that generates edge cases", () => {
  it("starts the chain with the edge case generation, which a default draft does not run", () => {
    expect(emptyDraft().steps).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(normalizeSteps([])).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(normalizeSteps(["simulation", "edge_case_generation"])).toEqual(["edge_case_generation", "scene_generation", "trajectory_generation", "simulation"]);
    expect(stepRange("edge_case_generation", "edge_case_generation")).toEqual(["edge_case_generation"]);
  });

  it("shows the edge case generation page before scene generation and takes no input", () => {
    expect(visibleWizardSteps(["edge_case_generation", "scene_generation"])).toEqual(["steps", "input", "domain", "edgeCaseGeneration", "scenes", "resources", "policy", "review"]);
    expect(visibleWizardSteps(["scene_generation"])).not.toContain("edgeCaseGeneration");
    expect(inputKindOf(["edge_case_generation"])).toBe("generated");
  });

  it("keeps a stored draft without the edge case generation as it was", () => {
    const stored = JSON.parse(JSON.stringify(emptyDraft())) as Record<string, unknown>;
    delete stored.edgeCaseGeneration;
    const draft = normalizeDraft(stored);
    expect(draft.steps).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(draft.edgeCaseGeneration).toEqual(emptyDraft().edgeCaseGeneration);
  });

  it("sends the control node's reasons about the section to the edge case generation page", () => {
    expect(parseReason("edge_case_generation.scopes: Value error, scope 1: 'TS' is not a scope entry")).toMatchObject({ step: "edgeCaseGeneration", field: "scopes" });
  });
});

describe("the config of a campaign that generates edge cases", () => {
  it("writes the section and leaves out the scope entries and the input", () => {
    const draft = edgeCaseCampaign();
    draft.input.scenarios = [{ id: "f", fileName: "a.problem", name: "a", ref: { sha256: "a".repeat(64), kind: "functional_scenario" }, uploadedAt: 0 }];
    const config = buildCampaignConfig(draft, catalog);
    expect(config.steps).toEqual(["edge_case_generation", "scene_generation"]);
    expect(config.edge_case_generation).toEqual({ specification: SPECIFICATION, scopes: ["TS = 2, StaticObstacle = 0"], max_fecs: 50, timeout_s: 300, replicas: 2, failure_budget: 4 });
    expect(config.scene_generation).toMatchObject({ replicas: 1 });
    expect(config.scope).toBeUndefined();
    expect(config.input).toBeUndefined();
  });

  it("writes every scope, trimmed, in the order given", () => {
    const draft = edgeCaseCampaign();
    draft.edgeCaseGeneration.scopes = [" TS = 2, StaticObstacle = 0 ", "TS = 3, StaticObstacle = 0..1"];
    expect(buildCampaignConfig(draft, catalog).edge_case_generation).toMatchObject({ scopes: ["TS = 2, StaticObstacle = 0", "TS = 3, StaticObstacle = 0..1"] });
  });

  it("writes null for every FEC and leaves out an empty specification for the control node's default", () => {
    const draft = edgeCaseCampaign(["edge_case_generation"]);
    draft.edgeCaseGeneration.maxFecs = null;
    draft.edgeCaseGeneration.specification = "";
    expect(buildCampaignConfig(draft, catalog).edge_case_generation).toEqual({ scopes: ["TS = 2, StaticObstacle = 0"], max_fecs: null, timeout_s: 300, replicas: 2, failure_budget: 4 });
  });

  it("gives the edge case generation of a config before format 4 its one scope and the default failure budget: its budget was every generated FEC's", () => {
    const section = { scope: "TS = 2", max_fecs: 100, timeout_s: 120, quota: 3, failure_budget: "unlimited" };
    const draft = draftFromConfig({ format: 3, name: "older", steps: ["edge_case_generation"], edge_case_generation: section }, catalog);
    expect(draft.edgeCaseGeneration).toMatchObject({ scopes: ["TS = 2"], maxFecs: 100, timeoutS: 120, replicas: 1, failureBudget: 2 });
    // The edge case generation alone ran no cases, so its quota says nothing now
    expect([draft.scenes.replicas, draft.mergedQuotas]).toEqual([1, null]);
    const newer = { scopes: ["TS = 2", "TS = 3"], replicas: 4, failure_budget: 0 };
    expect(draftFromConfig({ format: 4, name: "newer", steps: ["edge_case_generation"], edge_case_generation: newer }, catalog).edgeCaseGeneration).toMatchObject({
      scopes: ["TS = 2", "TS = 3"],
      replicas: 4,
      failureBudget: 0,
    });
  });

  it("turns the quota of every generated FEC of a config before format 4 into the scene generation replicas", () => {
    const section = { scope: "TS = 2", max_fecs: 100, timeout_s: 120, quota: 3, failure_budget: 0 };
    const draft = draftFromConfig({ format: 3, name: "older", steps: ["edge_case_generation", "scene_generation"], edge_case_generation: section }, catalog);
    expect([draft.edgeCaseGeneration.replicas, draft.scenes.replicas, draft.mergedQuotas]).toEqual([1, 3, null]);
    const built = buildCampaignConfig(draft, catalog);
    expect(built.scene_generation).toMatchObject({ replicas: 3 });
    expect(built.edge_case_generation).toMatchObject({ scopes: ["TS = 2"], replicas: 1 });
  });

  it("has no section when the campaign does not generate", () => {
    expect(buildCampaignConfig(emptyDraft(), catalog).edge_case_generation).toBeUndefined();
  });

  it("reads the section back as the draft that builds the same config", () => {
    const config = buildCampaignConfig(edgeCaseCampaign(), catalog);
    const draft = draftFromConfig(config, catalog);
    expect(draft.edgeCaseGeneration).toMatchObject({ specification: SPECIFICATION, scopes: ["TS = 2, StaticObstacle = 0"], maxFecs: 50, timeoutS: 300, replicas: 2, failureBudget: 4 });
    expect(JSON.parse(JSON.stringify(buildCampaignConfig(draft, catalog)))).toEqual(JSON.parse(JSON.stringify(config)));
    expect(presetConfigOf(edgeCaseCampaign(), catalog).edge_case_generation).toEqual(config.edge_case_generation);
  });

  it("reads a preset that leaves the specification to the control node, and builds it again without one", () => {
    const draft = draftFromConfig(PRESET_13, catalog);
    expect(draft.steps).toEqual(["edge_case_generation", "scene_generation", "trajectory_generation", "simulation"]);
    expect(draft.edgeCaseGeneration).toMatchObject({ specification: "", scopes: ["TS = 2, StaticObstacle = 0"], maxFecs: 1000, timeoutS: 600, replicas: 1, failureBudget: 2 });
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
    expect(filled.edgeCaseGeneration).toMatchObject({ specification: "class OS.\n", specificationLabel: "the control node's default" });
    expect(withDefaultSpecification(draft, null, "x")).toBe(draft);
    expect(withDefaultSpecification(edgeCaseCampaign(), { specification: "other" }, "x").edgeCaseGeneration.specification).toBe(SPECIFICATION);
    expect(withDefaultSpecification(emptyDraft(), { specification: "other" }, "x").edgeCaseGeneration.specification).toBe("");
  });

  it("counts a generated specification as an entry a preset would replace", () => {
    expect(draftHasEntries({ ...edgeCaseCampaign(), name: "" })).toBe(true);
    expect(draftHasEntries({ ...emptyDraft(), edgeCaseGeneration: edgeCaseCampaign().edgeCaseGeneration })).toBe(false);
  });
});

describe("the checks of a campaign that generates edge cases", () => {
  const problems = (draft: WizardDraft) =>
    checkDraft(draft, catalog, 0)
      .filter((reason) => reason.step === "edgeCaseGeneration" || reason.step === "input")
      .map((reason) => [reason.step, reason.field, reason.message]);

  it("asks for a specification, a valid scope and the replicas, and no input", () => {
    expect(problems(edgeCaseCampaign())).toEqual([]);
    const draft = edgeCaseCampaign();
    draft.edgeCaseGeneration.specification = " ";
    draft.edgeCaseGeneration.scopes = ["TS = 2,"];
    draft.edgeCaseGeneration.timeoutS = null;
    draft.edgeCaseGeneration.replicas = 0;
    expect(problems(draft)).toEqual([
      ["edgeCaseGeneration", "specification", "Write or load the metamodel and the well-formedness constraints."],
      ["edgeCaseGeneration", "scopes.0", "The entry 2 is empty. Write Type = n or Type = a..b, separated by commas."],
      ["edgeCaseGeneration", "replicas", "Replicas are a whole number from 1 to 100."],
      ["edgeCaseGeneration", "timeout_s", "The timeout is above 0 seconds."],
    ]);
  });

  it("asks for scopes that differ, whatever order their entries are in", () => {
    const draft = edgeCaseCampaign();
    draft.edgeCaseGeneration.scopes = ["TS = 2, StaticObstacle = 0", "TS = 3", "StaticObstacle = 0..0, TS = 2..2", ""];
    expect(problems(draft)).toEqual([
      ["edgeCaseGeneration", "scopes.2", "Scope 3 is the same as scope 1: the scopes have to differ."],
      ["edgeCaseGeneration", "scopes.3", "Enter a scope, for example TS = 2, StaticObstacle = 0."],
    ]);
    draft.edgeCaseGeneration.scopes = ["TS = 2", "TS = 2..3"];
    expect(problems(draft)).toEqual([]);
  });

  it("takes 1 to 20 scopes", () => {
    const draft = edgeCaseCampaign();
    draft.edgeCaseGeneration.scopes = Array.from({ length: 21 }, (_unused, index) => `TS = ${index + 1}`);
    expect(problems(draft)).toEqual([["edgeCaseGeneration", "scopes", "The edge case generation takes 1 to 20 scopes."]]);
    draft.edgeCaseGeneration.scopes = draft.edgeCaseGeneration.scopes.slice(0, 20);
    expect(problems(draft)).toEqual([]);
    draft.edgeCaseGeneration.scopes = [];
    expect(problems(draft)).toEqual([["edgeCaseGeneration", "scopes", "The edge case generation takes 1 to 20 scopes."]]);
  });

  it("asks for the edge case generation's own failure budget, also when it runs alone", () => {
    const draft = edgeCaseCampaign(["edge_case_generation"]);
    for (const failureBudget of [null, -1, 21, 1.5]) {
      draft.edgeCaseGeneration.failureBudget = failureBudget;
      expect(problems(draft)).toEqual([["edgeCaseGeneration", "failure_budget", "The failure budget is a whole number from 0 to 20."]]);
    }
    draft.edgeCaseGeneration.failureBudget = 20;
    expect(problems(draft)).toEqual([]);
  });
});

describe("what a campaign that generates edge cases needs", () => {
  it("needs the edge case generation's job type and component", () => {
    const [first] = requiredCapabilities(buildCampaignConfig(edgeCaseCampaign(), catalog));
    expect(first).toMatchObject({ jobType: "edge_case_generation", components: ["edge_case_generation"], stage: "generate_edge_cases" });
    expect(requiredCapabilities({ steps: ["scene_generation"] }).some((need) => need.jobType === "edge_case_generation")).toBe(false);
  });
});

describe("a preset that generates edge cases", () => {
  const preset = campaignPresetSchema.parse({
    preset_id: "13_edge_case_generation",
    name: "Edge case generation",
    description: "Every FEC of two target ships.",
    builtin: true,
    steps: PRESET_13.steps,
    config: PRESET_13,
    created_at: null,
    updated_at: null,
  });

  it("says that it generates edge cases and sorts its steps with the whole chain", () => {
    const facts = presetFacts(preset, catalog, []);
    expect(facts.generatesEdgeCases).toBe(true);
    expect(facts.fromInput).toBe(false);
    expect(scopeTags(facts)).toEqual(["Generates edge cases, scope TS = 2, StaticObstacle = 0"]);
    const several = { ...preset, config: { ...preset.config, edge_case_generation: { scopes: ["TS = 2", "TS = 3"] } } };
    expect(scopeTags(presetFacts(several, catalog, []))).toEqual(["Generates edge cases, 2 scopes"]);
    expect(describeSteps(preset.steps)).toBe("Edge case generation and the whole chain");
    expect(describeSteps(["scene_generation", "trajectory_generation", "simulation"])).toBe("Whole chain");
    expect(describeSteps(["edge_case_generation"])).toBe("Edge case generation");
  });
});

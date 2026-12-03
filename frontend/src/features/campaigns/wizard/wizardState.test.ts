import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../../../test/memoryStorage";
import { createWizardStore, emptyDraft, migrateStoredWizard, normalizeDraft, WIZARD_STORAGE_KEY } from "./wizardState";

function storeWith(storage = new MemoryStorage()) {
  return { store: createWizardStore(storage), storage };
}

describe("wizard store", () => {
  it("starts with an empty draft at the steps page, running the whole chain", () => {
    const { store } = storeWith();
    expect(store.getState().step).toBe("steps");
    expect(store.getState().draft).toMatchObject({
      name: "",
      steps: ["scene_generation", "trajectory_generation", "simulation"],
      sceneMonitor: "empty",
      trajectoryMonitor: "empty",
      input: { scenarios: [], items: [] },
      scope: [{ classes: [], patterns: [] }],
      runs: [{ monitor: "post_hoc" }],
      scenes: { replicas: 1, timeoutS: 60, failureBudget: 2, monitorTimeoutS: 600 },
      trajectories: { replicas: 1, timeoutS: 1800, failureBudget: 2, monitorTimeoutS: 600 },
      execution: { replicas: 1, timeoutS: null, failureBudget: 2, monitorTimeoutS: 600, calibrationTimeoutS: 600 },
      edgeCaseGeneration: { scopes: [""], replicas: 1, timeoutS: 600, failureBudget: 2 },
      policy: { maxTasks: null },
      mergedQuotas: null,
    });
  });

  it("changes a copy of the draft and notifies", () => {
    const { store } = storeWith();
    const before = store.getState().draft;
    store.getState().update((draft) => {
      draft.name = "sweep";
      draft.runs[0].stackId = "kinematic.replay";
    });
    expect(store.getState().draft.name).toBe("sweep");
    expect(store.getState().draft.runs[0].stackId).toBe("kinematic.replay");
    expect(before.name).toBe("");
  });

  it("remembers the steps left behind", () => {
    const { store } = storeWith();
    store.getState().setStep("domain");
    store.getState().setStep("runs");
    store.getState().setStep("domain");
    expect(store.getState().visited).toEqual(["steps", "domain", "runs"]);
  });

  it("keeps the draft per browser: a new store on the same storage finds it", () => {
    const first = storeWith();
    first.store.getState().update((draft) => {
      draft.name = "half done";
      draft.domain.custom = true;
      draft.domain.vesselTypes = "A:\n  length: 3\n";
    });
    first.store.getState().setStep("runs");
    const second = storeWith(first.storage);
    expect(second.store.getState().step).toBe("runs");
    expect(second.store.getState().draft.name).toBe("half done");
    expect(second.store.getState().draft.domain.vesselTypes).toBe("A:\n  length: 3\n");
    expect(second.store.getState().visited).toEqual(["steps"]);
  });

  it("starts over on reset and stores the empty draft", () => {
    const { store, storage } = storeWith();
    store.getState().update((draft) => {
      draft.name = "x";
    });
    store.getState().setStep("policy");
    store.getState().reset();
    expect(store.getState().step).toBe("steps");
    expect(store.getState().draft.name).toBe("");
    expect(JSON.parse(storage.getItem(WIZARD_STORAGE_KEY) as string).state.draft.name).toBe("");
  });

  it("starts over from another draft on the first page, with a notice of where it came from that is not stored", () => {
    const { store, storage } = storeWith();
    store.getState().setStep("policy");
    const loaded = { ...emptyDraft(), name: "from history" };
    store.getState().replaceDraft(loaded, "Started from the config of a campaign.");
    expect(store.getState()).toMatchObject({ step: "steps", visited: [], notice: "Started from the config of a campaign." });
    expect(store.getState().draft.name).toBe("from history");
    expect(JSON.parse(storage.getItem(WIZARD_STORAGE_KEY) as string).state.notice).toBeUndefined();
    expect(storeWith(storage).store.getState().notice).toBeNull();

    // A draft from elsewhere (a preset) and a reset drop the notice
    store.getState().replaceDraft(emptyDraft());
    expect(store.getState().notice).toBeNull();
    store.getState().replaceDraft(loaded, "again");
    store.getState().reset();
    expect(store.getState().notice).toBeNull();
  });

  it("ignores a stored step it does not know", () => {
    const storage = new MemoryStorage();
    storage.setItem(WIZARD_STORAGE_KEY, JSON.stringify({ state: { step: "teleport", draft: { name: "kept" }, visited: ["scope", "bogus"] }, version: 1 }));
    const { store } = storeWith(storage);
    expect(store.getState().step).toBe("steps");
    expect(store.getState().draft.name).toBe("kept");
    expect(store.getState().visited).toEqual(["input"]);
  });

  it("opens a draft stored before Phase 6 as the full chain on the page that replaced the scope page", () => {
    const storage = new MemoryStorage();
    storage.setItem(
      WIZARD_STORAGE_KEY,
      JSON.stringify({
        state: {
          step: "scope",
          draft: { name: "old sweep", scope: [{ id: "s", classes: [], patterns: ["2vessel_*"], quota: 3, failureBudget: 1 }], runs: [{ stackId: "kinematic.replay" }] },
          visited: ["scope", "domain"],
        },
        version: 1,
      })
    );
    const { store } = storeWith(storage);
    const state = store.getState();
    expect(state.step).toBe("input");
    expect(state.visited).toEqual(["input", "domain"]);
    expect(state.draft).toMatchObject({
      name: "old sweep",
      steps: ["scene_generation", "trajectory_generation", "simulation"],
      sceneMonitor: "empty",
      trajectoryMonitor: "empty",
      input: { scenarios: [], items: [] },
      scope: [{ id: "s", classes: [], patterns: ["2vessel_*"] }],
      scenes: { replicas: 3 },
    });
    expect(Object.keys(state.draft.scope[0])).not.toContain("quota");
  });

  it("gives a version 2 draft each step's limits and drops the failure budget of every FEC", () => {
    const storage = new MemoryStorage();
    const draft = {
      name: "budgets per FEC",
      steps: ["edge_case_generation", "scene_generation", "trajectory_generation"],
      scope: [{ id: "s", classes: ["a/b"], patterns: [], quota: 3, failureBudget: "unlimited" }],
      input: { scenarios: [{ id: "f", fileName: "a.problem", name: "a", ref: { sha256: "ab", kind: "functional_scenario" }, quota: 2, failureBudget: 4, uploadedAt: null }], items: [] },
      edgeCaseGeneration: { specification: "class A.", specificationLabel: null, scope: "A = 1", maxFecs: 20, timeoutS: 90, quota: 2, failureBudget: 7 },
      domain: { custom: false, colregsConstants: "", vesselTypes: "", obstacleTypes: "", sceneGenerationTimeoutS: 240, enforceLowTcpa: true },
      trajectories: { generator: "monitor_driven_rrt", parameters: { timeout: 60, maxIterations: 500 }, timeoutS: 900 },
    };
    storage.setItem(WIZARD_STORAGE_KEY, JSON.stringify({ state: { step: "scenes", draft, visited: ["steps"] }, version: 2 }));
    const { store } = storeWith(storage);
    const migrated = store.getState().draft;
    expect(store.getState().step).toBe("scenes");
    // The quota of every generated FEC is the replicas of the scene generation task now
    expect(migrated.scenes).toEqual({ replicas: 2, timeoutS: 240, failureBudget: 2, monitorTimeoutS: 600 });
    expect(migrated.domain).toEqual({ custom: false, colregsConstants: "", vesselTypes: "", obstacleTypes: "", enforceLowTcpa: true });
    expect(migrated.trajectories).toEqual({ replicas: 1, generator: "monitor_driven_rrt", parameters: { maxIterations: 500 }, timeoutS: 900, failureBudget: 2, monitorTimeoutS: 600 });
    expect(migrated.execution).toEqual({ replicas: 1, timeoutS: null, failureBudget: 2, monitorTimeoutS: 600, calibrationTimeoutS: 600 });
    // The edge case generation's budget was every generated FEC's: its own starts from the default
    expect(migrated.edgeCaseGeneration).toEqual({ specification: "class A.", specificationLabel: null, scopes: ["A = 1"], maxFecs: 20, timeoutS: 90, replicas: 1, failureBudget: 2 });
    expect(migrated.scope).toEqual([{ id: "s", classes: ["a/b"], patterns: [] }]);
    expect(migrated.input.scenarios[0]).toEqual({ id: "f", fileName: "a.problem", name: "a", ref: { sha256: "ab", kind: "functional_scenario" }, uploadedAt: null });
    expect(migrated.mergedQuotas).toBeNull();
    // Stored again in the current version, which a later start reads as it is
    store.getState().update((next) => void (next.edgeCaseGeneration.failureBudget = 5));
    expect(JSON.parse(storage.getItem(WIZARD_STORAGE_KEY) as string).version).toBe(4);
    expect(storeWith(storage).store.getState().draft.edgeCaseGeneration.failureBudget).toBe(5);
  });

  it("gives a version 3 draft the largest quota as its scene generation replicas, its one scope as a list and its case limit as the task limit", () => {
    const storage = new MemoryStorage();
    const draft = {
      ...emptyDraft(),
      scope: [
        { id: "s", classes: ["a/b"], patterns: [], quota: 2 },
        { id: "t", classes: [], patterns: ["2vessel_*"], quota: 5 },
        // Nothing was picked into it: its quota says nothing while other entries do
        { id: "u", classes: [], patterns: [], quota: 9 },
      ],
      input: { scenarios: [{ id: "f", fileName: "a.problem", name: "a", ref: { sha256: "ab", kind: "functional_scenario" }, quota: 3, uploadedAt: null }], items: [] },
      scenes: { timeoutS: 90, failureBudget: 1, monitorTimeoutS: 600 },
      edgeCaseGeneration: { specification: "", specificationLabel: null, scope: "TS = 2", maxFecs: 1000, timeoutS: 600, quota: 4, failureBudget: 2 },
      policy: { retention: "all", keepFrames: false, seed: 0, maxCases: 100, maxFailedVerdicts: null, maxDurationS: null },
      mergedQuotas: undefined,
    };
    storage.setItem(WIZARD_STORAGE_KEY, JSON.stringify({ state: { step: "input", draft, visited: [] }, version: 3 }));
    const migrated = storeWith(storage).store.getState().draft;
    expect(migrated.scenes).toEqual({ replicas: 5, timeoutS: 90, failureBudget: 1, monitorTimeoutS: 600 });
    expect(migrated.mergedQuotas).toEqual([2, 3, 5]);
    expect(migrated.scope.map((entry) => Object.keys(entry))).toEqual([["id", "classes", "patterns"], ["id", "classes", "patterns"], ["id", "classes", "patterns"]]);
    expect(migrated.edgeCaseGeneration.scopes).toEqual(["TS = 2"]);
    expect(Object.keys(migrated.edgeCaseGeneration)).not.toContain("quota");
    expect(migrated.policy).toMatchObject({ maxTasks: 100 });
    expect(Object.keys(migrated.policy)).not.toContain("maxCases");
    // Reading the migrated draft again changes nothing, and the note stays with it
    expect(normalizeDraft(migrated)).toEqual(migrated);
  });

  it("leaves a later start's quotas out of its replicas, and an emptied quota box empty", () => {
    const scope = [{ id: "s", classes: ["a/b"], patterns: [], quota: 7 }];
    expect(normalizeDraft({ steps: ["trajectory_generation"], scope }).scenes.replicas).toBe(1);
    expect(normalizeDraft({ steps: ["scene_generation"], scope: [{ ...scope[0], quota: null }] }).scenes.replicas).toBeNull();
    expect(normalizeDraft({ steps: ["edge_case_generation"], edgeCaseGeneration: { scope: "TS = 2", quota: 7 } }).scenes.replicas).toBe(1);
    // A fresh draft of before with a quota on its still empty entry keeps what was entered
    expect(normalizeDraft({ steps: ["scene_generation"], scope: [{ id: "e", classes: [], patterns: [], quota: 4 }] }).scenes.replicas).toBe(4);
  });

  it("keeps an emptied scene timeout of a version 2 draft empty, for the check to ask for it", () => {
    expect(normalizeDraft({ domain: { sceneGenerationTimeoutS: null } }).scenes.timeoutS).toBeNull();
    expect(normalizeDraft({ domain: {} }).scenes.timeoutS).toBe(60);
  });

  it("keeps a draft of the current version as it was stored", () => {
    const first = storeWith();
    first.store.getState().update((draft) => {
      draft.steps = ["trajectory_generation", "simulation"];
      draft.trajectoryMonitor = "post_hoc";
      draft.execution.timeoutS = 900;
      draft.scenes.failureBudget = 0;
      draft.input.items.push({
        id: "i1",
        name: "case 5 scene",
        ref: { sha256: "ab", size_bytes: 12, kind: "scene" },
        source: { campaign_id: "c1", case_id: 5, step: "scene_generation" },
        uploadedAt: null,
      });
    });
    first.store.getState().setStep("input");
    const second = storeWith(first.storage);
    expect(second.store.getState().step).toBe("input");
    expect(second.store.getState().draft.steps).toEqual(["trajectory_generation", "simulation"]);
    expect(second.store.getState().draft.trajectoryMonitor).toBe("post_hoc");
    expect(second.store.getState().draft.execution.timeoutS).toBe(900);
    expect(second.store.getState().draft.scenes.failureBudget).toBe(0);
    expect(second.store.getState().draft.input.items[0]).toMatchObject({ name: "case 5 scene", source: { campaign_id: "c1" } });
  });
});

describe("normalizeDraft", () => {
  it("fills the sections a stored draft lacks", () => {
    const draft = normalizeDraft({ name: "old", resources: { priority: 3, queueDepth: { simulate: 8 } }, runs: [{ stackId: "kinematic.replay" }] });
    expect(draft.name).toBe("old");
    // A draft stored when the wizard still had allocation settings: they are dropped
    expect(Object.keys(draft)).not.toContain("resources");
    expect(draft.runs[0]).toMatchObject({ stackId: "kinematic.replay", monitor: "post_hoc", repeats: 1 });
    expect(draft.trajectories.generator).toBe("monitor_driven_rrt");
  });

  it("gives an empty draft for anything that is not an object", () => {
    expect(normalizeDraft(null).name).toBe(emptyDraft().name);
    expect(normalizeDraft("x").scope).toHaveLength(1);
  });
});

describe("normalizeDraft for the steps", () => {
  it("reads a draft without steps as the full chain and closes a gap in stored steps", () => {
    expect(normalizeDraft({ name: "x" }).steps).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(normalizeDraft({ steps: ["simulation", "scene_generation"] }).steps).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
    expect(normalizeDraft({ steps: ["trajectory_generation"] }).steps).toEqual(["trajectory_generation"]);
    expect(normalizeDraft({ steps: ["bogus"] }).steps).toEqual(["scene_generation", "trajectory_generation", "simulation"]);
  });

  it("reads anything but post_hoc as no monitor and fills the input lists", () => {
    const draft = normalizeDraft({ sceneMonitor: "live", trajectoryMonitor: "post_hoc", input: { items: "nope" } });
    expect(draft.sceneMonitor).toBe("empty");
    expect(draft.trajectoryMonitor).toBe("post_hoc");
    expect(draft.input).toEqual({ scenarios: [], items: [] });
  });
});

describe("migrateStoredWizard", () => {
  it("renames the scope page, drops unknown pages and repeats", () => {
    const migrated = migrateStoredWizard({ step: "scope", visited: ["scope", "bogus", "scope", "runs"], draft: { name: "n" } });
    expect(migrated.step).toBe("input");
    expect(migrated.visited).toEqual(["input", "runs"]);
    expect(migrated.draft.name).toBe("n");
  });

  it("gives an empty draft and no step for stored state that is not an object", () => {
    expect(migrateStoredWizard(undefined)).toMatchObject({ step: null, visited: [] });
    expect(migrateStoredWizard("x").draft.steps).toHaveLength(3);
  });
});

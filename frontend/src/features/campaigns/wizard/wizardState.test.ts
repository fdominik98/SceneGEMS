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
      scope: [{ quota: 1 }],
      runs: [{ monitor: "post_hoc" }],
      scenes: { timeoutS: 60, failureBudget: 2, monitorTimeoutS: 600 },
      trajectories: { timeoutS: 1800, failureBudget: 2, monitorTimeoutS: 600 },
      execution: { timeoutS: null, failureBudget: 2, monitorTimeoutS: 600, calibrationTimeoutS: 600 },
      exploration: { timeoutS: 600, failureBudget: 2 },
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
      scope: [{ patterns: ["2vessel_*"], quota: 3 }],
    });
  });

  it("gives a version 2 draft each step's limits and drops the failure budget of every FEC", () => {
    const storage = new MemoryStorage();
    const draft = {
      name: "budgets per FEC",
      steps: ["design_space_exploration", "scene_generation", "trajectory_generation"],
      scope: [{ id: "s", classes: ["a/b"], patterns: [], quota: 3, failureBudget: "unlimited" }],
      input: { scenarios: [{ id: "f", fileName: "a.problem", name: "a", ref: { sha256: "ab", kind: "functional_scenario" }, quota: 2, failureBudget: 4, uploadedAt: null }], items: [] },
      exploration: { specification: "class A.", specificationLabel: null, scope: "A = 1", maxFecs: 20, timeoutS: 90, quota: 2, failureBudget: 7 },
      domain: { custom: false, colregsConstants: "", vesselTypes: "", obstacleTypes: "", sceneGenerationTimeoutS: 240, enforceLowTcpa: true },
      trajectories: { generator: "monitor_driven_rrt", parameters: { timeout: 60, maxIterations: 500 }, timeoutS: 900 },
    };
    storage.setItem(WIZARD_STORAGE_KEY, JSON.stringify({ state: { step: "scenes", draft, visited: ["steps"] }, version: 2 }));
    const { store } = storeWith(storage);
    const migrated = store.getState().draft;
    expect(store.getState().step).toBe("scenes");
    expect(migrated.scenes).toEqual({ timeoutS: 240, failureBudget: 2, monitorTimeoutS: 600 });
    expect(migrated.domain).toEqual({ custom: false, colregsConstants: "", vesselTypes: "", obstacleTypes: "", enforceLowTcpa: true });
    expect(migrated.trajectories).toEqual({ generator: "monitor_driven_rrt", parameters: { maxIterations: 500 }, timeoutS: 900, failureBudget: 2, monitorTimeoutS: 600 });
    expect(migrated.execution).toEqual({ timeoutS: null, failureBudget: 2, monitorTimeoutS: 600, calibrationTimeoutS: 600 });
    // The exploration's budget was every explored FEC's: its own starts from the default
    expect(migrated.exploration).toMatchObject({ maxFecs: 20, timeoutS: 90, quota: 2, failureBudget: 2 });
    expect(migrated.scope).toEqual([{ id: "s", classes: ["a/b"], patterns: [], quota: 3 }]);
    expect(migrated.input.scenarios[0]).toEqual({ id: "f", fileName: "a.problem", name: "a", ref: { sha256: "ab", kind: "functional_scenario" }, quota: 2, uploadedAt: null });
    // Stored again in the current version, which a later start reads as it is
    store.getState().update((next) => void (next.exploration.failureBudget = 5));
    expect(JSON.parse(storage.getItem(WIZARD_STORAGE_KEY) as string).version).toBe(3);
    expect(storeWith(storage).store.getState().draft.exploration.failureBudget).toBe(5);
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

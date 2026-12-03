import { describe, expect, it } from "vitest";
import { migrateStoredWizard } from "../features/campaigns/wizard/wizardState";
import { EDGE_CASE_GENERATION_INPUT_KEY } from "../features/workbench/edgeCases/edgeCaseGenerationInputStore";
import { FEC_VIEW_KEY, SPECIFICATION_VIEW_KEY } from "../features/workbench/edgeCases/graphs/textOrGraph";
import { migratePageState, PAGE_STORES, pageStorageKey } from "../features/workbench/pages/pageStore";
import { carryOverRenamedState, KEYS_WITH_RENAMED_IDS, RENAMED_KEYS, renamedId, withRenamedIds, withRenamedWizardPage } from "./renamedState";
import { WORKBENCH_VIEWS } from "./uiStore";

/** Storage in memory that counts what it writes. */
function memoryStorage(initial: Record<string, unknown>) {
  const entries = new Map(Object.entries(initial).map(([key, value]) => [key, typeof value === "string" && value.startsWith("raw:") ? value.slice(4) : JSON.stringify(value)]));
  const writes: string[] = [];
  return {
    writes,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes.push(key);
      entries.set(key, value);
    },
    removeItem: (key: string) => {
      writes.push(key);
      entries.delete(key);
    },
    read: (key: string) => (entries.has(key) ? (JSON.parse(entries.get(key) as string) as unknown) : undefined),
  };
}

describe("ids as they are named now", () => {
  it.each([
    ["design_space_exploration", "edge_case_generation"],
    ["designSpaceExploration", "edgeCaseGeneration"],
    ["explored/0.1/00003", "generated/0.1/00003"],
    ["explored/00003", "generated/00003"],
    ["c1:design_space_exploration", "c1:edge_case_generation"],
    ["design_space_exploration/scope", "edge_case_generation/scope"],
    ["c1:explored/0.1/00003", "c1:generated/0.1/00003"],
    ["my_design_space_exploration", "my_design_space_exploration"],
    ["scene_generation", "scene_generation"],
    ["explored/notes", "explored/notes"],
    ["exploration", "exploration"],
    ["a design_space_exploration run", "a design_space_exploration run"],
    ["class design_space_exploration", "class design_space_exploration"],
  ])("%s is %s", (before, now) => {
    expect(renamedId(before)).toBe(now);
  });

  it("are renamed wherever a value holds them, keys included, and nothing else is", () => {
    expect(withRenamedIds({ a: ["design_space_exploration", 3, null, true], design_space_exploration: { step: "simulation" } })).toEqual({
      a: ["edge_case_generation", 3, null, true],
      edge_case_generation: { step: "simulation" },
    });
  });
});

describe("the stored state of a browser that used the former names", () => {
  const target = { page: "designSpaceExploration", campaignId: "c1", taskId: 4, step: "design_space_exploration", fecId: "explored/0.1/00003" };
  const before = () => ({
    "scenegems:ui": { state: { section: "workbench", workbenchView: "designSpaceExploration" }, version: 9 },
    "scenegems:design-space-exploration": { state: { specification: "class A.", scope: "A = 1" }, version: 1 },
    "scenegems:design-space-specification-view": "graph",
    "scenegems:design-space-fec-view": "text",
    "scenegems:workbench-page:designSpaceExploration": { state: { input: null, loaded: target, output: null }, version: 1 },
    "scenegems:workbench-page:sceneGeneration": {
      state: { input: { label: "FEC 3", origin: "history", ref: null, source: { campaign_id: "c1", task_id: 4, step: "design_space_exploration" } }, loaded: null, output: null },
      version: 1,
    },
    "scenegems:history-view": { state: { entryId: "c1", step: "design_space_exploration", taskTableViews: { "c1:design_space_exploration": { page: 2 }, "c1:simulation": { page: 1 } } }, version: 1 },
    "scenegems:campaign-wizard": {
      state: {
        step: "exploration",
        visited: ["steps", "exploration"],
        draft: {
          name: "exploration",
          steps: ["design_space_exploration", "scene_generation"],
          exploration: { specification: "// the design space exploration\nclass A.", scopes: ["A = 1"], replicas: 3 },
          input: { scenarios: [{ name: "a", source: { campaign_id: "c1", entry: "Two vessels", fec_id: "explored/0.1/00003" } }], items: [] },
        },
      },
      version: 4,
    },
    "scenegems:capabilities-view": { documentId: "design_space_exploration", views: { design_space_exploration: "metamodel" } },
    "scenegems:capabilities-positions": { "design_space_exploration:concrete": { "design_space_exploration/scope": { x: 1, y: 2 } } },
    "scenegems:theme": "raw:dark",
  });

  it("is read under the present names", () => {
    const storage = memoryStorage(before());
    carryOverRenamedState(storage);

    expect(storage.read("scenegems:ui")).toEqual({ state: { section: "workbench", workbenchView: "edgeCaseGeneration" }, version: 9 });
    expect(storage.read(EDGE_CASE_GENERATION_INPUT_KEY)).toEqual({ state: { specification: "class A.", scope: "A = 1" }, version: 1 });
    expect([storage.read(`scenegems:${SPECIFICATION_VIEW_KEY}`), storage.read(`scenegems:${FEC_VIEW_KEY}`)]).toEqual(["graph", "text"]);
    const page = storage.read(pageStorageKey("edgeCaseGeneration")) as { state: unknown; version: number };
    expect(migratePageState(page.state, page.version).loaded).toMatchObject({ page: "edgeCaseGeneration", step: "edge_case_generation", fecId: "generated/0.1/00003", taskId: 4 });
    expect(storage.read("scenegems:workbench-page:sceneGeneration")).toMatchObject({ state: { input: { source: { step: "edge_case_generation" } } } });
    expect(storage.read("scenegems:history-view")).toEqual({
      state: { entryId: "c1", step: "edge_case_generation", taskTableViews: { "c1:edge_case_generation": { page: 2 }, "c1:simulation": { page: 1 } } },
      version: 1,
    });
    expect(storage.read("scenegems:capabilities-view")).toEqual({ documentId: "edge_case_generation", views: { edge_case_generation: "metamodel" } });
    expect(storage.read("scenegems:capabilities-positions")).toEqual({ "edge_case_generation:concrete": { "edge_case_generation/scope": { x: 1, y: 2 } } });
    for (const key of Object.keys(RENAMED_KEYS)) {
      expect(storage.getItem(key)).toBeNull();
    }
    expect(storage.getItem("scenegems:theme")).toBe("dark");
  });

  it("keeps the wizard's draft, with its page, its steps and the texts the operator wrote", () => {
    const storage = memoryStorage(before());
    carryOverRenamedState(storage);
    const wizard = migrateStoredWizard((storage.read("scenegems:campaign-wizard") as { state: unknown }).state);
    expect([wizard.step, wizard.visited]).toEqual(["edgeCaseGeneration", ["steps", "edgeCaseGeneration"]]);
    expect(wizard.draft.name).toBe("exploration");
    expect(wizard.draft.steps).toEqual(["edge_case_generation", "scene_generation"]);
    expect(wizard.draft.edgeCaseGeneration).toMatchObject({ specification: "// the design space exploration\nclass A.", scopes: ["A = 1"], replicas: 3 });
    expect(wizard.draft.input.scenarios[0].source?.fec_id).toBe("generated/0.1/00003");
  });

  it("is written once: carrying it over again changes nothing", () => {
    const storage = memoryStorage(before());
    carryOverRenamedState(storage);
    storage.writes.length = 0;
    carryOverRenamedState(storage);
    expect(storage.writes).toEqual([]);
  });

  it("does not replace what the present names already hold", () => {
    const storage = memoryStorage({ "scenegems:design-space-fec-view": "text", "scenegems:edge-cases-fec-view": "graph" });
    carryOverRenamedState(storage);
    expect(storage.read("scenegems:edge-cases-fec-view")).toBe("graph");
    expect(storage.getItem("scenegems:design-space-fec-view")).toBeNull();
    expect(withRenamedWizardPage({ state: { draft: { exploration: 1, edgeCaseGeneration: 2 } } })).toEqual({ state: { draft: { edgeCaseGeneration: 2 } } });
  });

  it("leaves an empty storage and a text that is not JSON alone", () => {
    const storage = memoryStorage({ "scenegems:ui": "raw:{not json", "scenegems:campaign-wizard": null });
    carryOverRenamedState(storage);
    expect(storage.writes).toEqual([]);
    expect(storage.getItem("scenegems:ui")).toBe("{not json");
  });

  it("covers every page of the workbench", () => {
    expect(KEYS_WITH_RENAMED_IDS).toEqual(expect.arrayContaining(Object.keys(PAGE_STORES).map((page) => pageStorageKey(page as keyof typeof PAGE_STORES))));
    expect(WORKBENCH_VIEWS).toContain("edgeCaseGeneration");
  });
});

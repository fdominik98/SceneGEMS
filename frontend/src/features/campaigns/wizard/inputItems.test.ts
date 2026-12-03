import { describe, expect, it } from "vitest";
import { taskRowSchema } from "../../../domain/cluster/historyApi";
import { artifactRefSchema, classViewSchema } from "../../../domain/cluster/schemas";
import { sampleClass } from "../../../test/fixtures/clusterViews";
import { sampleArtifactRef, sampleTaskRow, STATE_LOG_SHA, TRAJECTORY_DATA_SHA } from "../../../test/fixtures/historyViews";
import { pickableOfFec, pickableOfTask } from "./historyOutputs";
import {
  baseName,
  configRefOf,
  itemFromOutput,
  itemFromUpload,
  itemsFromOutputs,
  outputProblem,
  outputUsable,
  sameOutput,
  sameScenario,
  scenarioFromOutput,
  scenarioFromUpload,
  scenariosFromOutputs,
  uniqueName,
  uploadHoursLeft,
  uploadNote,
} from "./inputItems";
import { fileProblem } from "./useArtifactUpload";
import { UPLOAD_LIFETIME_MS } from "./wizardState";

const pickable = (row: Record<string, unknown>) => pickableOfTask(taskRowSchema.parse(row));
/** Scene replica 0 of class-a (task 11), its trajectory task, the simulation task of its run 0, and scene replica 1, dropped. */
const SCENE = pickable(sampleTaskRow());
const TRAJECTORY = pickable(
  sampleTaskRow({
    task_id: 12,
    step: "trajectory_generation",
    parent_id: 11,
    path: "0/0",
    artifact: sampleArtifactRef({ sha256: TRAJECTORY_DATA_SHA, kind: "trajectory_data", pointer: "/trajectories" }),
    complete: true,
  })
);
const RUN = pickable(
  sampleTaskRow({
    task_id: 13,
    step: "simulation",
    parent_id: 12,
    path: "0/0/0.0",
    run_index: 0,
    artifact: sampleArtifactRef({ sha256: STATE_LOG_SHA, kind: "trajectories" }),
    run_record_id: 31,
    repeats: 1,
  })
);
const DROPPED = pickable(sampleTaskRow({ task_id: 14, path: "1", replica_index: 1, state: "dropped", reason: "scene is not valid", artifact: null, valid: false }));
const NOW = 1_800_000_000_000;

describe("names", () => {
  it("takes the file name without folder and extension", () => {
    expect(baseName("C:\\scenes\\head_on.json")).toBe("head_on");
    expect(baseName("a/b/two.parts.problem")).toBe("two.parts");
    expect(baseName(".hidden")).toBe(".hidden");
  });

  it("numbers a name that is taken", () => {
    expect(uniqueName("scene", [])).toBe("scene");
    expect(uniqueName("scene", ["scene"])).toBe("scene 2");
    expect(uniqueName("scene", ["scene", "scene 2"])).toBe("scene 3");
  });
});

describe("artifact references", () => {
  it("writes a reference without a null pointer and keeps a pointer that is set", () => {
    const plain = configRefOf(artifactRefSchema.parse(sampleArtifactRef()));
    expect(plain).toEqual({ sha256: expect.any(String), size_bytes: 20480, kind: "scene", media_type: "application/json" });
    expect(plain).not.toHaveProperty("pointer");
    expect(configRefOf(artifactRefSchema.parse(sampleArtifactRef({ kind: "trajectory_data", pointer: "/trajectories" }))).pointer).toBe("/trajectories");
  });
});

describe("items from outputs", () => {
  it("makes an item of a usable output with the task that made it as its source and a name from the entry and the task", () => {
    const made = itemFromOutput("Head-on", "c1", "scene_generation", SCENE, ["scene"], []);
    expect(made).toMatchObject({
      name: "Head-on task 1",
      source: { campaign_id: "c1", task_id: 11, step: "scene_generation" },
      ref: { kind: "scene" },
      uploadedAt: null,
    });
    expect(made?.ref).not.toHaveProperty("pointer");
  });

  it("keeps the pointer of trajectory data and names the run of a simulation task", () => {
    const planned = itemFromOutput("Plan", "c1", "trajectory_generation", TRAJECTORY, ["trajectory_data", "trajectories"], []);
    expect(planned?.ref).toMatchObject({ kind: "trajectory_data", pointer: "/trajectories" });
    const run = itemFromOutput("Sim", "c2", "simulation", RUN, ["trajectory_data", "trajectories"], []);
    expect(planned?.name).toBe("Plan task 1 / 1");
    expect(run?.name).toBe("Sim task 1 / 1 / run 1");
    expect(run?.source).toEqual({ campaign_id: "c2", task_id: 13, step: "simulation" });
    expect(run?.ref.kind).toBe("trajectories");
  });

  it("gives a second item of the same name a number", () => {
    expect(itemFromOutput("Head-on", "c1", "scene_generation", SCENE, ["scene"], ["Head-on task 1"])?.name).toBe("Head-on task 1 2");
  });

  it("refuses outputs that are dropped, invalid or of another kind, and says why", () => {
    expect(outputUsable(DROPPED, ["scene"])).toBe(false);
    expect(outputProblem(DROPPED, ["scene"])).toBe("scene is not valid");
    expect(itemFromOutput("x", "c1", "scene_generation", DROPPED, ["scene"], [])).toBeNull();
    expect(outputProblem(SCENE, ["trajectory_data"])).toBe("a scene, not usable here");
    expect(outputProblem({ ...SCENE, valid: false }, ["scene"])).toBe("not valid");
    expect(outputProblem(SCENE, ["scene"])).toBeNull();
    expect(outputProblem({ ...SCENE, artifact: null, reason: null }, ["scene"])).toBe("no output");
  });

  it("knows an output that is an item already", () => {
    const made = itemFromOutput("Head-on", "c1", "scene_generation", SCENE, ["scene"], []);
    expect(made).not.toBeNull();
    if (made) {
      expect(sameOutput(made, "c1", "scene_generation", SCENE)).toBe(true);
      expect(sameOutput(made, "c2", "scene_generation", SCENE)).toBe(false);
      expect(sameOutput(made, "c1", "scene_generation", { ...SCENE, task_id: 12 })).toBe(false);
      expect(sameOutput(made, "c1", "trajectory_generation", SCENE)).toBe(false);
      expect(sameOutput({ ...made, source: { file: "f.json" } }, "c1", "scene_generation", SCENE)).toBe(false);
      // An item kept from before tasks names a case: its number is no task's, so it stands for no output
      expect(sameOutput({ ...made, source: { campaign_id: "c1", case_id: 11, step: "scene_generation" } }, "c1", "scene_generation", SCENE)).toBe(false);
    }
  });
});

describe("items from uploads", () => {
  const ref = artifactRefSchema.parse(sampleArtifactRef({ kind: "scene" }));

  it("makes an item named after the file with the file as its source", () => {
    const made = itemFromUpload("head_on.json", ref, ["other"], NOW);
    expect(made).toMatchObject({ name: "head_on", source: { file: "head_on.json" }, uploadedAt: NOW, ref: { kind: "scene" } });
  });

  it("makes a scenario with a name without a slash and a name of its own, and no quota", () => {
    const functional = artifactRefSchema.parse(sampleArtifactRef({ kind: "functional_scenario", media_type: "text/plain" }));
    const made = scenarioFromUpload("my_head_on.problem", functional, ["my_head_on"], NOW);
    expect(made).toMatchObject({ name: "my_head_on 2", fileName: "my_head_on.problem", uploadedAt: NOW });
    expect(made).not.toHaveProperty("quota");
    expect(scenarioFromUpload("a/b.problem", functional, [], NOW).name).toBe("b");
  });
});

describe("upload expiry notes", () => {
  it("counts the hours left, rounding up, and zero once gone", () => {
    expect(uploadHoursLeft(NOW, NOW)).toBe(24);
    expect(uploadHoursLeft(NOW - UPLOAD_LIFETIME_MS + 1000, NOW)).toBe(1);
    expect(uploadHoursLeft(NOW - UPLOAD_LIFETIME_MS, NOW)).toBe(0);
    expect(uploadHoursLeft(null, NOW)).toBeNull();
    // A clock that was read before the upload never shows more than the 24 hours
    expect(uploadHoursLeft(NOW + 5000, NOW)).toBe(24);
  });

  it("says when the control node deletes an upload and that history outputs are kept", () => {
    expect(uploadNote(NOW, NOW)).toContain("about 24 hours unless a campaign uses it");
    expect(uploadNote(NOW - UPLOAD_LIFETIME_MS + 1000, NOW)).toContain("about 1 hour ");
    expect(uploadNote(NOW - UPLOAD_LIFETIME_MS, NOW)).toContain("Expired");
    expect(uploadNote(null, NOW)).toContain("Kept by the control node");
  });
});

describe("fileProblem", () => {
  it("refuses an empty file and, for scenes and trajectories, anything that is not JSON", () => {
    expect(fileProblem("  ", "scene")).toBe("The file is empty.");
    expect(fileProblem("{not json", "scene")).toBe("The file is not valid JSON.");
    expect(fileProblem("{\"a\": 1}", "trajectories")).toBeNull();
  });

  it("takes any text as a functional scenario", () => {
    expect(fileProblem("problem p { }", "functional_scenario")).toBeNull();
  });
});

describe("functional scenarios from the FECs an edge case generation found", () => {
  const fec = (overrides: Record<string, unknown> = {}) => pickableOfFec(classViewSchema.parse(sampleClass({ fec_id: "generated/00012", content_hash: "a".repeat(64), state: "complete", ...overrides })));
  const FEC = fec();

  it("names a scenario by the edge case generation that found its FEC, so two edge case generations' FECs stay apart", () => {
    const scenario = scenarioFromOutput("Two vessels", "x1", fec({ fec_id: "generated/0.1/00012" }), []);
    expect(scenario).toMatchObject({ name: "Two vessels FEC 12 of scope 1, replica 2", source: { fec_id: "generated/0.1/00012" } });
  });

  it("makes a scenario with the entry's name and its source", () => {
    const scenario = scenarioFromOutput("Two vessels", "x1", FEC, []);
    expect(scenario).toMatchObject({
      name: "Two vessels FEC 12",
      fileName: "FEC 12 of Two vessels",
      source: { campaign_id: "x1", entry: "Two vessels", fec_id: "generated/00012" },
      uploadedAt: null,
    });
    // The entry's FECs name a FEC's text by its hash alone; the control node fills in the size and the media type
    expect(scenario?.ref).toEqual({ sha256: "a".repeat(64), kind: "functional_scenario" });
    expect(scenario).not.toHaveProperty("quota");
    expect(scenario?.ref).not.toHaveProperty("pointer");
  });

  it("keeps the name free of slashes, within 200 characters and apart from the names there are", () => {
    expect(scenarioFromOutput("a/b", "x1", FEC, [])?.name).toBe("a_b FEC 12");
    expect(scenarioFromOutput("Two vessels", "x1", FEC, ["Two vessels FEC 12"])?.name).toBe("Two vessels FEC 12 2");
    const long = scenarioFromOutput("x".repeat(300), "x1", FEC, []);
    expect(long?.name.length).toBeLessThanOrEqual(200);
    expect(long?.name.endsWith(" FEC 12")).toBe(true);
  });

  it("takes only a functional scenario that exists", () => {
    expect(scenarioFromOutput("X", "x1", SCENE, [])).toBeNull();
    expect(scenarioFromOutput("X", "x1", { ...FEC, artifact: null }, [])).toBeNull();
    // A generated FEC is a functional scenario, never an item
    expect(itemFromOutput("X", "x1", "edge_case_generation", FEC, ["functional_scenario"], [])).toBeNull();
  });

  it("adds each FEC once: not again for the same entry and FEC, nor for the same content", () => {
    const first = scenariosFromOutputs([], "Two vessels", "x1", [FEC, FEC]);
    expect(first).toHaveLength(1);
    expect(sameScenario(first[0], "x1", FEC)).toBe(true);
    expect(scenariosFromOutputs(first, "Two vessels", "x1", [FEC])).toEqual([]);
    // The same text in another entry is the same functional scenario
    expect(scenariosFromOutputs(first, "Other", "x9", [FEC])).toEqual([]);
    const upload = scenarioFromUpload("mine.problem", artifactRefSchema.parse(sampleArtifactRef({ sha256: "c".repeat(64), kind: "functional_scenario" })), [], NOW);
    expect(scenariosFromOutputs([upload], "Two vessels", "x1", [FEC]).map((scenario) => scenario.name)).toEqual(["Two vessels FEC 12"]);
  });
});

describe("items from the outputs of an entry", () => {
  it("adds each usable output once and names them apart", () => {
    const made = itemsFromOutputs([], "Scenes", "c1", "scene_generation", [SCENE, SCENE, DROPPED], ["scene"]);
    expect(made.map((item) => item.name)).toEqual(["Scenes task 1"]);
    expect(itemsFromOutputs(made, "Scenes", "c1", "scene_generation", [SCENE], ["scene"])).toEqual([]);
  });
});

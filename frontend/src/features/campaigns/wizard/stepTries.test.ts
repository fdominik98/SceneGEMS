import { describe, expect, it } from "vitest";
import { plannedPerFec, plannedUnit, stepTasks } from "./stepTries";
import { emptyDraft, emptyRun, type WizardDraft } from "./wizardState";

function draftOf(change: (draft: WizardDraft) => void = () => undefined): WizardDraft {
  const draft = emptyDraft();
  draft.runs = [{ ...emptyRun("kinematic.replay"), id: "r1" }];
  change(draft);
  return draft;
}

/** Two replicas of scene generation, three of trajectory generation and two of two runs: 2, 6 and 24 tasks per FEC. */
function replicated(): WizardDraft {
  return draftOf((draft) => {
    draft.scenes.replicas = 2;
    draft.trajectories.replicas = 3;
    draft.execution.replicas = 2;
    draft.runs = [
      { ...emptyRun("kinematic.replay"), id: "r1" },
      { ...emptyRun("kinematic.usv_navigation"), id: "r2" },
    ];
  });
}

describe("stepTasks", () => {
  it("plans each step's tasks per FEC from the replicas of the steps before and its own, the simulation times the run configs", () => {
    expect(stepTasks(replicated()).map((row) => [row.step, row.replicas, row.perFec])).toEqual([
      ["scene_generation", 2, 2],
      ["trajectory_generation", 3, 6],
      ["simulation", 2, 24],
    ]);
  });

  it("starts from the first step the campaign runs, and counts the edge case generation's tasks in all", () => {
    const later = draftOf((draft) => {
      draft.steps = ["trajectory_generation", "simulation"];
      draft.scenes.replicas = 9;
      draft.trajectories.replicas = 3;
    });
    expect(stepTasks(later).map((row) => [row.step, row.perFec])).toEqual([
      ["trajectory_generation", 3],
      ["simulation", 3],
    ]);
    const edgeCaseCampaign = draftOf((draft) => {
      draft.steps = ["edge_case_generation", "scene_generation"];
      draft.edgeCaseGeneration.scopes = ["TS = 2", "TS = 3"];
      draft.edgeCaseGeneration.replicas = 3;
      draft.scenes.replicas = 4;
    });
    expect(stepTasks(edgeCaseCampaign).map((row) => [row.step, row.replicas, row.perFec, row.inAll])).toEqual([
      ["edge_case_generation", 3, null, 6],
      ["scene_generation", 4, 4, null],
    ]);
  });

  it("gives each step its tries and the time limits of its tasks, monitors and calibration", () => {
    const draft = replicated();
    draft.scenes.failureBudget = 0;
    draft.sceneMonitor = "post_hoc";
    draft.execution.timeoutS = null;
    draft.runs[1].repeats = 3;
    expect(stepTasks(draft).map((row) => [row.label, row.tries, row.timeouts])).toEqual([
      ["Scene generation", 1, ["60 s", "monitor 600 s"]],
      ["Trajectory generation", 3, ["1800 s"]],
      ["Simulation", 3, ["each stack's own default", "monitor 600 s", "calibration 600 s"]],
    ]);
  });

  it("takes the default while a box is empty", () => {
    const draft = draftOf((next) => void (next.scenes.replicas = null));
    expect(stepTasks(draft)[0]).toMatchObject({ replicas: 1, perFec: 1 });
  });
});

describe("plannedPerFec", () => {
  it("says the tasks of each FEC step by step, the repeats of a run not counted", () => {
    const draft = replicated();
    draft.runs[0].repeats = 5;
    expect(plannedPerFec(draft)).toBe("2 scene generation, 6 trajectory generation and 24 simulation tasks per FEC");
    expect(plannedPerFec(draftOf())).toBe("1 scene generation, 1 trajectory generation and 1 simulation tasks per FEC");
  });

  it("names what the tasks are planned for: a FEC, a generated FEC or an item", () => {
    expect(plannedUnit(draftOf())).toBe("FEC");
    const items = draftOf((draft) => void (draft.steps = ["simulation"]));
    expect([plannedUnit(items), plannedPerFec(items)]).toEqual(["item", "1 simulation task per item"]);
    const edgeCaseCampaign = draftOf((draft) => void (draft.steps = ["edge_case_generation", "scene_generation", "trajectory_generation"]));
    expect(plannedPerFec(edgeCaseCampaign)).toBe("1 scene generation and 1 trajectory generation tasks per generated FEC");
  });

  it("is null for an edge case generation alone", () => {
    expect(plannedPerFec(draftOf((draft) => void (draft.steps = ["edge_case_generation"])))).toBeNull();
  });
});

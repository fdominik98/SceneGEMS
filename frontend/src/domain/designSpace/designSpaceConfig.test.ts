import { describe, expect, it } from "vitest";
import { designSpaceSectionOf, explorationScopesOf } from "./designSpaceConfig";

describe("the config's design space exploration section", () => {
  it("reads the section with the fields it states, none without one", () => {
    expect(designSpaceSectionOf({ design_space_exploration: { specification: "class A.", scope: "A = 1", max_fecs: null, timeout_s: 60, quota: 2, failure_budget: "unlimited" } })).toEqual({
      specification: "class A.",
      scope: "A = 1",
      max_fecs: null,
      timeout_s: 60,
      quota: 2,
      failure_budget: "unlimited",
    });
    // A preset may leave the specification to the control node
    expect(designSpaceSectionOf({ design_space_exploration: { scope: "TS = 2" } })).toEqual({ specification: "", scope: "TS = 2" });
    expect(designSpaceSectionOf({ steps: ["scene_generation"] })).toBeNull();
  });

  it("reads the scopes and replicas of format 4, the first scope also as the one scope the workbench shows", () => {
    const section = designSpaceSectionOf({ design_space_exploration: { scopes: ["TS = 2", "TS = 3"], replicas: 3 } });
    expect(section).toEqual({ specification: "", scope: "TS = 2", scopes: ["TS = 2", "TS = 3"], replicas: 3 });
    expect(explorationScopesOf(section!)).toEqual(["TS = 2", "TS = 3"]);
    expect(explorationScopesOf(designSpaceSectionOf({ design_space_exploration: { scope: "TS = 4" } })!)).toEqual(["TS = 4"]);
    expect(explorationScopesOf(designSpaceSectionOf({ design_space_exploration: {} })!)).toEqual([]);
  });
});

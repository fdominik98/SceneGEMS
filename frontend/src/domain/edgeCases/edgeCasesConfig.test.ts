import { describe, expect, it } from "vitest";
import { edgeCasesSectionOf, edgeCaseScopesOf } from "./edgeCasesConfig";

describe("the config's edge case generation section", () => {
  it("reads the section with the fields it states, none without one", () => {
    expect(edgeCasesSectionOf({ edge_case_generation: { specification: "class A.", scope: "A = 1", max_fecs: null, timeout_s: 60, quota: 2, failure_budget: "unlimited" } })).toEqual({
      specification: "class A.",
      scope: "A = 1",
      max_fecs: null,
      timeout_s: 60,
      quota: 2,
      failure_budget: "unlimited",
    });
    // A preset may leave the specification to the control node
    expect(edgeCasesSectionOf({ edge_case_generation: { scope: "TS = 2" } })).toEqual({ specification: "", scope: "TS = 2" });
    expect(edgeCasesSectionOf({ steps: ["scene_generation"] })).toBeNull();
  });

  it("reads the scopes and replicas of format 4, the first scope also as the one scope the workbench shows", () => {
    const section = edgeCasesSectionOf({ edge_case_generation: { scopes: ["TS = 2", "TS = 3"], replicas: 3 } });
    expect(section).toEqual({ specification: "", scope: "TS = 2", scopes: ["TS = 2", "TS = 3"], replicas: 3 });
    expect(edgeCaseScopesOf(section!)).toEqual(["TS = 2", "TS = 3"]);
    expect(edgeCaseScopesOf(edgeCasesSectionOf({ edge_case_generation: { scope: "TS = 4" } })!)).toEqual(["TS = 4"]);
    expect(edgeCaseScopesOf(edgeCasesSectionOf({ edge_case_generation: {} })!)).toEqual([]);
  });
});

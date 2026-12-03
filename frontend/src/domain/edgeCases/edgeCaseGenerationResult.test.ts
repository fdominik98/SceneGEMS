import { describe, expect, it } from "vitest";
import { describeEdgeCaseGeneration, generatedFecId, generatedFecLabel, generatedFecParts, generatedFecsOfResult, isEdgeCaseGenerationFec, isGeneratedFec, parseEdgeCaseGenerationResult } from "./edgeCaseGenerationResult";

const RESULT = {
  stop_reason: "cap_reached",
  complete: false,
  models_found: 2,
  max_models: 2,
  random_seed: 7,
  elapsed_s: 4.2,
  message: null,
  fecs: [
    { index: 0, vessel_count: 2, obstacle_count: 0 },
    { index: 1, vessel_count: 3, obstacle_count: 1 },
  ],
  functional_scenarios: [{ sha256: "a".repeat(64), size_bytes: 10, kind: "functional_scenario", media_type: "text/plain; charset=utf-8", pointer: null }, null],
};

describe("the edge case generation's result", () => {
  it("names the classes of the edge case generation and of its models", () => {
    expect(generatedFecId("0.1", 3)).toBe("generated/0.1/00003");
    expect(isGeneratedFec("generated/0.1/00003")).toBe(true);
    expect(isGeneratedFec("generated/00003")).toBe(true);
    expect(isGeneratedFec("edge_case_generation")).toBe(false);
    expect(isEdgeCaseGenerationFec("edge_case_generation")).toBe(true);
  });

  it("reads the job's result, or nothing from another job", () => {
    expect(parseEdgeCaseGenerationResult(RESULT)?.models_found).toBe(2);
    expect(parseEdgeCaseGenerationResult({ scene: {} })).toBeNull();
    expect(parseEdgeCaseGenerationResult(null)).toBeNull();
  });

  it("reads a generated FEC's id as its number and the edge case generation that found it", () => {
    expect(generatedFecParts("generated/0.1/00012")).toEqual({ number: 12, edgeCaseGeneration: "scope 1, replica 2" });
    expect(generatedFecParts("generated/00012")).toEqual({ number: 12, edgeCaseGeneration: null });
    expect(generatedFecParts("edge_case_generation")).toBeNull();
    expect(generatedFecLabel("generated/10.0/00012")).toBe("FEC 12 of scope 11, replica 1");
    expect(generatedFecLabel("generated/00000")).toBe("FEC 0");
    expect(generatedFecLabel("2vessel/head_on")).toBe("2vessel/head_on");
  });

  it("lists the FECs a result names with their artifacts", () => {
    const fecs = generatedFecsOfResult(parseEdgeCaseGenerationResult(RESULT)!, "0.1");
    expect(fecs.map((fec) => [fec.fecId, fec.vesselCount, fec.obstacleCount, fec.artifact?.sha256 ?? null])).toEqual([
      ["generated/0.1/00000", 2, 0, "a".repeat(64)],
      ["generated/0.1/00001", 3, 1, null],
    ]);
  });

  it("says how many were found and what that means", () => {
    expect(describeEdgeCaseGeneration({ stop_reason: "exhausted", models_found: 5 })).toBe("5 FECs: all FECs within the scope.");
    expect(describeEdgeCaseGeneration({ stop_reason: "exhausted", models_found: 1 })).toBe("1 FEC: all FECs within the scope.");
    expect(describeEdgeCaseGeneration({ stop_reason: "unsatisfiable", models_found: 0 })).toBe("No FEC: the specification has no model within the scope.");
    expect(describeEdgeCaseGeneration({ stop_reason: "cap_reached", models_found: 100, max_models: 100 })).toBe("The first 100 FECs: the cap of 100 was reached, there may be more.");
    expect(describeEdgeCaseGeneration({ stop_reason: "timeout", models_found: 17 })).toBe("The first 17 FECs: the time limit ended the search, there may be more.");
    expect(describeEdgeCaseGeneration({ stop_reason: "timeout", models_found: 0 })).toBe("No FEC: the time limit ended the search before it found one.");
    expect(describeEdgeCaseGeneration({ stop_reason: "stopped", models_found: 3 })).toBe("The first 3 FECs: the search was stopped, there may be more.");
    expect(describeEdgeCaseGeneration({ stop_reason: "something_new", models_found: 2 })).toBe("2 FECs (the search ended: something_new).");
  });
});

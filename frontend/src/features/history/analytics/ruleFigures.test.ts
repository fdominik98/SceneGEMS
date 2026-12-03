import { describe, expect, it } from "vitest";
import type { RuleResult } from "./analyticsModel";
import { ruleFigures, shortRuleName } from "./ruleFigures";
import { byEncounter, byVessels, drawable, find, line, map, violin, ys } from "../../../test/fixtures/figures";

describe("the rules", () => {
  const result = (fecId: string, runIndex: number, failures: [string, number][]): RuleResult => ({ fecId, runIndex, judged: new Set(), failures: new Map(failures), failedCount: failures.length });
  const RULE_8 = "Rule 8(b): Course Change Persistence";
  const RULE_16 = "Rule 16: Early Action";
  const results = [result("a", 0, [[RULE_16, 40], [RULE_8, 10]]), result("b", 0, [[RULE_16, 60]]), result("a", 1, []), result("b", 1, [[RULE_16, 20]])];
  const input = { step: "simulation" as const, results, runNames: ["Gazebo", "Kinematic"], subject: "all" as const, grouping: byVessels };
  const figures = ruleFigures(input);

  it("shows in how many runs each rule failed, by run of the config", () => {
    const figure = find(figures, "rules_simulation_all_failure_rate");
    expect(line(figure).x).toMatchObject({ categories: ["8(b): Course Change Persistence", "16: Early Action"] });
    expect(ys(figure, 0)).toEqual([0.5, 1]);
    expect(ys(figure, 1)).toEqual([0, 0.5]);
    expect(line(figure).y.domain).toEqual([0, 1]);
  });

  it("shows when each rule first failed", () => {
    expect(violin(find(figures, "rules_simulation_all_failure_time")).groups.map((group) => group.values)).toEqual([[10], [], [40, 60], [20]]);
  });

  it("shows the failed rules of a run by group, and how the failures come over the scenario", () => {
    expect(violin(find(figures, "rules_simulation_all_failed_count")).groups.map((group) => group.values)).toEqual([[2], [0], [1], [1]]);
    const over = ys(find(figures, "rules_simulation_all_failures_over_time"), 0);
    expect(over[0]).toBe(0);
    expect(over.at(-1)).toBe(1);
  });

  it("shows each rule by group in a panel of its own", () => {
    const figure = find(figures, "rules_simulation_all_failure_rate_by_group");
    expect(figure.panels.map((panel) => panel.title)).toEqual(["8(b): Course Change Persistence", "16: Early Action"]);
    expect(ys(figure, 0, 0)).toEqual([1, 0]);
    expect(ys(figure, 1, 1)).toEqual([0, 1]);
  });

  it("does not tell runs apart in a step before the simulation", () => {
    const scenes = ruleFigures({ ...input, step: "scene_generation", subject: "own_ship" });
    const figure = find(scenes, "rules_scene_generation_own_ship_failure_rate");
    expect(figure.series).toEqual([{ name: "Scene generation", slot: 0 }]);
    expect(ys(figure, 0)).toEqual([0.25, 0.75]);
    expect(figure.note).toContain("of the own ship");
  });

  it("names a rule by its number and title", () => {
    expect(shortRuleName(RULE_16)).toBe("16: Early Action");
    expect(shortRuleName("Suggestion: Pass Around")).toBe("Suggestion: Pass Around");
  });

  it("maps in how many runs of each group each rule failed, a panel for each run of the config", () => {
    const figure = find(figures, "rules_simulation_all_failure_map");
    expect(figure.panels.map((panel) => panel.title)).toEqual(["Gazebo", "Kinematic"]);
    expect(map(figure)).toMatchObject({ rows: { categories: ["8(b): Course Change Persistence", "16: Early Action"] }, columns: { categories: ["2", "3"] } });
    expect(map(figure).cells.map((cell) => [cell.row, cell.column, cell.value, cell.detail])).toEqual([
      [0, 0, 1, "1 of 1"],
      [0, 1, 0, "0 of 1"],
      [1, 0, 1, "1 of 1"],
      [1, 1, 1, "1 of 1"],
    ]);
  });

  it("maps which rules fail together", () => {
    const figure = find(figures, "rules_simulation_all_failed_together");
    expect(map(figure).rows.categories).toEqual(["1. 8(b): Course Change Persistence", "2. 16: Early Action"]);
    expect(map(figure).columns).toMatchObject({ categories: ["1", "2"] });
    expect(map(figure, 0).cells).toEqual([
      { row: 0, column: 1, value: 1, name: "16: Early Action", detail: "1 of 1" },
      { row: 1, column: 0, value: 0.5, name: "8(b): Course Change Persistence", detail: "1 of 2" },
    ]);
    // Rule 8 never failed in the second run
    expect(map(figure, 1).cells.map((cell) => cell.value)).toEqual([null, 0]);
    const one = ruleFigures({ ...input, results: [result("b", 0, [[RULE_16, 60]])] });
    expect(one.map((entry) => entry.id)).not.toContain("rules_simulation_all_failed_together");
  });

  it("can be drawn", () => {
    expect(drawable(figures)).toBe(true);
    expect(drawable(ruleFigures({ ...input, step: "scene_generation", grouping: byEncounter }))).toBe(true);
  });
});

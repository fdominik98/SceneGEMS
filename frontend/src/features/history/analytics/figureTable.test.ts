import { describe, expect, it } from "vitest";
import { figureTable } from "./figureTable";
import type { Figure } from "./figureTypes";

const base = { id: "f", title: "A figure", note: "" };

describe("the numbers of a figure", () => {
  it("are a row per place and a column per series for lines", () => {
    const figure: Figure = {
      ...base,
      series: [
        { name: "Gazebo", slot: 0 },
        { name: "Kinematic", slot: 1 },
      ],
      panels: [
        {
          kind: "line",
          x: { kind: "category", label: "Vessels", categories: ["2", "3"] },
          y: { label: "Share", format: "percent" },
          lines: [
            { series: 0, points: [{ x: 0, y: 0.5, detail: "1 of 2" }, { x: 1, y: null }] },
            { series: 1, points: [{ x: 0, y: 0.25 }, { x: 1, y: 1 }] },
          ],
        },
      ],
    };
    expect(figureTable(figure)).toEqual({
      columns: ["Vessels", "Gazebo", "Kinematic"],
      rows: [
        ["2", "50% (1 of 2)", "25%"],
        ["3", "", "100%"],
      ],
    });
  });

  it("are a row per violin with its quartiles, and nothing for an empty one", () => {
    const figure: Figure = {
      ...base,
      series: [{ name: "Tasks", slot: 0 }],
      panels: [{ kind: "violin", x: { label: "Step", categories: ["Scenes", "Trajectories"] }, y: { label: "Time (s)", format: "seconds" }, groups: [{ category: 0, series: 0, values: [4, 1, 3, 2] }, { category: 1, series: 0, values: [] }] }],
    };
    expect(figureTable(figure)).toEqual({
      columns: ["Step", "Values", "Lowest", "First quartile", "Median", "Third quartile", "Highest", "Mean"],
      rows: [["Scenes", "4", "1 s", "1.75 s", "2.5 s", "3.25 s", "4 s", "2.5 s"]],
    });
  });

  it("name the panel and the series where there is more than one", () => {
    const figure: Figure = {
      ...base,
      series: [
        { name: "Own ship", slot: 0 },
        { name: "Target ships", slot: 1 },
      ],
      panels: ["First", "Second"].map((title) => ({ kind: "violin" as const, title, x: { categories: ["a"] }, y: { label: "n", format: "number" as const }, groups: [{ category: 0, series: 1, values: [7] }] })),
    };
    const table = figureTable(figure);
    expect(table.columns.slice(0, 3)).toEqual(["", "Group", "Series"]);
    expect(table.rows.map((row) => row.slice(0, 4))).toEqual([
      ["First", "a", "Target ships", "1"],
      ["Second", "a", "Target ships", "1"],
    ]);
  });

  it("write a place on a value axis with its unit", () => {
    const figure: Figure = {
      ...base,
      series: [{ name: "Tasks", slot: 0 }],
      panels: [{ kind: "line", x: { kind: "value", label: "Time", format: "hours" }, y: { label: "n", format: "number" }, lines: [{ series: 0, points: [{ x: 0.5, y: 3 }] }] }],
    };
    expect(figureTable(figure).rows).toEqual([["0.5 h", "3"]]);
  });
});

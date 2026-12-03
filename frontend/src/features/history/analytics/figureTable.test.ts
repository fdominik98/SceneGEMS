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

  it("are a row per bar with a column per series, the intervals of an axis by their start", () => {
    const bars = [{ series: 0, points: [{ x: 0, y: 2, label: "2" }, { x: 1, y: 0.5, detail: "half" }] }];
    const series = [{ name: "Tasks", slot: 0 }];
    const lying: Figure = { ...base, series, panels: [{ kind: "bar", x: { kind: "category", label: "Step", categories: ["Scenes", "Runs"] }, y: { label: "n", format: "number" }, bars }] };
    expect(figureTable(lying)).toEqual({ columns: ["Step", "Tasks"], rows: [["Scenes", "2"], ["Runs", "0.5 (half)"]] });
    const standing: Figure = { ...base, series, panels: [{ kind: "bar", x: { kind: "value", label: "Time", format: "hours", interval: 1 }, y: { label: "n", format: "number" }, bars }] };
    expect(figureTable(standing).rows.map((row) => row[0])).toEqual(["0 h", "1 h"]);
  });

  it("are a row per dot", () => {
    const figure: Figure = {
      ...base,
      series: [{ name: "Gazebo", slot: 0 }, { name: "Kinematic", slot: 1 }],
      panels: [{ kind: "scatter", x: { label: "Simulated time", format: "seconds" }, y: { label: "Wall time", format: "seconds" }, points: [{ series: 1, x: 10, y: 2, name: "FEC 1" }] }],
    };
    expect(figureTable(figure)).toEqual({ columns: ["Name", "Series", "Simulated time", "Wall time"], rows: [["FEC 1", "Kinematic", "10 s", "2 s"]] });
  });

  it("are the cells of a map by row and column, or a row per cell when its columns have no names", () => {
    const cells = [
      { row: 0, column: 0, value: 0.5, detail: "1 of 2", name: "FEC 1" },
      { row: 0, column: 1, value: null, name: "FEC 2" },
    ];
    const map = { kind: "map" as const, rows: { label: "Rule", categories: ["8", "16"] }, value: { label: "Share", format: "percent" as const }, cells };
    const figure = (columns: { categories: string[] } | { bands: { label: string; columns: number }[] }, title?: string): Figure => ({ ...base, series: [{ name: "Share", slot: 0 }], panels: [{ ...map, columns, title }] });
    expect(figureTable(figure({ categories: ["2", "3"] }))).toEqual({
      columns: ["Rule", "2", "3"],
      rows: [
        ["8", "50% (1 of 2)", ""],
        ["16", "", ""],
      ],
    });
    expect(figureTable(figure({ bands: [{ label: "2 vessels", columns: 2 }] }, "Run"))).toEqual({ columns: ["", "Rule", "Column", "Share"], rows: [["Run", "8", "FEC 1", "50% (1 of 2)"]] });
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

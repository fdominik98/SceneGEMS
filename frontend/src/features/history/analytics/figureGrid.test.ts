import { describe, expect, it } from "vitest";
import { figureOf } from "../../../test/fixtures/figures";
import { fillsPage, gridChoices, gridKey, MAX_GRID_COLUMNS, pageWidth, withGrid } from "./figureGrid";
import type { LinePanel, MapPanel } from "./figureTypes";

const panel: LinePanel = {
  kind: "line",
  x: { kind: "category", label: "Vessels of the FEC", categories: ["2", "3"] },
  y: { label: "Failed runs", format: "number" },
  lines: [{ series: 0, points: [{ x: 0, y: 1 }, { x: 1, y: 0 }] }],
};
const map: MapPanel = { kind: "map", rows: { categories: ["8(b)"] }, columns: { categories: ["2"] }, value: { label: "Share", format: "percent" }, cells: [{ row: 0, column: 0, value: 0.5 }] };
const several = (count: number) => figureOf(Array.from({ length: count }, () => panel), ["Runs"], { wide: true, columns: 4 });

describe("the grids a figure is offered in", () => {
  it("are one per number of columns, with the rows that makes", () => {
    expect(gridChoices(several(3))).toEqual([
      { columns: 1, label: "1 column, 3 rows" },
      { columns: 2, label: "2 columns, 2 rows" },
      { columns: 3, label: "3 columns, 1 row" },
    ]);
  });

  it("have a limit to their columns, and are none for one panel", () => {
    expect(gridChoices(several(20)).map(({ columns }) => columns).at(-1)).toBe(MAX_GRID_COLUMNS);
    expect(gridChoices(several(1))).toEqual([]);
  });
});

describe("the grid of a figure", () => {
  it("is remembered by what the figure says, else by its id", () => {
    expect(gridKey(several(2))).toBe("f");
    expect(gridKey({ ...several(2), gridKey: "machine_use" })).toBe("machine_use");
  });

  it("is the chosen one, of no more columns than there are panels", () => {
    expect(withGrid(several(4), 2).grid).toBe(2);
    expect(withGrid(several(3), 8).grid).toBe(3);
    const chosen = several(3);
    expect(withGrid(chosen, undefined)).toBe(chosen);
    const alone = several(1);
    expect(withGrid(alone, 4)).toBe(alone);
  });

  it("makes the files as wide as a page, or a column when the panels are one under the other without names beside them", () => {
    expect(fillsPage(several(3))).toBe(true);
    expect(fillsPage(withGrid(several(3), 2))).toBe(true);
    expect(fillsPage(withGrid(several(3), 1))).toBe(false);
    expect(fillsPage(withGrid(figureOf([map, map], ["Share"], { wide: true }), 1))).toBe(true);
    expect(fillsPage(withGrid(figureOf([panel, panel]), 2))).toBe(false);
  });

  it("limits the width of its panels on the page, unless names are beside them", () => {
    expect(pageWidth(several(3))).toBeUndefined();
    expect(pageWidth(withGrid(several(3), 3))).toBe(3 * pageWidth(withGrid(several(3), 1))!);
    expect(pageWidth(withGrid(figureOf([map, map], ["Share"], { wide: true }), 2))).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { extentOf, figureOf, pathsOf, textAt, textsOutside, words } from "../../../test/fixtures/figures";
import { cellOpacity, cellText } from "./drawMap";
import { layoutFigure } from "./figureLayout";
import { valueScale } from "./figureScale";
import type { MapPanel } from "./figureTypes";

const SHARE = { label: "Share of the runs", format: "percent" as const, domain: [0, 1] as [number, number] };

const named: MapPanel = {
  kind: "map",
  rows: { categories: ["8(b): Course Held", "16: Early Action"] },
  columns: { label: "Vessels of the FEC", categories: ["2", "3"] },
  value: SHARE,
  cells: [
    { row: 0, column: 0, value: 1, detail: "4 of 4" },
    { row: 0, column: 1, value: 0.25, detail: "1 of 4" },
    { row: 1, column: 0, value: null },
    { row: 1, column: 1, value: 0 },
  ],
};

const bands = (columns: number[], values: (number | null)[]): MapPanel => ({
  kind: "map",
  rows: { categories: ["Simulation"] },
  columns: { label: "FECs", bands: columns.map((count, index) => ({ label: `${index + 2} vessels`, columns: count })) },
  value: SHARE,
  cells: values.map((value, column) => ({ row: 0, column, value, name: `FEC ${column + 1}` })),
});

/** The cells, after the six swatches of the key. */
const cells = (scene: ReturnType<typeof layoutFigure>) => pathsOf(scene, "series-0").slice(6);

describe("a map", () => {
  const scene = layoutFigure(figureOf([named]), 520);

  it("has the value of a cell as the strength of one color, and nothing where none is known", () => {
    expect(cells(scene).map((shape) => shape.fillOpacity)).toEqual([1, expect.closeTo(0.32, 1), 0.08]);
    expect(words(scene)).toEqual(expect.arrayContaining(["100%", "25%", "0%", "8(b): Course Held", "2", "3", "Vessels of the FEC"]));
    expect(textsOutside(scene)).toEqual([]);
  });

  it("is read in near black on a strong color alone", () => {
    expect(textAt(scene, "25%").color).toBe("text");
    const last = scene.shapes.filter((shape) => shape.kind === "text" && shape.text === "100%").at(-1);
    expect(last).toMatchObject({ color: "ink" });
  });

  it("tells the value of every cell", () => {
    expect(scene.hits.map((hit) => [hit.title, hit.rows[0]!.label, hit.rows[0]!.value])).toEqual([
      ["8(b): Course Held", "2", "100% (4 of 4)"],
      ["8(b): Course Held", "3", "25% (1 of 4)"],
      ["16: Early Action", "3", "0%"],
    ]);
  });

  it("writes the values into its cells only where they all fit", () => {
    const many = { ...named, columns: { categories: Array.from({ length: 40 }, (_, index) => String(index)) } };
    expect(words(layoutFigure(figureOf([many]), 520))).not.toContain("25%");
  });

  it("draws narrow neighbors of one value as one, and names the bands that have room", () => {
    const values = [...Array.from({ length: 150 }, () => 1), ...Array.from({ length: 50 }, () => 0.5)];
    const wide = layoutFigure(figureOf([bands([199, 1], values)]), 520);
    expect(cells(wide)).toHaveLength(2);
    const [full, half] = cells(wide).map(extentOf);
    expect(half!.left).toBeCloseTo(full!.right);
    expect(wide.hits).toHaveLength(200);
    expect(wide.hits[0]!.rows[0]).toMatchObject({ label: "FEC 1", value: "100%" });
    expect(words(wide)).toContain("2 vessels");
    expect(textsOutside(wide)).toEqual([]);
    expect(words(layoutFigure(figureOf([bands([199, 1], values)]), 260))).toContain("2 vessels");
  });

  it("parts a cell without a value from its neighbors", () => {
    expect(cells(layoutFigure(figureOf([bands([200], [...Array.from({ length: 100 }, () => 1), null, ...Array.from({ length: 99 }, () => 1)])]), 520))).toHaveLength(2);
  });
});

describe("the color of a cell", () => {
  const scale = valueScale([0, 1], SHARE, 5);

  it("is never nothing, and full at the highest value", () => {
    expect([0, 1, 2].map((value) => cellOpacity(value, scale))).toEqual([0.08, 1, 1]);
    expect(cellOpacity(0.5, scale)).toBeGreaterThan(cellOpacity(0.4, scale));
  });
});

describe("the text of a cell", () => {
  it("is short, but tells little from nothing", () => {
    expect([0, 0.004, 0.126, 1].map((value) => cellText(value, "percent"))).toEqual(["0%", "<1%", "13%", "100%"]);
    expect(cellText(1234, "number")).toBe("1,234");
  });
});

import { describe, expect, it } from "vitest";
import { extentOf, figureOf, pathsOf, textAt, textsOutside, words } from "../../../test/fixtures/figures";
import { layoutFigure } from "./figureLayout";
import type { BarPanel } from "./figureTypes";

const lying: BarPanel = {
  kind: "bar",
  x: { kind: "category", label: "Step", categories: ["Scene generation", "Simulation"], notes: ["n = 4", "n = 8"] },
  y: { label: "Share of the planned tasks", format: "percent" },
  bars: [
    { series: 0, points: [{ x: 0, y: 0.75, detail: "3 of 4", label: "3" }, { x: 1, y: 0.005, detail: "0 of 8", label: "999" }] },
    { series: 1, points: [{ x: 0, y: 0.25, detail: "1 of 4", label: "1" }, { x: 1, y: 0, label: "0" }] },
  ],
};

const standing: BarPanel = {
  kind: "bar",
  x: { kind: "value", label: "Time (h)", format: "hours", interval: 0.5, domain: [0, 1.5] },
  y: { label: "Tasks", format: "number" },
  bars: [
    { series: 0, points: [{ x: 0, y: 2 }, { x: 0.5, y: 0 }, { x: 1, y: 4 }] },
    { series: 1, points: [{ x: 0, y: 2 }, { x: 0.5, y: 0 }, { x: 1, y: 0 }] },
  ],
};

const NAMES = ["Complete", "Waiting"];
/** The shapes of a series but its mark in the legend. */
const marks = (scene: ReturnType<typeof layoutFigure>, slot: number) => pathsOf(scene, `series-${slot}`).slice(1).map(extentOf);

describe("lying bars", () => {
  const scene = layoutFigure(figureOf([lying], NAMES), 520);

  it("stand on each other from the axis on, with a gap between them", () => {
    const [first, small] = marks(scene, 0);
    const [second, ...none] = marks(scene, 1);
    expect(none).toEqual([]);
    expect(second!.left - first!.right).toBeCloseTo(1.5);
    expect(second!.top).toBeCloseTo(first!.top);
    expect((second!.right - first!.left) / (first!.right - first!.left)).toBeCloseTo(4 / 3);
    // What is next to nothing is still seen
    expect(small!.left).toBeCloseTo(first!.left);
    expect(small!.right - small!.left).toBeGreaterThanOrEqual(0.75);
    expect(small!.top).toBeGreaterThan(first!.bottom);
  });

  it("have their labels where there is room, and the names and counts down the left", () => {
    expect(words(scene)).toEqual(expect.arrayContaining(["3", "1", "Scene generation", "n = 4", "Share of the planned tasks", "100%"]));
    expect(words(scene)).not.toContain("999");
    expect(words(scene)).not.toContain("0");
    expect(textsOutside(scene)).toEqual([]);
    expect(textsOutside(layoutFigure(figureOf([lying], NAMES), 260))).toEqual([]);
  });

  it("have labels that are read on a color and on a gray in both modes", () => {
    expect(textAt(scene, "3").color).toBe("ink");
    const gray = layoutFigure(figureOf([lying], [], { series: [{ name: "Complete", slot: 0 }, { name: "Waiting", slot: 1, neutral: 1 }] }), 520);
    expect(textAt(gray, "1").color).toBe("text");
    expect(pathsOf(gray, "neutral-1")).toHaveLength(2);
  });

  it("tell their values, without what they have none of", () => {
    expect(scene.hits.map((hit) => [hit.title, hit.rows.map((row) => `${row.label} ${row.value}`)])).toEqual([
      ["Scene generation", ["Complete 75% (3 of 4)", "Waiting 25% (1 of 4)"]],
      ["Simulation", ["Complete 0.5% (0 of 8)"]],
    ]);
  });

  it("have what is written at their ends inside the figure", () => {
    const ends = layoutFigure(figureOf([{ ...lying, y: { label: "Tasks", format: "number" }, bars: [{ series: 0, points: [{ x: 0, y: 1000 }, { x: 1, y: 10 }] }], ends: ["1,000 of them", null] }]), 320);
    expect(textAt(ends, "1,000 of them").x).toBeGreaterThan(extentOf(pathsOf(ends, "series-0")[0]!).right);
    expect(textsOutside(ends)).toEqual([]);
  });
});

describe("standing bars", () => {
  const scene = layoutFigure(figureOf([standing], NAMES), 520);

  it("stand on their interval of the axis", () => {
    const [first, last] = marks(scene, 0);
    const [above] = marks(scene, 1);
    expect(above!.bottom).toBeCloseTo(first!.top - 1.5);
    expect(above!.left).toBeCloseTo(first!.left);
    expect(last!.top).toBeCloseTo(above!.top);
    expect(last!.left - first!.left).toBeCloseTo(2 * (scene.hits[0]!.width), 0);
    expect(words(scene)).toEqual(expect.arrayContaining(["Time (h)", "Tasks"]));
    expect(textsOutside(scene)).toEqual([]);
  });

  it("tell their interval, and the series as they are above each other", () => {
    expect(scene.hits.map((hit) => [hit.title, hit.rows.map((row) => row.label)])).toEqual([
      ["0 h to 0.5 h", ["Waiting", "Complete"]],
      ["1 h to 1.5 h", ["Complete"]],
    ]);
  });
});

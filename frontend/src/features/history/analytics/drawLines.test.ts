import { describe, expect, it } from "vitest";
import { extentOf, figureOf, pathsOf, textsOutside } from "../../../test/fixtures/figures";
import { layoutFigure } from "./figureLayout";
import type { LinePanel } from "./figureTypes";

const stacked: LinePanel = {
  kind: "line",
  stacked: true,
  x: { kind: "value", label: "Time (h)", format: "hours", domain: [0, 2] },
  y: { label: "Tasks", format: "number" },
  lines: [
    { series: 0, points: [{ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 2, y: 6 }] },
    { series: 1, points: [{ x: 0, y: 4 }, { x: 1, y: 4 }, { x: 2, y: 2 }] },
  ],
};

describe("lines that stand on each other", () => {
  const scene = layoutFigure(figureOf([stacked], ["Complete", "Running"]), 480);
  /** The area and the edge of a series, after its mark in the legend. */
  const shapes = (slot: number) => pathsOf(scene, `series-${slot}`).slice(1);

  it("are areas with the line of their upper edge, the value axis up to their sum", () => {
    const [first, edge] = shapes(0);
    const [second] = shapes(1);
    expect([shapes(0).length, shapes(1).length]).toEqual([2, 2]);
    expect(edge!.fill).toBeUndefined();
    expect(edge!.commands.map(([command]) => command)).toEqual(["M", "L", "L"]);
    // 6 of 8 for the lower one, then up to the sum
    const [lower, upper] = [first!, second!].map(extentOf);
    expect((lower!.bottom - lower!.top) / (upper!.bottom - upper!.top)).toBeCloseTo(6 / 8);
    expect(upper!.bottom).toBeCloseTo(lower!.bottom);
    expect(textsOutside(scene)).toEqual([]);
  });

  it("have steps when a value holds until the next one", () => {
    const steps = layoutFigure(figureOf([{ ...stacked, stepped: true }], ["Complete", "Running"]), 480);
    expect(pathsOf(steps, "series-0").at(-1)!.commands).toHaveLength(5);
  });

  it("are told from the top down", () => {
    expect(scene.hits[1]).toMatchObject({ title: "1 h", rows: [{ label: "Running", value: "4" }, { label: "Complete", value: "2" }] });
  });

  it("need two places to be drawn", () => {
    const one = layoutFigure(figureOf([{ ...stacked, lines: [{ series: 0, points: [{ x: 1, y: 2 }] }] }]), 480);
    expect(pathsOf(one, "series-0")).toHaveLength(0);
  });
});

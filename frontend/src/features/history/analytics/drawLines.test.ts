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

const banded: LinePanel = {
  kind: "line",
  x: { kind: "value", label: "Time (s)", format: "seconds", domain: [0, 30] },
  y: { label: "Speed change (m/s)", format: "number" },
  lines: [{ series: 0, points: [{ x: 0, y: 0 }, { x: 10, y: 1 }, { x: 20, y: null }, { x: 30, y: 2 }] }],
  bands: [
    {
      series: 0,
      points: [
        { x: 0, low: -1, high: 1 },
        { x: 10, low: 0, high: 8 },
        { x: 30, low: 1, high: 3 },
      ],
    },
  ],
};

describe("a line with a band", () => {
  const scene = layoutFigure(figureOf([banded], ["Own ship", "Target ships"]), 480);
  const filled = (slot: number) => pathsOf(scene, `series-${slot}`).filter((shape) => shape.fillOpacity !== undefined && shape.stroke === undefined);

  it("has the band under the line, paler, its value axis up to the band", () => {
    const shapes = pathsOf(scene, "series-0");
    const band = filled(0).at(-1)!;
    const line = shapes.find((shape) => shape.stroke === "series-0" && shape.fill === undefined && shape.commands.length > 2)!;
    expect(band.fillOpacity).toBeLessThan(0.5);
    expect(shapes.indexOf(band)).toBeLessThan(shapes.indexOf(line));
    // The highest tick covers the band's 8, above the line's 2
    expect(scene.shapes.some((shape) => shape.kind === "text" && shape.text === "8")).toBe(true);
  });

  it("is broken where a value is not a number, and drawn only of two places or more", () => {
    // The legend's mark has a band too, and the plot one from 0 to 30 s
    expect(filled(0)).toHaveLength(2);
    const withGap = layoutFigure(figureOf([{ ...banded, bands: [{ series: 0, points: [...banded.bands![0]!.points.slice(0, 2), { x: 20, low: Number.NaN, high: 1 }, { x: 25, low: 1, high: 2 }, { x: 30, low: 1, high: 3 }] }] }], ["Own ship", "Target ships"]), 480);
    expect(pathsOf(withGap, "series-0").filter((shape) => shape.fillOpacity !== undefined && shape.stroke === undefined)).toHaveLength(3);
    const alone = layoutFigure(figureOf([{ ...banded, bands: [{ series: 0, points: [{ x: 0, low: 1, high: 2 }, { x: 10, low: Number.NaN, high: Number.NaN }, { x: 20, low: 1, high: 2 }] }] }], ["Own ship", "Target ships"]), 480);
    expect(pathsOf(alone, "series-0").filter((shape) => shape.fillOpacity !== undefined && shape.stroke === undefined)).toHaveLength(1);
  });

  it("has a band behind the line of its legend", () => {
    const plain = layoutFigure(figureOf([{ ...banded, bands: undefined }], ["Own ship", "Target ships"]), 480);
    expect(pathsOf(plain, "series-0").filter((shape) => shape.fillOpacity !== undefined && shape.stroke === undefined)).toHaveLength(0);
  });
});

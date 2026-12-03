import { describe, expect, it } from "vitest";
import { extentOf, figureOf, pathsOf, textsOutside, words } from "../../../test/fixtures/figures";
import { layoutFigure } from "./figureLayout";
import type { ScatterPanel } from "./figureTypes";

const panel: ScatterPanel = {
  kind: "scatter",
  x: { label: "Simulated time (s)", format: "seconds", log: true },
  y: { label: "Wall time (s)", format: "seconds", log: true },
  points: [
    { series: 0, x: 10, y: 10, name: "FEC 1" },
    { series: 0, x: 1000, y: 100, name: "FEC 2" },
    { series: 0, x: 1000, y: 0, name: "FEC 3" },
    { series: 0, x: 0, y: 10, name: "FEC 4" },
  ],
};

describe("a scatter figure", () => {
  const scene = layoutFigure(figureOf([panel]), 480);

  it("has a dot per point, those without a place on a log axis left out", () => {
    const dots = pathsOf(scene, "series-0").map(extentOf);
    expect(dots).toHaveLength(2);
    expect(dots[1]!.left).toBeGreaterThan(dots[0]!.right);
    expect(dots[1]!.bottom).toBeLessThan(dots[0]!.top);
    expect(words(scene)).toEqual(expect.arrayContaining(["Simulated time (s)", "Wall time (s)"]));
    expect(textsOutside(scene)).toEqual([]);
  });

  it("tells both values of a point, and its series when there are more", () => {
    expect(scene.hits[1]).toMatchObject({ title: "FEC 2", rows: [{ label: "Simulated time (s)", value: "1,000 s" }, { label: "Wall time (s)", value: "100 s" }] });
    const two = layoutFigure(figureOf([panel], ["Gazebo", "Kinematic"]), 480);
    expect(two.hits[1]!.rows[0]).toEqual({ series: 0, label: "Gazebo", value: "" });
  });
});

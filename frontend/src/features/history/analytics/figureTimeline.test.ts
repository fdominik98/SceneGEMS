import { describe, expect, it } from "vitest";
import { figureOf } from "../../../test/fixtures/figures";
import { layoutFigure } from "./figureLayout";
import { playHeadAt, plotAt, timeAt, timeSpan } from "./figureTimeline";
import type { LinePanel } from "./figureTypes";

const panel = (title: string): LinePanel => ({
  kind: "line",
  title,
  x: { kind: "value", label: "Time (h)", format: "hours", domain: [1, 3], exact: true },
  y: { label: "CPU in use", format: "percent" },
  lines: [{ series: 0, points: [{ x: 1, y: 0 }, { x: 3, y: 1 }] }],
});
const named: LinePanel = { ...panel("Named"), x: { kind: "category", categories: ["2", "3"] }, lines: [{ series: 0, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }] };

const scene = layoutFigure(figureOf([panel("a"), panel("b")], ["CPU"], { columns: 2 }), 720);
const [first, second] = scene.plots;
const middle = ({ box }: typeof first) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

describe("the time axis of a plot", () => {
  it("tells the time of a place, and the ends of the axis for a place beside it", () => {
    expect(timeAt(first!, first!.box.x)).toBeCloseTo(1);
    expect(timeAt(first!, middle(first!).x)).toBeCloseTo(2);
    expect(timeAt(first!, first!.box.x - 50)).toBe(1);
    expect(timeAt(first!, first!.box.x + first!.box.width + 50)).toBe(3);
  });

  it("tells how much time a way through the plot is", () => {
    expect(timeSpan(first!, first!.box.width / 4)).toBeCloseTo(0.5);
    expect(timeSpan(first!, -first!.box.width)).toBeCloseTo(-2);
  });

  it("is found under a point of the drawing, in the plot it is in", () => {
    expect(plotAt(scene, middle(first!).x, middle(first!).y)).toBe(first);
    expect(plotAt(scene, middle(second!).x, middle(second!).y)).toBe(second);
    expect(plotAt(scene, first!.box.x - 5, middle(first!).y)).toBeNull();
    expect(plotAt(scene, middle(first!).x, first!.box.y - 5)).toBeNull();
  });

  it("is missing where the places are names", () => {
    const [plot] = layoutFigure(figureOf([named]), 480).plots;
    expect(plot!.x).toBeNull();
    expect(timeAt(plot!, middle(plot!).x)).toBeNull();
    expect(timeSpan(plot!, 100)).toBe(0);
    expect(playHeadAt(plot!, 1)).toBeNull();
    expect(plotAt(layoutFigure(figureOf([named]), 480), middle(plot!).x, middle(plot!).y)).toBeNull();
  });
});

describe("the play head in a plot", () => {
  it("is where its time is, with the rest ahead of it", () => {
    expect(playHeadAt(first!, 2)).toEqual({ from: expect.closeTo(middle(first!).x), inside: true });
  });

  it("is not in a plot that shows another time, which is all ahead or all played", () => {
    expect(playHeadAt(first!, 0.5)).toEqual({ from: first!.box.x, inside: false });
    expect(playHeadAt(first!, 3.5)).toEqual({ from: first!.box.x + first!.box.width, inside: false });
  });
});

import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { figureOf } from "../../../test/fixtures/figures";
import { FigureDrawing } from "./FigureDrawing";
import { withGrid } from "./figureGrid";
import { layoutFigure } from "./figureLayout";
import type { FigureTimeline } from "./figureTimeline";
import type { LinePanel } from "./figureTypes";

const panel = (title: string): LinePanel => ({
  kind: "line",
  title,
  x: { kind: "value", label: "Time (h)", format: "hours", domain: [0, 2], exact: true },
  y: { label: "CPU in use", format: "percent" },
  lines: [{ series: 0, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0.5 }] }],
});
const FIGURE = figureOf([panel("worker-a"), panel("worker-b")], ["CPU"], { columns: 2 });

/** jsdom measures nothing, so a drawing is laid out at this width. */
const WIDTH = 480;
const { plots } = layoutFigure(FIGURE, WIDTH);
/** A point of a plot, by its share of the width and height. */
const at = (index: number, x: number, y = 0.5) => ({ clientX: plots[index]!.box.x + x * plots[index]!.box.width, clientY: plots[index]!.box.y + y * plots[index]!.box.height });

let timeline: FigureTimeline;
const setPointerCapture = vi.fn();

beforeEach(() => {
  timeline = { cursor: 1, onSeek: vi.fn(), onZoom: vi.fn(), onPan: vi.fn(), onReset: vi.fn() };
  setPointerCapture.mockReset();
  Object.defineProperty(SVGElement.prototype, "setPointerCapture", { configurable: true, value: setPointerCapture });
});
afterEach(() => Reflect.deleteProperty(SVGElement.prototype, "setPointerCapture"));

const draw = () => {
  render(<FigureDrawing figure={FIGURE} timeline={timeline} />);
  return screen.getByRole("img");
};

describe("the drawing of a figure without a timeline", () => {
  it("has no play head, and a press does nothing", () => {
    render(<FigureDrawing figure={FIGURE} />);
    const drawing = screen.getByRole("img");
    expect(drawing.querySelector(".figure-play-head")).toBeNull();
    fireEvent.pointerDown(drawing, { button: 0, pointerId: 1, ...at(0, 0.5) });
    fireEvent.pointerMove(drawing, { pointerId: 1, ...at(0, 0.9) });
    fireEvent.pointerUp(drawing, { pointerId: 1, ...at(0, 0.9) });
    expect(setPointerCapture).not.toHaveBeenCalled();
    expect(fireEvent.wheel(drawing, { ctrlKey: true, deltaY: -100, ...at(0, 0.5) })).toBe(true);
  });

  it("is no wider on the page than the grid that was chosen for it needs", () => {
    const { container, rerender } = render(<FigureDrawing figure={FIGURE} />);
    const place = () => (container.firstElementChild as HTMLElement).style.maxWidth;
    expect(place()).toBe("");
    rerender(<FigureDrawing figure={withGrid(FIGURE, 1)} />);
    expect(place()).toMatch(/^\d+px$/);
  });
});

describe("the drawing of a figure with a timeline", () => {
  it("has a play head in every plot, with what is ahead of it drawn faintly", () => {
    const heads = [...draw().querySelectorAll(".figure-play-head")].map((head) => Number(head.getAttribute("x1")));
    expect(heads).toEqual(plots.map(({ box }) => expect.closeTo(box.x + box.width / 2)));
    expect(document.querySelectorAll(".figure-ahead")).toHaveLength(2);
  });

  it("has none in a plot of another time", () => {
    timeline = { ...timeline, cursor: 5 };
    const drawing = draw();
    expect(drawing.querySelector(".figure-play-head")).toBeNull();
  });

  it("moves the play head to a click, in the plot it is in", async () => {
    const drawing = draw();
    fireEvent.pointerDown(drawing, { button: 0, pointerId: 1, ...at(1, 0.25) });
    fireEvent.pointerMove(drawing, { pointerId: 1, clientX: at(1, 0.25).clientX + 2, clientY: at(1, 0.25).clientY });
    fireEvent.pointerUp(drawing, { pointerId: 1, ...at(1, 0.25) });
    expect(vi.mocked(timeline.onSeek).mock.calls).toEqual([[expect.closeTo(0.5)]]);
    expect(timeline.onPan).not.toHaveBeenCalled();
  });

  it("leaves a press beside the plots, of another button or that was cancelled alone", () => {
    const drawing = draw();
    fireEvent.pointerDown(drawing, { button: 0, pointerId: 1, clientX: 1, clientY: 1 });
    fireEvent.pointerUp(drawing, { pointerId: 1, clientX: 1, clientY: 1 });
    fireEvent.pointerDown(drawing, { button: 2, pointerId: 1, ...at(0, 0.5) });
    fireEvent.pointerUp(drawing, { pointerId: 1, ...at(0, 0.5) });
    fireEvent.pointerDown(drawing, { button: 0, pointerId: 1, ...at(0, 0.5) });
    fireEvent.pointerCancel(drawing, { pointerId: 1 });
    fireEvent.pointerUp(drawing, { pointerId: 1, ...at(0, 0.5) });
    expect(timeline.onSeek).not.toHaveBeenCalled();
  });

  it("moves through the time with a drag, which is no click", () => {
    const drawing = draw();
    fireEvent.pointerDown(drawing, { button: 0, pointerId: 7, ...at(0, 0.5) });
    fireEvent.pointerMove(drawing, { pointerId: 7, ...at(0, 0.75) });
    fireEvent.pointerMove(drawing, { pointerId: 7, ...at(0, 0.25) });
    fireEvent.pointerUp(drawing, { pointerId: 7, ...at(0, 0.25) });
    expect(setPointerCapture).toHaveBeenCalledTimes(1);
    expect(vi.mocked(timeline.onPan).mock.calls).toEqual([[expect.closeTo(-0.5)], [expect.closeTo(1)]]);
    expect(timeline.onSeek).not.toHaveBeenCalled();
  });

  it("zooms around the pointer with Ctrl and the wheel, and leaves the wheel alone to the page", () => {
    const drawing = draw();
    // What is not prevented answers true: the page scrolls
    expect(fireEvent.wheel(drawing, { deltaY: -100, ...at(0, 0.5) })).toBe(true);
    expect(timeline.onZoom).not.toHaveBeenCalled();
    expect(fireEvent.wheel(drawing, { ctrlKey: true, deltaY: -100, ...at(0, 0.25) })).toBe(false);
    expect(fireEvent.wheel(drawing, { ctrlKey: true, deltaY: 100, ...at(1, 0.75) })).toBe(false);
    expect(vi.mocked(timeline.onZoom).mock.calls).toEqual([
      [expect.closeTo(0.5), true],
      [expect.closeTo(1.5), false],
    ]);
    expect(fireEvent.wheel(drawing, { ctrlKey: true, deltaY: -100, clientX: 1, clientY: 1 })).toBe(true);
  });

  it("shows the whole axis again with a double click", async () => {
    await userEvent.dblClick(draw());
    expect(timeline.onReset).toHaveBeenCalledTimes(1);
  });
});

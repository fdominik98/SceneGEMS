import type { FigureScene, Plot } from "./figureScene";

/** A play head on the time axis the plots of a figure have along their bottom, and what the pointer does to it and to the axis. Times are values of the axis. */
export interface FigureTimeline {
  /** Where the play head is. */
  cursor: number;
  onSeek: (time: number) => void;
  onZoom: (around: number, zoomIn: boolean) => void;
  onPan: (by: number) => void;
  /** Shows the whole axis again. */
  onReset: () => void;
}

/** The pixels a press may move and still be a click. */
export const CLICK_SLOP = 4;

/** The time of a horizontal place in a plot, between the ends of its axis; null without such an axis. */
export function timeAt(plot: Plot, x: number): number | null {
  if (plot.x === null) {
    return null;
  }
  const at = Math.min(1, Math.max(0, (x - plot.box.x) / plot.box.width));
  return plot.x.min + at * (plot.x.max - plot.x.min);
}

/** How much time a horizontal way through a plot is. */
export function timeSpan(plot: Plot, width: number): number {
  return plot.x === null ? 0 : (width / plot.box.width) * (plot.x.max - plot.x.min);
}

/** The plot with a time axis under a point of the drawing. */
export function plotAt(scene: FigureScene, x: number, y: number): Plot | null {
  return scene.plots.find(({ box, x: axis }) => axis !== null && x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height) ?? null;
}

/** Where the play head is in a plot: how far from its left what is still ahead begins, and whether the play head itself is in it. */
export function playHeadAt(plot: Plot, cursor: number): { from: number; inside: boolean } | null {
  if (plot.x === null) {
    return null;
  }
  const at = plot.x.at(cursor);
  return { from: plot.box.x + Math.min(1, Math.max(0, at)) * plot.box.width, inside: at >= 0 && at <= 1 };
}

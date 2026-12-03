import type { ValueScale } from "./figureScale";
import type { FigureSeries } from "./figureTypes";

/** The drawing of a figure: paths and texts in CSS pixels from the top left, their colors as roles. */

export type FigureColor = "text" | "muted" | "grid" | "axis" | "surface" | "ink" | "neutral-0" | "neutral-1" | "neutral-2" | `series-${number}`;

export type PathCommand = ["M" | "L", number, number] | ["C", number, number, number, number, number, number] | ["Z"];

export interface PathShape {
  kind: "path";
  commands: PathCommand[];
  fill?: FigureColor;
  fillOpacity?: number;
  stroke?: FigureColor;
  strokeWidth?: number;
}

export interface TextShape {
  kind: "text";
  x: number;
  /** The baseline. */
  y: number;
  text: string;
  size: number;
  color: FigureColor;
  anchor: "start" | "middle" | "end";
  /** Reads from the bottom up, as the title of a vertical axis does. */
  rotated: boolean;
}

export type Shape = PathShape | TextShape;

export interface HitRow {
  /** The series the row is of, for its swatch; null for a row of the whole mark. */
  series: number | null;
  label: string;
  value: string;
}

/** A part of the figure that tells its values when pointed at. */
export interface Hit {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Where the tooltip points. */
  anchorX: number;
  anchorY: number;
  title: string;
  rows: HitRow[];
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where the plot of a panel is, with the scale along its bottom when its places are values. */
export interface Plot {
  box: Box;
  x: ValueScale | null;
}

export interface FigureScene {
  width: number;
  height: number;
  shapes: Shape[];
  hits: Hit[];
  /** In the order of the panels. */
  plots: Plot[];
}

/** What a part of a figure adds to its drawing. */
export interface Drawing {
  shapes: Shape[];
  hits: Hit[];
}

export const PALETTE_SLOTS = 8;
export const MARKER_RADIUS = 4;

export function slotColor(slot: number): FigureColor {
  return `series-${slot % PALETTE_SLOTS}`;
}

/** The color of a series: of its slot, or a gray for what is no data of its own, such as tasks that never started. */
export function seriesColor(series: FigureSeries | undefined): FigureColor {
  return series?.neutral === undefined ? slotColor(series?.slot ?? 0) : `neutral-${series.neutral}`;
}

export function text(x: number, y: number, content: string, anchor: TextShape["anchor"], color: FigureColor, size: number, rotated = false): Shape {
  return { kind: "text", x, y, text: content, size, color, anchor, rotated };
}

/** How far the baseline of a text is under the middle of its line. */
export function baseline(size: number): number {
  return Math.round(size * 0.33);
}

export function segment(x1: number, y1: number, x2: number, y2: number, stroke: FigureColor, strokeWidth: number): Shape {
  return { kind: "path", commands: [["M", x1, y1], ["L", x2, y2]], stroke, strokeWidth };
}

export function circle(x: number, y: number, r: number): PathCommand[] {
  const k = r * 0.5523;
  return [
    ["M", x + r, y],
    ["C", x + r, y + k, x + k, y + r, x, y + r],
    ["C", x - k, y + r, x - r, y + k, x - r, y],
    ["C", x - r, y - k, x - k, y - r, x, y - r],
    ["C", x + k, y - r, x + r, y - k, x + r, y],
    ["Z"],
  ];
}

export function polygon(points: readonly (readonly [number, number])[]): PathCommand[] {
  return [...points.map(([x, y], index): PathCommand => [index === 0 ? "M" : "L", x, y]), ["Z"]];
}

export function rectangle({ x, y, width, height }: Box): PathCommand[] {
  return polygon([
    [x, y],
    [x + width, y],
    [x + width, y + height],
    [x, y + height],
  ]);
}

/** A bar whose end away from its axis is rounded: the top of a vertical one, the right of a horizontal one. */
export function roundedBar(box: Box, end: "top" | "right", radius = 3): PathCommand[] {
  const { x, y, width, height } = box;
  const [across, along] = end === "top" ? [width, height] : [height, width];
  const r = Math.min(radius, across / 2, along);
  if (r < 0.5) {
    return rectangle(box);
  }
  const k = r * 0.4477;
  if (end === "top") {
    return [["M", x, y + height], ["L", x, y + r], ["C", x, y + k, x + k, y, x + r, y], ["L", x + width - r, y], ["C", x + width - k, y, x + width, y + k, x + width, y + r], ["L", x + width, y + height], ["Z"]];
  }
  return [["M", x, y], ["L", x + width - r, y], ["C", x + width - k, y, x + width, y + k, x + width, y + r], ["L", x + width, y + height - r], ["C", x + width, y + height - k, x + width - k, y + height, x + width - r, y + height], ["L", x, y + height], ["Z"]];
}

/** The marker of a palette slot: its form tells the series apart where the color does not, on paper for one. */
export function markerPath(slot: number, x: number, y: number, r = MARKER_RADIUS): PathCommand[] {
  switch (slot % 5) {
    case 1:
      return polygon([
        [x - r * 0.9, y - r * 0.9],
        [x + r * 0.9, y - r * 0.9],
        [x + r * 0.9, y + r * 0.9],
        [x - r * 0.9, y + r * 0.9],
      ]);
    case 2:
      return polygon([
        [x, y - r * 1.15],
        [x + r * 1.1, y + r * 0.85],
        [x - r * 1.1, y + r * 0.85],
      ]);
    case 3:
      return polygon([
        [x, y - r * 1.25],
        [x + r * 1.25, y],
        [x, y + r * 1.25],
        [x - r * 1.25, y],
      ]);
    case 4:
      return polygon([
        [x, y + r * 1.15],
        [x + r * 1.1, y - r * 0.85],
        [x - r * 1.1, y - r * 0.85],
      ]);
    default:
      return circle(x, y, r);
  }
}

/** The hit under a point of the drawing, the one drawn last first. */
export function hitAt(scene: FigureScene, x: number, y: number): Hit | null {
  for (let index = scene.hits.length - 1; index >= 0; index -= 1) {
    const hit = scene.hits[index]!;
    if (x >= hit.x && x <= hit.x + hit.width && y >= hit.y && y <= hit.y + hit.height) {
      return hit;
    }
  }
  return null;
}

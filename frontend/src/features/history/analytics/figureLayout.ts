import { formatValue, valueScale, type ValueScale } from "./figureScale";
import type { CategoryAxis, Figure, FigurePanel, LinePanel, ViolinPanel } from "./figureTypes";
import { densityOf, summarize } from "./statistics";
import { textWidth, wrapText } from "./textMetrics";

/** The drawing of a figure: paths and texts in CSS pixels from the top left, their colors as roles. */

export type FigureColor = "text" | "muted" | "grid" | "axis" | "surface" | `series-${number}`;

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

export interface FigureScene {
  width: number;
  height: number;
  shapes: Shape[];
  hits: Hit[];
}

export const PALETTE_SLOTS = 8;
/** Values fewer than this are drawn one by one: a density of so few would be made up. */
export const MIN_VIOLIN_VALUES = 5;

const TICK_SIZE = 11;
/** The smallest text of a category between its neighbors. */
const MIN_TICK_SIZE = 8;
const TITLE_SIZE = 12;
const LINE_HEIGHT = 14;
const GAP = 8;
const PANEL_GAP = 16;
const PANEL_ROW_GAP = 12;
const MIN_PANEL_WIDTH = 210;
/** A line with more points than this has no markers. */
const MAX_MARKERS = 24;
const MARKER_RADIUS = 4;

export function seriesColor(slot: number): FigureColor {
  return `series-${slot % PALETTE_SLOTS}`;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Margins {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface Drawing {
  shapes: Shape[];
  hits: Hit[];
}

interface PanelFrame {
  figure: Figure;
  plot: Box;
  scale: ValueScale;
  out: Drawing;
}

function text(x: number, y: number, content: string, anchor: "start" | "middle" | "end", color: FigureColor = "muted", size = TICK_SIZE, rotated = false): Shape {
  return { kind: "text", x, y, text: content, size, color, anchor, rotated };
}

function segment(x1: number, y1: number, x2: number, y2: number, stroke: FigureColor, strokeWidth: number): Shape {
  return { kind: "path", commands: [["M", x1, y1], ["L", x2, y2]], stroke, strokeWidth };
}

function circle(x: number, y: number, r: number): PathCommand[] {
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

function polygon(points: readonly (readonly [number, number])[]): PathCommand[] {
  return [...points.map(([x, y], index): PathCommand => [index === 0 ? "M" : "L", x, y]), ["Z"]];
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

function panelValues(panel: FigurePanel): number[] {
  return panel.kind === "violin" ? panel.groups.flatMap((group) => group.values) : panel.lines.flatMap((line) => line.points.flatMap((point) => (point.y === null ? [] : [point.y])));
}

function categoryAxis(panel: FigurePanel): CategoryAxis | null {
  return panel.kind === "violin" ? panel.x : panel.x.kind === "category" ? panel.x : null;
}

/** The title under a vertical panel, of its categories or of the values along its bottom. */
function bottomTitle(panel: FigurePanel): string | undefined {
  return categoryAxis(panel)?.label ?? (panel.kind === "line" && panel.x.kind === "value" ? panel.x.label : undefined);
}

/** The lines of a panel's title, over the whole panel. */
function titleLines(panel: FigurePanel, panelWidth: number): string[] {
  return panel.title ? wrapText(panel.title, panelWidth - 8, TITLE_SIZE) : [];
}

/** The size at which every word of the categories fits its place under the plot, and the lines of each name at it. */
function categoryTexts(axis: CategoryAxis, place: number): { size: number; lines: string[][] } {
  const room = place - 4;
  const widest = Math.max(1, ...[...axis.categories, ...(axis.notes ?? []).map((note) => note ?? "")].flatMap((name) => name.split(" ").map((word) => textWidth(word, TICK_SIZE))));
  const size = Math.max(MIN_TICK_SIZE, Math.min(TICK_SIZE, (TICK_SIZE * room) / widest));
  return { size, lines: axis.categories.map((name, index) => [...wrapText(name, room, size), ...(axis.notes?.[index] ? wrapText(axis.notes[index]!, room, size) : [])]) };
}

function rowHeight(panel: FigurePanel, seriesCount: number): number {
  return panel.kind === "violin" ? Math.max(32, 16 * Math.max(1, seriesCount) + 12) : 32;
}

function widestTick(scale: ValueScale): number {
  return Math.max(0, ...scale.ticks.map((tick) => textWidth(tick.text, TICK_SIZE)));
}

/** What surrounds the plot of a panel: its tick texts, axis titles and own title. */
function marginsOf(panel: FigurePanel, panelWidth: number, scale: ValueScale): Margins {
  const categories = categoryAxis(panel);
  const title = titleLines(panel, panelWidth);
  const top = title.length > 0 ? LINE_HEIGHT * title.length + GAP : 10;
  if (panel.horizontal && categories) {
    const most = panelWidth * 0.42;
    const texts = [...categories.categories.flatMap((name) => wrapText(name, most, TICK_SIZE)), ...(categories.notes ?? []).map((note) => note ?? "")];
    const widest = Math.max(0, ...texts.map((line) => textWidth(line, TICK_SIZE)));
    return { left: Math.min(widest, most) + GAP * 1.5, right: 22, top, bottom: LINE_HEIGHT * 2 + GAP };
  }
  const left = LINE_HEIGHT + 4 + widestTick(scale) + GAP;
  const right = 14;
  let bottom = LINE_HEIGHT + GAP;
  if (categories) {
    const { lines } = categoryTexts(categories, (panelWidth - left - right) / Math.max(1, categories.categories.length));
    bottom = Math.max(1, ...lines.map((of) => of.length)) * LINE_HEIGHT + GAP;
  }
  return { left, right, top, bottom: bottom + (bottomTitle(panel) ? LINE_HEIGHT + 4 : 0) };
}

/** Grid lines and tick texts of the value axis with its title, and the line the categories stand on. */
function drawValueAxis({ plot, scale, out }: PanelFrame, label: string, horizontal: boolean): void {
  const bottom = plot.y + plot.height;
  for (const tick of scale.ticks) {
    const at = scale.at(tick.value);
    if (horizontal) {
      const x = plot.x + at * plot.width;
      out.shapes.push(segment(x, plot.y, x, bottom, "grid", 1));
      out.shapes.push(text(x, bottom + LINE_HEIGHT, tick.text, "middle"));
    } else {
      const y = plot.y + (1 - at) * plot.height;
      out.shapes.push(segment(plot.x, y, plot.x + plot.width, y, "grid", 1));
      out.shapes.push(text(plot.x - GAP + 2, y + 4, tick.text, "end"));
    }
  }
  if (horizontal) {
    out.shapes.push(segment(plot.x, plot.y, plot.x, bottom, "axis", 1));
    out.shapes.push(text(plot.x + plot.width / 2, bottom + LINE_HEIGHT * 2 + 3, label, "middle", "text"));
  } else {
    out.shapes.push(segment(plot.x, bottom, plot.x + plot.width, bottom, "axis", 1));
    out.shapes.push(text(plot.x - widestTick(scale) - GAP - 6, plot.y + plot.height / 2, label, "middle", "text", TICK_SIZE, true));
  }
}

function drawCategories({ plot, out }: PanelFrame, axis: CategoryAxis, horizontal: boolean, labelWidth: number): void {
  const count = Math.max(1, axis.categories.length);
  const under = categoryTexts(axis, plot.width / count);
  axis.categories.forEach((name, index) => {
    if (horizontal) {
      const note = axis.notes?.[index] ?? null;
      const center = plot.y + ((index + 0.5) * plot.height) / count;
      const lines = [...wrapText(name, labelWidth, TICK_SIZE), ...(note === null ? [] : [note])];
      lines.forEach((line, at) => out.shapes.push(text(plot.x - GAP, center + 4 + (at - (lines.length - 1) / 2) * (LINE_HEIGHT - 1), line, "end")));
      return;
    }
    const center = plot.x + ((index + 0.5) * plot.width) / count;
    under.lines[index]?.forEach((line, at) => out.shapes.push(text(center, plot.y + plot.height + LINE_HEIGHT * (at + 1) + 1, line, "middle", "muted", under.size)));
  });
}

function drawLines(frame: PanelFrame, panel: LinePanel): void {
  const { figure, plot, scale, out } = frame;
  const horizontal = panel.horizontal === true;
  const count = panel.x.kind === "category" ? Math.max(1, panel.x.categories.length) : 1;
  const xs = panel.lines.flatMap((line) => line.points.map((point) => point.x));
  const xScale = panel.x.kind === "value" ? valueScale(xs, panel.x, Math.max(3, Math.floor(plot.width / 70))) : null;
  if (xScale) {
    for (const tick of xScale.ticks) {
      const x = plot.x + xScale.at(tick.value) * plot.width;
      out.shapes.push(segment(x, plot.y + plot.height, x, plot.y + plot.height + 4, "axis", 1));
      out.shapes.push(text(x, plot.y + plot.height + LINE_HEIGHT + 3, tick.text, "middle"));
    }
  }
  const along = (x: number) => (xScale ? xScale.at(x) : (x + 0.5) / count);
  const place = (x: number, y: number): [number, number] =>
    horizontal ? [plot.x + scale.at(y) * plot.width, plot.y + along(x) * plot.height] : [plot.x + along(x) * plot.width, plot.y + (1 - scale.at(y)) * plot.height];
  const drawable = (y: number | null): y is number => y !== null && Number.isFinite(y) && (!panel.y.log || y > 0);

  for (const line of panel.lines) {
    const commands: PathCommand[] = [];
    let previous: [number, number] | null = null;
    for (const point of line.points) {
      if (!drawable(point.y)) {
        previous = null;
        continue;
      }
      const at = place(point.x, point.y);
      if (previous === null) {
        commands.push(["M", at[0], at[1]]);
      } else {
        if (panel.stepped) {
          commands.push(["L", at[0], previous[1]]);
        }
        commands.push(["L", at[0], at[1]]);
      }
      previous = at;
    }
    if (commands.length > 1) {
      out.shapes.push({ kind: "path", commands, stroke: seriesColor(figure.series[line.series]?.slot ?? 0), strokeWidth: 2 });
    }
  }
  for (const line of panel.lines) {
    const slot = figure.series[line.series]?.slot ?? 0;
    // A value next to none on both sides is on no line: its marker is all there is of it
    const everyPoint = line.points.length <= MAX_MARKERS;
    line.points.forEach((point, index) => {
      const alone = !drawable(line.points[index - 1]?.y ?? null) && !drawable(line.points[index + 1]?.y ?? null);
      if (drawable(point.y) && (everyPoint || alone)) {
        out.shapes.push({ kind: "path", commands: markerPath(slot, ...place(point.x, point.y)), fill: seriesColor(slot), stroke: "surface", strokeWidth: 1.5 });
      }
    });
  }

  const places = [...new Set(xs)].sort((a, b) => a - b);
  const byLine = panel.lines.map((line) => ({ series: line.series, points: new Map(line.points.map((point) => [point.x, point])) }));
  places.forEach((x, index) => {
    const before = index === 0 ? 0 : (along(x) + along(places[index - 1]!)) / 2;
    const after = index === places.length - 1 ? 1 : (along(x) + along(places[index + 1]!)) / 2;
    const rows = byLine.flatMap(({ series, points }): HitRow[] => {
      const point = points.get(x);
      if (!point || point.y === null) {
        return [];
      }
      const value = formatValue(point.y, panel.y.format);
      return [{ series, label: figure.series[series]?.name ?? "", value: point.detail ? `${value} (${point.detail})` : value }];
    });
    if (rows.length === 0) {
      return;
    }
    const title = panel.x.kind === "category" ? (panel.x.categories[x] ?? "") : formatValue(x, panel.x.format);
    const box: Box = horizontal
      ? { x: plot.x, y: plot.y + before * plot.height, width: plot.width, height: (after - before) * plot.height }
      : { x: plot.x + before * plot.width, y: plot.y, width: (after - before) * plot.width, height: plot.height };
    out.hits.push({
      ...box,
      anchorX: horizontal ? plot.x + plot.width / 2 : plot.x + along(x) * plot.width,
      anchorY: horizontal ? plot.y + along(x) * plot.height : plot.y + plot.height / 2,
      title: panel.title ? `${panel.title}: ${title}` : title,
      rows,
    });
  });
}

function drawViolins(frame: PanelFrame, panel: ViolinPanel): void {
  const { figure, plot, scale, out } = frame;
  const horizontal = panel.horizontal === true;
  const count = Math.max(1, panel.x.categories.length);
  const extent = (horizontal ? plot.height : plot.width) / count;
  const used = [...new Set(panel.groups.map((group) => group.series))].sort((a, b) => a - b);
  const lane = Math.min((extent * 0.86) / Math.max(1, used.length), horizontal ? 24 : 64);
  const half = lane * 0.45;
  const place = (across: number, value: number): [number, number] => (horizontal ? [plot.x + scale.at(value) * plot.width, across] : [across, plot.y + (1 - scale.at(value)) * plot.height]);

  for (const group of panel.groups) {
    const values = group.values.filter((value) => Number.isFinite(value) && (!panel.y.log || value > 0));
    const summary = summarize(values);
    if (summary === null) {
      continue;
    }
    const color = seriesColor(figure.series[group.series]?.slot ?? 0);
    const start = (horizontal ? plot.y : plot.x) + group.category * extent;
    const center = start + extent / 2 + (used.indexOf(group.series) - (used.length - 1) / 2) * lane;
    const density = values.length >= MIN_VIOLIN_VALUES ? densityOf(panel.y.log ? values.map(Math.log10) : values) : null;
    if (density) {
      const outline = density.map((point) => ({ value: panel.y.log ? 10 ** point.value : point.value, reach: Math.max(0.6, point.density * half) }));
      const right = outline.map(({ value, reach }) => place(center + reach, value));
      const left = outline.map(({ value, reach }) => place(center - reach, value)).reverse();
      out.shapes.push({ kind: "path", commands: polygon([...right, ...left]), fill: color, fillOpacity: 0.35, stroke: color, strokeWidth: 1.25 });
      // The box of the middle half and the median, in the ink of the text: read against every series color
      out.shapes.push({ kind: "path", commands: [["M", ...place(center, summary.q1)], ["L", ...place(center, summary.q3)]], stroke: "text", strokeWidth: 4 });
    } else if (values.length < MIN_VIOLIN_VALUES) {
      for (const value of values) {
        out.shapes.push({ kind: "path", commands: circle(...place(center, value), 3), fill: color, fillOpacity: 0.7 });
      }
    }
    out.shapes.push({ kind: "path", commands: circle(...place(center, summary.median), density ? 3 : 4), fill: density ? "surface" : color, stroke: density ? "text" : "surface", strokeWidth: 1.25 });
    const box: Box = horizontal ? { x: plot.x, y: center - lane / 2, width: plot.width, height: lane } : { x: center - lane / 2, y: plot.y, width: lane, height: plot.height };
    const [anchorX, anchorY] = place(center, summary.median);
    const category = panel.x.categories[group.category] ?? "";
    const name = figure.series.length > 1 ? `${category}, ${figure.series[group.series]?.name ?? ""}` : category;
    const value = (at: number) => formatValue(at, panel.y.format);
    out.hits.push({
      ...box,
      anchorX,
      anchorY,
      title: panel.title ? `${panel.title}: ${name}` : name,
      rows: [
        { series: group.series, label: "Values", value: String(summary.n) },
        { series: null, label: "Median", value: value(summary.median) },
        { series: null, label: "Middle half", value: `${value(summary.q1)} to ${value(summary.q3)}` },
        { series: null, label: "Range", value: `${value(summary.min)} to ${value(summary.max)}` },
        { series: null, label: "Mean", value: value(summary.mean) },
      ],
    });
  }
}

/** The legend of a figure of two series or more, in as many rows as its width needs; its height. */
function drawLegend(figure: Figure, width: number, out: Drawing): number {
  if (figure.series.length < 2) {
    return 0;
  }
  const violins = figure.panels.every((panel) => panel.kind === "violin");
  let x = 4;
  let y = 8;
  for (const series of figure.series) {
    const size = 24 + textWidth(series.name, TICK_SIZE) + 16;
    if (x > 4 && x + size > width) {
      x = 4;
      y += LINE_HEIGHT + 4;
    }
    const color = seriesColor(series.slot);
    if (violins) {
      const swatch = polygon([
        [x + 4, y - 5],
        [x + 16, y - 5],
        [x + 16, y + 5],
        [x + 4, y + 5],
      ]);
      out.shapes.push({ kind: "path", commands: swatch, fill: color, fillOpacity: 0.35, stroke: color, strokeWidth: 1.25 });
    } else {
      out.shapes.push(segment(x, y, x + 20, y, color, 2));
      out.shapes.push({ kind: "path", commands: markerPath(series.slot, x + 10, y), fill: color, stroke: "surface", strokeWidth: 1.5 });
    }
    out.shapes.push(text(x + 26, y + 4, series.name, "start", "text"));
    x += size;
  }
  return y + 14;
}

function plotHeight(figure: Figure, panel: FigurePanel): number {
  const categories = categoryAxis(panel);
  if (panel.horizontal && categories) {
    return Math.max(60, categories.categories.length * rowHeight(panel, figure.series.length));
  }
  return figure.panels.length > 2 ? 120 : 190;
}

/** The figure's drawing at a width. Its height follows from what it shows. Its panels share their value scale, so they can be compared. */
export function layoutFigure(figure: Figure, width: number): FigureScene {
  const out: Drawing = { shapes: [], hits: [] };
  const legend = drawLegend(figure, width, out);
  const columns = Math.max(1, Math.min(figure.columns ?? 1, figure.panels.length, Math.floor((width + PANEL_GAP) / (MIN_PANEL_WIDTH + PANEL_GAP))));
  const panelWidth = (width - PANEL_GAP * (columns - 1)) / columns;
  const sharedValues = figure.panels.flatMap(panelValues);
  const scales = figure.panels.map((panel) => valueScale(sharedValues, panel.y, panel.horizontal ? Math.max(3, Math.floor(panelWidth / 110)) : 5));
  const all = figure.panels.map((panel, index) => marginsOf(panel, panelWidth, scales[index]!));
  const margins: Margins = {
    left: Math.max(...all.map((entry) => entry.left)),
    right: Math.max(...all.map((entry) => entry.right)),
    top: Math.max(...all.map((entry) => entry.top)),
    bottom: Math.max(...all.map((entry) => entry.bottom)),
  };
  let y = legend;
  for (let first = 0; first < figure.panels.length; first += columns) {
    const panels = figure.panels.slice(first, first + columns);
    const height = Math.max(...panels.map((panel) => plotHeight(figure, panel)));
    panels.forEach((panel, column) => {
      const plot: Box = { x: column * (panelWidth + PANEL_GAP) + margins.left, y: y + margins.top, width: Math.max(20, panelWidth - margins.left - margins.right), height };
      const frame: PanelFrame = { figure, plot, scale: scales[first + column]!, out };
      const horizontal = panel.horizontal === true;
      const categories = categoryAxis(panel);
      const below = bottomTitle(panel);
      titleLines(panel, panelWidth).forEach((line, at) => out.shapes.push(text(plot.x - margins.left + 4, y + LINE_HEIGHT * (at + 1) - 1, line, "start", "text", TITLE_SIZE)));
      drawValueAxis(frame, panel.y.label, horizontal);
      if (categories) {
        drawCategories(frame, categories, horizontal, panelWidth * 0.42);
      }
      if (!horizontal && below) {
        out.shapes.push(text(plot.x + plot.width / 2, plot.y + plot.height + margins.bottom - 4, below, "middle", "text"));
      }
      if (panel.kind === "line") {
        drawLines(frame, panel);
      } else {
        drawViolins(frame, panel);
      }
    });
    y += margins.top + height + margins.bottom + PANEL_ROW_GAP;
  }
  return { width, height: Math.ceil(y - PANEL_ROW_GAP + 2), shapes: out.shapes, hits: out.hits };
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

import { valueScale, type ValueScale } from "./figureScale";
import { baseline, MARKER_RADIUS, segment, text, type Box, type Drawing } from "./figureScene";
import type { FigureStyle } from "./figureStyle";
import type { CategoryAxis, Figure, FigurePanel, LinePoint, ValueAxis, ViolinPanel } from "./figureTypes";
import { textWidth, wrapText } from "./textMetrics";

/** The axes of a panel, and the room they take around its plot. */

/** The share of a panel the category names down its left take at most. */
export const NAMES_SHARE = 0.42;
/** How far the title of a vertical axis may reach over the ends of its plot, in sum. */
const VALUE_TITLE_OVERHANG = 24;
/** Between the end of a lying bar and what is written there. */
export const BAR_END_GAP = 6;

export interface Margins {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface PanelFrame {
  figure: Figure;
  style: FigureStyle;
  plot: Box;
  scale: ValueScale;
  /** How wide the category names down the left may be. */
  namesRoom: number;
  out: Drawing;
}

/** Whether the categories are down the left and the values along the bottom. */
export function isHorizontal(panel: FigurePanel): boolean {
  return panel.kind === "bar" ? panel.x.kind === "category" : panel.kind === "line" || panel.kind === "violin" ? panel.horizontal === true : false;
}

function categoryAxis(panel: FigurePanel): CategoryAxis | null {
  switch (panel.kind) {
    case "violin":
      return panel.x;
    case "line":
    case "bar":
      return panel.x.kind === "category" ? panel.x : null;
    default:
      return null;
  }
}

/** The categories down the left of a plot. */
export function sideAxis(panel: FigurePanel): CategoryAxis | null {
  return panel.kind === "map" ? panel.rows : isHorizontal(panel) ? categoryAxis(panel) : null;
}

/** The categories under a plot. */
function footAxis(panel: FigurePanel): CategoryAxis | null {
  return panel.kind === "map" ? ("categories" in panel.columns ? panel.columns : null) : isHorizontal(panel) ? null : categoryAxis(panel);
}

export function valueAxis(panel: FigurePanel): ValueAxis {
  return panel.kind === "map" ? panel.value : panel.y;
}

/** The sums of the points of each place, of series that stand on each other. */
export function stackTotals(lines: readonly { points: readonly LinePoint[] }[]): Map<number, number> {
  const totals = new Map<number, number>();
  for (const point of lines.flatMap((line) => line.points)) {
    totals.set(point.x, (totals.get(point.x) ?? 0) + (point.y ?? 0));
  }
  return totals;
}

/** What the value scale of a panel has to cover. */
export function panelValues(panel: FigurePanel): number[] {
  const known = (values: readonly (number | null)[]) => values.filter((value): value is number => value !== null);
  switch (panel.kind) {
    case "violin":
      return panel.groups.flatMap((group) => group.values);
    case "line":
      return panel.stacked
        ? [...stackTotals(panel.lines).values()]
        : [...known(panel.lines.flatMap((line) => line.points.map((point) => point.y))), ...(panel.bands ?? []).flatMap((band) => band.points.flatMap((point) => [point.low, point.high]).filter((value) => Number.isFinite(value)))];
    case "bar":
      return [...stackTotals(panel.bars).values()];
    case "scatter":
      return panel.points.map((point) => point.y);
    case "map":
      return known(panel.cells.map((cell) => cell.value));
  }
}

/** The title under a vertical panel, of its categories or of the values along its bottom. */
function bottomTitle(panel: FigurePanel): string | undefined {
  return panel.kind === "map" ? panel.columns.label : panel.x.label;
}

// Categories

/** The size at which every word of the categories fits its place under the plot, and the lines of each name at it. */
function footTexts(axis: CategoryAxis, place: number, style: FigureStyle): { size: number; lines: string[][] } {
  const room = place - 4;
  const widest = Math.max(1, ...[...axis.categories, ...(axis.notes ?? []).map((note) => note ?? "")].flatMap((name) => name.split(" ").map((word) => textWidth(word, style.labelSize, style.typeface))));
  const size = Math.max(style.minLabelSize, Math.min(style.labelSize, (style.labelSize * room) / widest));
  return { size, lines: axis.categories.map((name, index) => [...wrapText(name, room, size, style.typeface), ...(axis.notes?.[index] ? wrapText(axis.notes[index]!, room, size, style.typeface) : [])]) };
}

/** The lines of each category name down the left of a plot. */
function sideTexts(axis: CategoryAxis, namesRoom: number, style: FigureStyle): string[][] {
  return axis.categories.map((name, index) => {
    const note = axis.notes?.[index] ?? null;
    return [...wrapText(name, namesRoom, style.labelSize, style.typeface), ...(note === null ? [] : [note])];
  });
}

/** The series of a violin panel in the order of their lanes. */
export function violinSeries(panel: ViolinPanel): number[] {
  return [...new Set(panel.groups.map((group) => group.series))].sort((a, b) => a - b);
}

/** The width of the lane of a violin, of which `extent` is the room of a category. */
export function violinLane(panel: ViolinPanel, extent: number, style: FigureStyle): number {
  return Math.min((extent * 0.86) / Math.max(1, violinSeries(panel).length), panel.horizontal ? 24 : style.maxLane);
}

export interface CategoryPlaces {
  /** The middle of a category along its axis. */
  at: (index: number) => number;
  /** The room of a category whose marks share it. */
  extent: number;
}

/** Where the categories of a panel are along their axis. */
export function categoryPlaces(panel: FigurePanel, axis: CategoryAxis, length: number, style: FigureStyle): CategoryPlaces {
  const count = Math.max(1, axis.categories.length);
  const extent = length / count;
  if (!style.trimEnds || sideAxis(panel) !== null || count < 2) {
    return { at: (index) => (index + 0.5) * extent, extent };
  }
  const texts = footTexts(axis, extent, style);
  const names = Math.max(0, ...texts.lines.flat().map((line) => textWidth(line, texts.size, style.typeface))) / 2 + 2;
  const marks = panel.kind === "violin" ? (violinLane(panel, extent, style) * violinSeries(panel).length) / 2 + style.gap : MARKER_RADIUS + style.gap * 2;
  const end = Math.min(extent / 2, Math.max(names, marks));
  const step = (length - 2 * end) / (count - 1);
  return { at: (index) => end + index * step, extent };
}

// Sizes

function rowHeight(panel: FigurePanel, axis: CategoryAxis, seriesCount: number, namesRoom: number, style: FigureStyle): number {
  const lines = Math.max(1, ...sideTexts(axis, namesRoom, style).map((of) => of.length));
  const marks = panel.kind === "violin" ? 16 * Math.max(1, seriesCount) + 12 : 0;
  return Math.max(style.minRow, style.lineHeight * lines + style.rowGap, marks);
}

function widestTick(scale: ValueScale, style: FigureStyle): number {
  return Math.max(0, ...scale.ticks.map((tick) => textWidth(tick.text, style.tickSize, style.typeface)));
}

/** The height of a plot, and of a lower one among many. */
const PLOT_HEIGHT = 190;
const LOW_PLOT_HEIGHT = 120;
/** A panel of a chosen grid that is as wide as this has a plot of full height. */
const FULL_PANEL_WIDTH = 340;

export function plotHeight(figure: Figure, panel: FigurePanel, panelWidth: number, namesRoom: number, style: FigureStyle): number {
  const side = sideAxis(panel);
  if (side) {
    const height = side.categories.length * rowHeight(panel, side, figure.series.length, namesRoom, style);
    return panel.kind === "bar" || panel.kind === "map" ? height : Math.max(60, height);
  }
  const full = figure.panels.length <= 2 || (figure.grid !== undefined && panelWidth >= FULL_PANEL_WIDTH);
  return full ? PLOT_HEIGHT : LOW_PLOT_HEIGHT;
}

/** The lines of the title of a vertical value axis, beside the plot. */
function valueTitleLines(panel: FigurePanel, height: number, style: FigureStyle): string[] {
  return wrapText(valueAxis(panel).label, height + VALUE_TITLE_OVERHANG, style.labelSize, style.typeface);
}

/** The scale along the bottom of a panel whose places are values. */
export function bottomScale(panel: FigurePanel, width: number): ValueScale | null {
  if (panel.kind === "violin" || panel.kind === "map") {
    return null;
  }
  const { x: axis } = panel;
  if ("kind" in axis && axis.kind === "category") {
    return null;
  }
  const places =
    panel.kind === "scatter"
      ? panel.points.map((point) => point.x)
      : panel.kind === "line"
        ? panel.lines.flatMap((line) => line.points.map((point) => point.x))
        : panel.bars.flatMap((bar) => bar.points.flatMap((point) => [point.x, point.x + ("interval" in axis ? axis.interval : 0)]));
  return valueScale(places, axis, Math.max(3, Math.floor(width / 70)));
}

/** How far the values along the bottom reach over the right end of a plot. */
function overhang(scale: ValueScale | null, width: number, style: FigureStyle): number {
  return Math.max(0, ...(scale?.ticks ?? []).map((tick) => scale!.at(tick.value) * width + textWidth(tick.text, style.tickSize, style.typeface) / 2 - width));
}

/** The room right of a lying bar for what is written at its end. */
function endsWidth(panel: FigurePanel, style: FigureStyle): number {
  return panel.kind === "bar" ? Math.max(0, ...(panel.ends ?? []).map((end) => (end === null ? 0 : BAR_END_GAP + textWidth(end, style.tickSize, style.typeface)))) : 0;
}

/** What is beside the plot of a panel: its categories or values with their title. */
export function sideMargins(panel: FigurePanel, panelWidth: number, height: number, scale: ValueScale, namesRoom: number, style: FigureStyle): Pick<Margins, "left" | "right"> {
  const side = sideAxis(panel);
  if (side) {
    const widest = Math.max(
      0,
      ...sideTexts(side, namesRoom, style)
        .flat()
        .map((line) => textWidth(line, style.labelSize, style.typeface))
    );
    const left = Math.min(widest, namesRoom) + style.gap * 1.5;
    if (panel.kind === "map") {
      return { left, right: style.right };
    }
    const right = Math.max(style.rightOfHorizontal, Math.ceil(endsWidth(panel, style)));
    return { left, right: Math.max(right, Math.ceil(overhang(scale, panelWidth - left - right, style))) };
  }
  const left = style.lineHeight * valueTitleLines(panel, height, style).length + style.titleGap - 4 + widestTick(scale, style) + style.gap;
  const right = style.right;
  return { left, right: Math.max(right, Math.ceil(overhang(bottomScale(panel, panelWidth - left - right), panelWidth - left - right, style))) };
}

/** What is above and below the plot of a panel: its title, which may begin above the values left of the plot, and its values or categories with theirs. */
export function outerMargins(panel: FigurePanel, plotWidth: number, title: readonly string[], aboveValues: boolean, style: FigureStyle): Pick<Margins, "top" | "bottom"> {
  const { lineHeight, gap } = style;
  // The highest value reaches over the plot by half of its text
  const highest = aboveValues && sideAxis(panel) === null ? Math.round(style.tickSize * 0.35) : 0;
  const top = title.length > 0 ? lineHeight * title.length + style.belowTitle + highest : style.top;
  if (isHorizontal(panel)) {
    return { top, bottom: lineHeight * 2 + gap };
  }
  const foot = footAxis(panel);
  let bottom = lineHeight + gap;
  if (foot) {
    const { lines } = footTexts(foot, plotWidth / Math.max(1, foot.categories.length), style);
    bottom = Math.max(1, ...lines.map((of) => of.length)) * lineHeight + style.belowCategories;
  }
  return { top, bottom: bottom + (bottomTitle(panel) ? lineHeight + 4 : 0) };
}

// Drawing

/** Grid lines of the value axis, and the line the categories stand on; its values and its title unless another panel has them. */
export function drawValueAxis({ plot, scale, out, style }: PanelFrame, panel: FigurePanel, withTexts: boolean): void {
  const bottom = plot.y + plot.height;
  if (isHorizontal(panel)) {
    for (const tick of scale.ticks) {
      const x = plot.x + scale.at(tick.value) * plot.width;
      out.shapes.push(segment(x, plot.y, x, bottom, "grid", 1));
      out.shapes.push(text(x, bottom + style.lineHeight, tick.text, "middle", "muted", style.tickSize));
    }
    out.shapes.push(segment(plot.x, plot.y, plot.x, bottom, "axis", 1));
    out.shapes.push(text(plot.x + plot.width / 2, bottom + style.lineHeight * 2 + 3, valueAxis(panel).label, "middle", "text", style.labelSize));
    return;
  }
  for (const tick of scale.ticks) {
    const y = plot.y + (1 - scale.at(tick.value)) * plot.height;
    out.shapes.push(segment(plot.x, y, plot.x + plot.width, y, "grid", 1));
    if (withTexts) {
      out.shapes.push(text(plot.x - style.gap + 2, y + baseline(style.tickSize), tick.text, "end", "muted", style.tickSize));
    }
  }
  out.shapes.push(segment(plot.x, bottom, plot.x + plot.width, bottom, "axis", 1));
  if (withTexts) {
    const lines = valueTitleLines(panel, plot.height, style);
    const last = plot.x - widestTick(scale, style) - style.gap - style.titleGap + 2;
    lines.forEach((line, at) => out.shapes.push(text(last - (lines.length - 1 - at) * style.lineHeight, plot.y + plot.height / 2, line, "middle", "text", style.labelSize, true)));
  }
}

/** The names of the categories, those down the left unless another panel has them. */
export function drawCategories({ plot, out, style, namesRoom }: PanelFrame, panel: FigurePanel, withSide: boolean): void {
  const { lineHeight } = style;
  const side = sideAxis(panel);
  if (side && withSide) {
    const extent = plot.height / Math.max(1, side.categories.length);
    sideTexts(side, namesRoom, style).forEach((lines, index) => {
      const center = plot.y + (index + 0.5) * extent;
      lines.forEach((line, at) => out.shapes.push(text(plot.x - style.gap, center + baseline(style.labelSize) + (at - (lines.length - 1) / 2) * (lineHeight - 1), line, "end", "muted", style.labelSize)));
    });
  }
  const foot = footAxis(panel);
  if (foot) {
    const places = categoryPlaces(panel, foot, plot.width, style);
    const texts = footTexts(foot, places.extent, style);
    texts.lines.forEach((lines, index) => {
      lines.forEach((line, at) => out.shapes.push(text(plot.x + places.at(index), plot.y + plot.height + lineHeight * (at + 1) + 1, line, "middle", "muted", texts.size)));
    });
  }
}

/** The values along the bottom of a panel whose places are values, with a grid line each on choice. */
export function drawBottomValues({ plot, out, style }: PanelFrame, scale: ValueScale, grid = false): void {
  const bottom = plot.y + plot.height;
  for (const tick of scale.ticks) {
    const x = plot.x + scale.at(tick.value) * plot.width;
    if (grid) {
      out.shapes.push(segment(x, plot.y, x, bottom, "grid", 1));
    }
    out.shapes.push(segment(x, bottom, x, bottom + 4, "axis", 1));
    out.shapes.push(text(x, bottom + style.lineHeight + 3, tick.text, "middle", "muted", style.tickSize));
  }
}

/** The title under a vertical panel, at the end of the `room` under its plot. */
export function drawBottomTitle({ plot, out, style }: PanelFrame, panel: FigurePanel, room: number): void {
  const title = bottomTitle(panel);
  if (!isHorizontal(panel) && title) {
    out.shapes.push(text(plot.x + plot.width / 2, plot.y + plot.height + room - 4, title, "middle", "text", style.labelSize));
  }
}

import { drawBars } from "./drawBars";
import { BAND_OPACITY, drawLines } from "./drawLines";
import { cellOpacity, drawMap } from "./drawMap";
import { drawScatter } from "./drawScatter";
import { drawViolins } from "./drawViolins";
import { bottomScale, drawBottomTitle, drawCategories, drawValueAxis, isHorizontal, NAMES_SHARE, outerMargins, panelValues, plotHeight, sideAxis, sideMargins, valueAxis, type PanelFrame } from "./figureAxes";
import { valueScale, type ValueScale } from "./figureScale";
import { baseline, markerPath, rectangle, segment, seriesColor, text, type Box, type Drawing, type FigureScene, type Plot } from "./figureScene";
import { SCREEN_STYLE, type FigureStyle } from "./figureStyle";
import type { Figure, FigurePanel, FigureSeries } from "./figureTypes";
import { textWidth, wrapText } from "./textMetrics";

/** The share of a figure the names take at most that the panels beside each other have in common. */
const SHARED_NAMES_SHARE = 0.32;
/** The most values along the bottom of a wide plot, about. */
const MAX_TICKS = 8;
/** The swatches of the key to the color of a map. */
const KEY_STEPS = 6;
const KEY_SWATCH = { width: 16, height: 10 };

type LegendMark = "violin" | "block" | "dot" | "line" | "band";

/** How the marks of a figure look in its legend. */
function legendMark(figure: Figure): LegendMark {
  const every = (test: (panel: FigurePanel) => boolean) => figure.panels.every(test);
  if (every((panel) => panel.kind === "violin")) {
    return "violin";
  }
  if (every((panel) => panel.kind === "scatter")) {
    return "dot";
  }
  if (every((panel) => panel.kind === "bar" || (panel.kind === "line" && panel.stacked === true))) {
    return "block";
  }
  return figure.panels.some((panel) => panel.kind === "line" && (panel.bands?.length ?? 0) > 0) ? "band" : "line";
}

function drawLegendMark(mark: LegendMark, series: FigureSeries, x: number, y: number, out: Drawing): void {
  const color = seriesColor(series);
  const block = rectangle({ x: x + 4, y: y - 5, width: 12, height: 10 });
  switch (mark) {
    case "violin":
      out.shapes.push({ kind: "path", commands: block, fill: color, fillOpacity: 0.35, stroke: color, strokeWidth: 1.25 });
      break;
    case "block":
      out.shapes.push({ kind: "path", commands: block, fill: color });
      break;
    case "dot":
      out.shapes.push({ kind: "path", commands: markerPath(series.slot, x + 10, y), fill: color });
      break;
    case "band":
      out.shapes.push({ kind: "path", commands: rectangle({ x: x + 1, y: y - 5, width: 18, height: 10 }), fill: color, fillOpacity: BAND_OPACITY });
      out.shapes.push(segment(x, y, x + 20, y, color, 2));
      out.shapes.push({ kind: "path", commands: markerPath(series.slot, x + 10, y), fill: color, stroke: "surface", strokeWidth: 1.5 });
      break;
    case "line":
      out.shapes.push(segment(x, y, x + 20, y, color, 2));
      out.shapes.push({ kind: "path", commands: markerPath(series.slot, x + 10, y), fill: color, stroke: "surface", strokeWidth: 1.5 });
  }
}

/** The legend of a figure of two series or more, or of a state, in as many rows as its width needs; its height. */
function drawLegend(figure: Figure, width: number, style: FigureStyle, out: Drawing): number {
  if (figure.series.length < 2 && !figure.series[0]?.state) {
    return 0;
  }
  const mark = legendMark(figure);
  let x = 4;
  let y = 8;
  for (const series of figure.series) {
    const size = 24 + textWidth(series.name, style.labelSize, style.typeface) + 16;
    if (x > 4 && x + size > width) {
      x = 4;
      y += style.lineHeight + 4;
    }
    drawLegendMark(mark, series, x, y, out);
    out.shapes.push(text(x + 26, y + baseline(style.labelSize), series.name, "start", "text", style.labelSize));
    x += size;
  }
  return y + style.belowLegend;
}

/** The key to the color of a map: what it stands for, and the values of its ends; its height. */
function drawColorKey(figure: Figure, scale: ValueScale, label: string, width: number, style: FigureStyle, out: Drawing): number {
  const { tickSize, labelSize, typeface, lineHeight } = style;
  const [low, high] = [scale.ticks[0]?.text ?? "", scale.ticks.at(-1)?.text ?? ""];
  const name = textWidth(label, labelSize, typeface) + 12;
  const key = textWidth(low, tickSize, typeface) + KEY_STEPS * KEY_SWATCH.width + textWidth(high, tickSize, typeface) + 12;
  const beside = 4 + name + key <= width;
  const lines = beside ? [label] : wrapText(label, width - 8, labelSize, typeface);
  lines.forEach((line, at) => out.shapes.push(text(4, 8 + at * lineHeight + baseline(labelSize), line, "start", "text", labelSize)));
  const row = beside ? 8 : 12 + lines.length * lineHeight;
  let x = beside ? 4 + name : 4;
  out.shapes.push(text(x, row + baseline(tickSize), low, "start", "muted", tickSize));
  x += textWidth(low, tickSize, typeface) + 6;
  for (let step = 0; step < KEY_STEPS; step += 1) {
    const value = scale.min + ((scale.max - scale.min) * step) / (KEY_STEPS - 1);
    out.shapes.push({ kind: "path", commands: rectangle({ x, y: row - KEY_SWATCH.height / 2, ...KEY_SWATCH }), fill: seriesColor(figure.series[0]), fillOpacity: cellOpacity(value, scale) });
    x += KEY_SWATCH.width;
  }
  out.shapes.push(text(x + 6, row + baseline(tickSize), high, "start", "muted", tickSize));
  return row + style.belowLegend;
}

function drawMarks(frame: PanelFrame, panel: FigurePanel): void {
  switch (panel.kind) {
    case "line":
      drawLines(frame, panel);
      break;
    case "bar":
      drawBars(frame, panel);
      break;
    case "violin":
      drawViolins(frame, panel);
      break;
    case "scatter":
      drawScatter(frame, panel);
      break;
    case "map":
      drawMap(frame, panel);
  }
}

/** Whether all panels have the same names down their left. */
function haveSameNames(panels: readonly FigurePanel[]): boolean {
  const names = panels.map((panel) => JSON.stringify(sideAxis(panel)));
  return names[0] !== "null" && names.every((of) => of === names[0]);
}

/** The width a figure is drawn at where there is room for `width`: more when the grid that was chosen for its panels needs it. */
export function figureWidth(figure: Figure, width: number, style: FigureStyle = SCREEN_STYLE): number {
  if (figure.grid === undefined) {
    return width;
  }
  const columns = Math.min(figure.grid, figure.panels.length);
  const panels = columns * style.minPanelWidth + (columns - 1) * style.panelGap;
  return Math.max(width, Math.ceil(columns > 1 && haveSameNames(figure.panels) ? panels / (1 - SHARED_NAMES_SHARE) : panels));
}

/** The figure's drawing at a width, or at the least one of its grid. Its height follows from what it shows. Its panels share their value scale, so they can be compared. */
export function layoutFigure(figure: Figure, room: number, style: FigureStyle = SCREEN_STYLE): FigureScene {
  const { panelGap, panelRowGap, lineHeight } = style;
  const out: Drawing = { shapes: [], hits: [] };
  const plots: Plot[] = [];
  const width = figureWidth(figure, room, style);
  const fitting = Math.min(figure.columns ?? 1, Math.floor((width + panelGap) / (style.minPanelWidth + panelGap)));
  const columns = Math.max(1, Math.min(figure.grid ?? fitting, figure.panels.length));
  const panelWidth = (width - panelGap * (columns - 1)) / columns;
  // What panels beside each other have in common is drawn once, left of the first: their names, and in the paper's style their values
  const sharedNames = columns > 1 && haveSameNames(figure.panels);
  const shared = sharedNames || (style.sharedAxis && columns > 1 && figure.panels.every((panel) => sideAxis(panel) === null));
  const namesRoom = sharedNames ? width * SHARED_NAMES_SHARE : panelWidth * NAMES_SHARE;
  const sharedValues = (figure.scaledWith ?? figure.panels).flatMap(panelValues);
  const scales = figure.panels.map((panel) => valueScale(sharedValues, valueAxis(panel), isHorizontal(panel) ? Math.min(MAX_TICKS, Math.max(3, Math.floor(panelWidth / 110))) : 5));
  const first = figure.panels[0];
  const legend = first?.kind === "map" ? drawColorKey(figure, scales[0]!, first.value.label, width, style, out) : drawLegend(figure, width, style, out);
  const heights = figure.panels.map((panel) => plotHeight(figure, panel, panelWidth, namesRoom, style));
  const sides = figure.panels.map((panel, index) => sideMargins(panel, panelWidth, heights[index]!, scales[index]!, namesRoom, style));
  const left = Math.max(...sides.map((entry) => entry.left));
  const right = Math.max(...sides.map((entry) => entry.right));
  // With what they share left of the first one, the plots begin where the one before them ends; the values along their bottoms reach over both ends
  const firstValue = sharedNames && first?.kind !== "map" ? textWidth(scales[0]!.ticks[0]?.text ?? "", style.tickSize, style.typeface) / 2 + style.gap : 0;
  const between = sharedNames ? Math.max(panelGap, right + firstValue) : panelGap;
  const plotWidth = Math.max(20, shared ? (width - left - right - between * (columns - 1)) / columns : panelWidth - left - right);
  const pitch = shared ? plotWidth + between : panelWidth + panelGap;
  const titles = figure.panels.map((panel) => (panel.title ? wrapText(panel.title, shared ? plotWidth : panelWidth - 8, style.titleSize, style.typeface) : []));
  const outer = figure.panels.map((panel, index) => outerMargins(panel, plotWidth, titles[index]!, !shared, style));
  const top = Math.max(...outer.map((entry) => entry.top));
  const bottom = Math.max(...outer.map((entry) => entry.bottom));
  let y = legend;
  for (let start = 0; start < figure.panels.length; start += columns) {
    const panels = figure.panels.slice(start, start + columns);
    const height = Math.max(...heights.slice(start, start + columns));
    panels.forEach((panel, column) => {
      const plot: Box = { x: column * pitch + left, y: y + top, width: plotWidth, height };
      const frame: PanelFrame = { figure, style, plot, scale: scales[start + column]!, namesRoom, out };
      titles[start + column]!.forEach((line, at) => out.shapes.push(text(shared ? plot.x : plot.x - left + 4, y + lineHeight * (at + 1) - 1, line, "start", "text", style.titleSize)));
      if (panel.kind !== "map") {
        drawValueAxis(frame, panel, !shared || column === 0);
      }
      drawCategories(frame, panel, !shared || column === 0);
      drawBottomTitle(frame, panel, bottom);
      drawMarks(frame, panel);
      plots.push({ box: plot, x: bottomScale(panel, plot.width) });
    });
    y += top + height + bottom + panelRowGap;
  }
  return { width, height: Math.ceil(y - panelRowGap + 2), shapes: out.shapes, hits: out.hits, plots };
}

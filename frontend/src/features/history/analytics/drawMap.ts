import type { PanelFrame } from "./figureAxes";
import { formatValue, type ValueScale } from "./figureScale";
import { baseline, rectangle, segment, seriesColor, text } from "./figureScene";
import type { FigureStyle } from "./figureStyle";
import type { MapBand, MapCell, MapPanel, ValueFormat } from "./figureTypes";
import { textWidth } from "./textMetrics";

/** The weakest color of a cell, and the steps from it to the full one. */
const LOWEST = 0.08;
const STEPS = 23;
/** From this strength on a cell is read against the near black of both modes. */
const INK_FROM = 0.85;
/** Columns narrower than this have no gap between them, and neighbors of one value are drawn as one. */
const NARROW = 6;

/** The strength of the color of a value. */
export function cellOpacity(value: number, scale: ValueScale): number {
  const at = Math.min(1, Math.max(0, scale.at(value)));
  return Number((LOWEST + (Math.round(at * STEPS) / STEPS) * (1 - LOWEST)).toFixed(2));
}

function columnCount(panel: MapPanel): number {
  return "categories" in panel.columns ? panel.columns.categories.length : panel.columns.bands.reduce((sum, band) => sum + band.columns, 0);
}

/** A value as short as a cell needs it. */
export function cellText(value: number, format: ValueFormat): string {
  if (format !== "percent") {
    return formatValue(value, format);
  }
  return value > 0 && value < 0.005 ? "<1%" : `${Math.round(value * 100)}%`;
}

/** The size at which the values of all cells fit into them; null when none does. */
function valueSize(panel: MapPanel, width: number, style: FigureStyle): number | null {
  if (!("categories" in panel.columns)) {
    return null;
  }
  const widest = Math.max(1, ...panel.cells.map((cell) => (cell.value === null ? 0 : textWidth(cellText(cell.value, panel.value.format), style.tickSize, style.typeface))));
  const size = Math.min(style.tickSize, (style.tickSize * (width - 6)) / widest);
  return size >= style.minLabelSize ? size : null;
}

/** The cells of a row with as many columns as each is drawn over. */
function runsOf(cells: readonly MapCell[], narrow: boolean): { first: MapCell; columns: number }[] {
  const runs: { first: MapCell; columns: number }[] = [];
  for (const cell of cells) {
    const last = runs.at(-1);
    if (narrow && last && last.first.value === cell.value && last.first.column + last.columns === cell.column) {
      last.columns += 1;
    } else {
      runs.push({ first: cell, columns: 1 });
    }
  }
  return runs;
}

/** The line between two bands of columns, and the names of those with room for it. */
function drawBands({ plot, out, style }: PanelFrame, bands: readonly MapBand[], width: number): void {
  let column = 0;
  let free = plot.x;
  bands.forEach((band, index) => {
    const left = plot.x + column * width;
    if (index > 0) {
      out.shapes.push(segment(left, plot.y - 2, left, plot.y + plot.height + 4, "axis", 1));
    }
    const half = textWidth(band.label, style.labelSize, style.typeface) / 2;
    const center = Math.min(Math.max(left + (band.columns * width) / 2, plot.x + half), plot.x + plot.width - half);
    if (center - half >= free) {
      out.shapes.push(text(center, plot.y + plot.height + style.lineHeight + 1, band.label, "middle", "muted", style.labelSize));
      free = center + half + style.gap;
    }
    column += band.columns;
  });
}

export function drawMap(frame: PanelFrame, panel: MapPanel): void {
  const { figure, plot, scale, out, style } = frame;
  const width = plot.width / Math.max(1, columnCount(panel));
  const height = plot.height / Math.max(1, panel.rows.categories.length);
  const narrow = width < NARROW;
  const gap = narrow ? 0 : 2;
  const color = seriesColor(figure.series[0]);
  const size = valueSize(panel, width, style);
  panel.rows.categories.forEach((name, row) => {
    const cells = panel.cells.filter((cell) => cell.row === row && cell.value !== null).sort((a, b) => a.column - b.column);
    const y = plot.y + row * height;
    for (const { first, columns } of runsOf(cells, narrow)) {
      out.shapes.push({ kind: "path", commands: rectangle({ x: plot.x + first.column * width + gap / 2, y: y + 1, width: columns * width - gap, height: height - 2 }), fill: color, fillOpacity: cellOpacity(first.value!, scale) });
    }
    for (const cell of cells) {
      const x = plot.x + cell.column * width;
      const value = cell.value!;
      if (size !== null) {
        out.shapes.push(text(x + width / 2, y + height / 2 + baseline(size), cellText(value, panel.value.format), "middle", cellOpacity(value, scale) >= INK_FROM ? "ink" : "text", size));
      }
      const shown = formatValue(value, panel.value.format);
      out.hits.push({
        x,
        y,
        width,
        height,
        anchorX: x + width / 2,
        anchorY: y + height / 2,
        title: panel.title ? `${panel.title}: ${name}` : name,
        rows: [{ series: null, label: cell.name ?? ("categories" in panel.columns ? (panel.columns.categories[cell.column] ?? "") : ""), value: cell.detail ? `${shown} (${cell.detail})` : shown }],
      });
    }
  });
  if ("bands" in panel.columns) {
    drawBands(frame, panel.columns.bands, width);
  }
}

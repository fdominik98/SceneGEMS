import { BAR_END_GAP, bottomScale, drawBottomValues, type PanelFrame } from "./figureAxes";
import { formatValue } from "./figureScale";
import { baseline, rectangle, roundedBar, seriesColor, text, type Box, type Hit, type HitRow } from "./figureScene";
import type { BarPanel, LinePoint } from "./figureTypes";
import { textWidth } from "./textMetrics";

/** The thickest lying bar, and the room it leaves of its row. */
const MAX_BAR = 20;
const ROW_ROOM = 6;
/** Between the parts of a bar, and between standing bars. */
const GAP = 1.5;

/** A part of a bar, from and to so many pixels from its axis. */
interface Part {
  series: number;
  point: LinePoint;
  from: number;
  to: number;
}

/** A bar whose parts stand on each other, with their labels where they fit. */
function drawBar({ figure, out, style }: PanelFrame, parts: readonly Part[], box: (from: number, to: number) => Box, end: "top" | "right"): void {
  parts.forEach(({ series, point, from, to }, index) => {
    const gap = index > 0 && to - from > GAP * 2 ? GAP : 0;
    const part = box(from + gap, Math.max(to, from + 0.75));
    out.shapes.push({ kind: "path", commands: index === parts.length - 1 ? roundedBar(part, end) : rectangle(part), fill: seriesColor(figure.series[series]) });
    const { label } = point;
    // A gray is light in light mode and dark in dark mode, as the text is not; every other color is read against near black
    const ink = figure.series[series]?.neutral === undefined ? "ink" : "text";
    if (label && part.width >= textWidth(label, style.tickSize, style.typeface) + 8 && part.height >= style.tickSize + 2) {
      out.shapes.push(text(part.x + part.width / 2, part.y + part.height / 2 + baseline(style.tickSize), label, "middle", ink, style.tickSize));
    }
  });
}

export function drawBars(frame: PanelFrame, panel: BarPanel): void {
  const { figure, plot, scale, out, style } = frame;
  const { x: axis } = panel;
  const xScale = bottomScale(panel, plot.width);
  if (xScale) {
    drawBottomValues(frame, xScale);
  }
  const bars = panel.bars.map((bar) => ({ series: bar.series, points: new Map(bar.points.map((point) => [point.x, point])) }));
  const places = [...new Set(panel.bars.flatMap((bar) => bar.points.map((point) => point.x)))].sort((a, b) => a - b);
  const length = axis.kind === "category" ? plot.width : plot.height;
  // A standing bar is listed from its top down, as it is drawn
  const listed = axis.kind === "category" ? bars : [...bars].reverse();

  /** Draws the bar of a category, and says where the pointer hits it. */
  const drawLying = (x: number, parts: readonly Part[], names: readonly string[]): Omit<Hit, "rows"> => {
    const extent = plot.height / Math.max(1, names.length);
    const center = plot.y + (x + 0.5) * extent;
    const thick = Math.min(MAX_BAR, extent - ROW_ROOM);
    drawBar(frame, parts, (from, to) => ({ x: plot.x + from, y: center - thick / 2, width: to - from, height: thick }), "right");
    const reach = parts.at(-1)?.to ?? 0;
    const written = panel.ends?.[x];
    if (written) {
      out.shapes.push(text(plot.x + reach + BAR_END_GAP, center + baseline(style.tickSize), written, "start", "text", style.tickSize));
    }
    return { x: plot.x, y: center - extent / 2, width: plot.width, height: extent, anchorX: plot.x + reach / 2, anchorY: center, title: names[x] ?? "" };
  };

  /** The same of an interval of the axis. */
  const drawStanding = (x: number, parts: readonly Part[], interval: number, name: (value: number) => string): Omit<Hit, "rows"> => {
    const left = plot.x + xScale!.at(x) * plot.width;
    const width = plot.x + xScale!.at(x + interval) * plot.width - left;
    const gap = width > GAP * 3 ? GAP : 0;
    const bottom = plot.y + plot.height;
    drawBar(frame, parts, (from, to) => ({ x: left + gap / 2, y: bottom - to, width: width - gap, height: to - from }), "top");
    return { x: left, y: plot.y, width, height: plot.height, anchorX: left + width / 2, anchorY: plot.y + plot.height / 2, title: `${name(x)} to ${name(x + interval)}` };
  };

  for (const x of places) {
    let sum = 0;
    const parts = bars.flatMap(({ series, points }): Part[] => {
      const point = points.get(x);
      if (!point || point.y === null || point.y <= 0) {
        return [];
      }
      const from = scale.at(sum) * length;
      sum += point.y;
      return [{ series, point, from, to: scale.at(sum) * length }];
    });
    const hit = axis.kind === "category" ? drawLying(x, parts, axis.categories) : drawStanding(x, parts, axis.interval, (value) => formatValue(value, axis.format));
    const rows = listed.flatMap(({ series, points }): HitRow[] => {
      const point = points.get(x);
      if (!point || point.y === null || (point.y === 0 && figure.series.length > 1)) {
        return [];
      }
      const value = formatValue(point.y, panel.y.format);
      return [{ series, label: figure.series[series]?.name ?? "", value: point.detail ? `${value} (${point.detail})` : value }];
    });
    if (rows.length > 0) {
      out.hits.push({ ...hit, title: panel.title ? `${panel.title}: ${hit.title}` : hit.title, rows });
    }
  }
}

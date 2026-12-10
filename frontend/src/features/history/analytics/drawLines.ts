import { bottomScale, categoryPlaces, drawBottomValues, isHorizontal, type PanelFrame } from "./figureAxes";
import { formatValue } from "./figureScale";
import { markerPath, polygon, seriesColor, type Box, type HitRow, type PathCommand } from "./figureScene";
import type { LinePanel } from "./figureTypes";

/** A line with more points than this has no markers. */
const MAX_MARKERS = 24;
const AREA_OPACITY = 0.45;
/** Paler than an area: bands of several series lie over each other. */
export const BAND_OPACITY = 0.2;

type Place = [number, number];

/** The corners of a line through the places, with a step before each when a value holds until the next. */
function corners(places: readonly Place[], stepped: boolean): Place[] {
  return places.flatMap((at, index): Place[] => (stepped && index > 0 ? [[at[0], places[index - 1]![1]], at] : [at]));
}

/** The areas of lines that stand on each other, each with its upper edge as a line. */
function drawAreas({ figure, out }: PanelFrame, panel: LinePanel, place: (x: number, y: number) => Place): void {
  const below = new Map<number, number>();
  for (const line of panel.lines) {
    const color = seriesColor(figure.series[line.series]);
    const lower = line.points.map((point) => place(point.x, below.get(point.x) ?? 0));
    const upper = line.points.map((point) => {
      const top = (below.get(point.x) ?? 0) + (point.y ?? 0);
      below.set(point.x, top);
      return place(point.x, top);
    });
    if (upper.length < 2) {
      continue;
    }
    const edge = corners(upper, panel.stepped === true);
    out.shapes.push({ kind: "path", commands: polygon([...edge, ...corners(lower, panel.stepped === true).reverse()]), fill: color, fillOpacity: AREA_OPACITY });
    out.shapes.push({ kind: "path", commands: edge.map(([x, y], index): PathCommand => [index === 0 ? "M" : "L", x, y]), stroke: color, strokeWidth: 1.5 });
  }
}

/** The bands of a panel under its lines: an area from each band's low to its high values, broken where a value cannot be drawn. */
function drawBands({ figure, out }: PanelFrame, panel: LinePanel, place: (x: number, y: number) => Place): void {
  const drawable = (y: number) => Number.isFinite(y) && (!panel.y.log || y > 0);
  for (const band of panel.bands ?? []) {
    const color = seriesColor(figure.series[band.series]);
    const pieces: (typeof band.points)[] = [[]];
    for (const point of band.points) {
      if (drawable(point.low) && drawable(point.high)) {
        pieces.at(-1)!.push(point);
      } else if (pieces.at(-1)!.length > 0) {
        pieces.push([]);
      }
    }
    for (const piece of pieces.filter((points) => points.length > 1)) {
      const upper = piece.map((point) => place(point.x, point.high));
      const lower = piece.map((point) => place(point.x, point.low));
      out.shapes.push({ kind: "path", commands: polygon([...corners(upper, panel.stepped === true), ...corners(lower, panel.stepped === true).reverse()]), fill: color, fillOpacity: BAND_OPACITY });
    }
  }
}

function drawPlainLines({ figure, out }: PanelFrame, panel: LinePanel, place: (x: number, y: number) => Place): void {
  const drawable = (y: number | null): y is number => y !== null && Number.isFinite(y) && (!panel.y.log || y > 0);
  for (const line of panel.lines) {
    const commands: PathCommand[] = [];
    let previous: Place | null = null;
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
      out.shapes.push({ kind: "path", commands, stroke: seriesColor(figure.series[line.series]), strokeWidth: 2 });
    }
  }
  for (const line of panel.lines) {
    const series = figure.series[line.series];
    // A value next to none on both sides is on no line: its marker is all there is of it
    const everyPoint = line.points.length <= MAX_MARKERS;
    line.points.forEach((point, index) => {
      const alone = !drawable(line.points[index - 1]?.y ?? null) && !drawable(line.points[index + 1]?.y ?? null);
      if (drawable(point.y) && (everyPoint || alone)) {
        out.shapes.push({ kind: "path", commands: markerPath(series?.slot ?? 0, ...place(point.x, point.y)), fill: seriesColor(series), stroke: "surface", strokeWidth: 1.5 });
      }
    });
  }
}

export function drawLines(frame: PanelFrame, panel: LinePanel): void {
  const { figure, plot, scale, out, style } = frame;
  const horizontal = isHorizontal(panel);
  const length = horizontal ? plot.height : plot.width;
  const categories = panel.x.kind === "category" ? categoryPlaces(panel, panel.x, length, style) : null;
  const xScale = bottomScale(panel, plot.width);
  if (xScale) {
    drawBottomValues(frame, xScale);
  }
  const along = (x: number) => (xScale ? xScale.at(x) : (categories?.at(x) ?? 0) / length);
  const place = (x: number, y: number): Place =>
    horizontal ? [plot.x + scale.at(y) * plot.width, plot.y + along(x) * plot.height] : [plot.x + along(x) * plot.width, plot.y + (1 - scale.at(y)) * plot.height];
  if (panel.stacked) {
    drawAreas(frame, panel, place);
  } else {
    drawBands(frame, panel, place);
    drawPlainLines(frame, panel, place);
  }

  const places = [...new Set(panel.lines.flatMap((line) => line.points.map((point) => point.x)))].sort((a, b) => a - b);
  const byLine = panel.lines.map((line) => ({ series: line.series, points: new Map(line.points.map((point) => [point.x, point])) }));
  // The tooltip lists areas as they are above each other
  const listed = panel.stacked ? [...byLine].reverse() : byLine;
  places.forEach((x, index) => {
    const before = index === 0 ? 0 : (along(x) + along(places[index - 1]!)) / 2;
    const after = index === places.length - 1 ? 1 : (along(x) + along(places[index + 1]!)) / 2;
    const rows = listed.flatMap(({ series, points }): HitRow[] => {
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

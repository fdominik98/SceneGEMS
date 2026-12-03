import { categoryPlaces, isHorizontal, violinLane, violinSeries, type PanelFrame } from "./figureAxes";
import { formatValue } from "./figureScale";
import { circle, polygon, seriesColor, type Box } from "./figureScene";
import type { ViolinPanel } from "./figureTypes";
import { densityOf, summarize } from "./statistics";

/** Values fewer than this are drawn one by one: a density of so few would be made up. */
export const MIN_VIOLIN_VALUES = 5;

export function drawViolins(frame: PanelFrame, panel: ViolinPanel): void {
  const { figure, plot, scale, out, style } = frame;
  const horizontal = isHorizontal(panel);
  const places = categoryPlaces(panel, panel.x, horizontal ? plot.height : plot.width, style);
  const used = violinSeries(panel);
  const lane = violinLane(panel, places.extent, style);
  const half = lane * 0.45;
  const place = (across: number, value: number): [number, number] => (horizontal ? [plot.x + scale.at(value) * plot.width, across] : [across, plot.y + (1 - scale.at(value)) * plot.height]);

  for (const group of panel.groups) {
    const values = group.values.filter((value) => Number.isFinite(value) && (!panel.y.log || value > 0));
    const summary = summarize(values);
    if (summary === null) {
      continue;
    }
    const color = seriesColor(figure.series[group.series]);
    const center = (horizontal ? plot.y : plot.x) + places.at(group.category) + (used.indexOf(group.series) - (used.length - 1) / 2) * lane;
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

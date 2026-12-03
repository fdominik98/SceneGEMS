import { bottomScale, drawBottomValues, type PanelFrame } from "./figureAxes";
import { formatValue } from "./figureScale";
import { markerPath, seriesColor } from "./figureScene";
import type { ScatterPanel } from "./figureTypes";

const RADIUS = 3;
/** Half the side of the square around a dot that the pointer can hit. */
const REACH = 7;

/** A dot per point, light where there is one and dense where there are many. */
export function drawScatter(frame: PanelFrame, panel: ScatterPanel): void {
  const { figure, plot, scale, out } = frame;
  const xScale = bottomScale(panel, plot.width)!;
  drawBottomValues(frame, xScale, true);
  for (const point of panel.points) {
    if ((panel.x.log && point.x <= 0) || (panel.y.log && point.y <= 0)) {
      continue;
    }
    const series = figure.series[point.series];
    const x = plot.x + xScale.at(point.x) * plot.width;
    const y = plot.y + (1 - scale.at(point.y)) * plot.height;
    out.shapes.push({ kind: "path", commands: markerPath(series?.slot ?? 0, x, y, RADIUS), fill: seriesColor(series), fillOpacity: 0.6 });
    out.hits.push({
      x: x - REACH,
      y: y - REACH,
      width: REACH * 2,
      height: REACH * 2,
      anchorX: x,
      anchorY: y,
      title: panel.title ? `${panel.title}: ${point.name}` : point.name,
      rows: [
        ...(figure.series.length > 1 ? [{ series: point.series, label: series?.name ?? "", value: "" }] : []),
        { series: null, label: panel.x.label, value: formatValue(point.x, panel.x.format) },
        { series: null, label: panel.y.label, value: formatValue(point.y, panel.y.format) },
      ],
    });
  }
}

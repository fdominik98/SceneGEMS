import { formatValue } from "./figureScale";
import type { Figure } from "./figureTypes";
import { summarize } from "./statistics";

export interface FigureTable {
  columns: string[];
  rows: string[][];
}

const VIOLIN_COLUMNS = ["Values", "Lowest", "First quartile", "Median", "Third quartile", "Highest", "Mean"];

/**
 * The numbers behind a figure as a table: a row per category or place on the axis with a column per series for lines, a
 * row per violin with its quartiles for violins. A column without anything to tell apart is left out.
 */
export function figureTable(figure: Figure): FigureTable {
  const panelColumn = figure.panels.some((panel) => panel.title) ? [""] : [];
  const panelCell = (title: string | undefined) => (panelColumn.length > 0 ? [title ?? ""] : []);
  if (figure.panels.every((panel) => panel.kind === "violin")) {
    const seriesColumn = figure.series.length > 1 ? ["Series"] : [];
    return {
      columns: [...panelColumn, figure.panels[0]?.kind === "violin" ? (figure.panels[0].x.label ?? "Group") : "Group", ...seriesColumn, ...VIOLIN_COLUMNS],
      rows: figure.panels.flatMap((panel) =>
        panel.kind !== "violin"
          ? []
          : panel.groups.flatMap((group) => {
              const summary = summarize(group.values.filter((value) => !panel.y.log || value > 0));
              if (summary === null) {
                return [];
              }
              const value = (at: number) => formatValue(at, panel.y.format);
              return [
                [
                  ...panelCell(panel.title),
                  panel.x.categories[group.category] ?? "",
                  ...(seriesColumn.length > 0 ? [figure.series[group.series]?.name ?? ""] : []),
                  String(summary.n),
                  value(summary.min),
                  value(summary.q1),
                  value(summary.median),
                  value(summary.q3),
                  value(summary.max),
                  value(summary.mean),
                ],
              ];
            })
      ),
    };
  }
  const first = figure.panels[0];
  const axisName = first?.kind === "line" ? (first.x.label ?? "") : "";
  return {
    columns: [...panelColumn, axisName, ...figure.series.map((series) => series.name)],
    rows: figure.panels.flatMap((panel) => {
      if (panel.kind !== "line") {
        return [];
      }
      const { x: axis } = panel;
      const byLine = new Map(panel.lines.map((line) => [line.series, new Map(line.points.map((point) => [point.x, point]))]));
      const places = [...new Set(panel.lines.flatMap((line) => line.points.map((point) => point.x)))].sort((a, b) => a - b);
      return places.map((x) => [
        ...panelCell(panel.title),
        axis.kind === "category" ? (axis.categories[x] ?? "") : formatValue(x, axis.format),
        ...figure.series.map((_, index) => {
          const point = byLine.get(index)?.get(x);
          if (!point || point.y === null) {
            return "";
          }
          const value = formatValue(point.y, panel.y.format);
          return point.detail ? `${value} (${point.detail})` : value;
        }),
      ]);
    }),
  };
}

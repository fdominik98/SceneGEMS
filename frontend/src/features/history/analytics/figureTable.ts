import { formatValue } from "./figureScale";
import type { BarPanel, Figure, FigurePanel, LinePanel, MapPanel, ScatterPanel, ViolinPanel } from "./figureTypes";
import { summarize } from "./statistics";

export interface FigureTable {
  columns: string[];
  rows: string[][];
}

const VIOLIN_COLUMNS = ["Values", "Lowest", "First quartile", "Median", "Third quartile", "Highest", "Mean"];

function withDetail(value: string, detail: string | undefined): string {
  return detail ? `${value} (${detail})` : value;
}

/** The numbers of a figure before the name of their panel. */
interface PanelRows {
  columns: string[];
  rows: (panel: FigurePanel) => string[][];
}

/** A row per violin with its quartiles. */
function violinRows(figure: Figure, first: ViolinPanel): PanelRows {
  const named = figure.series.length > 1;
  return {
    columns: [first.x.label ?? "Group", ...(named ? ["Series"] : []), ...VIOLIN_COLUMNS],
    rows: (panel) =>
      (panel as ViolinPanel).groups.flatMap((group) => {
        const { x, y } = panel as ViolinPanel;
        const summary = summarize(group.values.filter((value) => !y.log || value > 0));
        if (summary === null) {
          return [];
        }
        const value = (at: number) => formatValue(at, y.format);
        return [
          [
            x.categories[group.category] ?? "",
            ...(named ? [figure.series[group.series]?.name ?? ""] : []),
            String(summary.n),
            value(summary.min),
            value(summary.q1),
            value(summary.median),
            value(summary.q3),
            value(summary.max),
            value(summary.mean),
          ],
        ];
      }),
  };
}

/** A row per category or place on the axis, with a column per series. */
function placeRows(figure: Figure, first: LinePanel | BarPanel): PanelRows {
  return {
    columns: [first.x.label ?? "", ...figure.series.map((series) => series.name)],
    rows: (panel) => {
      const { x: axis, y } = panel as LinePanel | BarPanel;
      const lines = panel.kind === "bar" ? panel.bars : (panel as LinePanel).lines;
      const byLine = new Map(lines.map((line) => [line.series, new Map(line.points.map((point) => [point.x, point]))]));
      const places = [...new Set(lines.flatMap((line) => line.points.map((point) => point.x)))].sort((a, b) => a - b);
      const name = (x: number) => (axis.kind === "category" ? (axis.categories[x] ?? "") : formatValue(x, axis.format));
      return places.map((x) => [
        name(x),
        ...figure.series.map((_, index) => {
          const point = byLine.get(index)?.get(x);
          return !point || point.y === null ? "" : withDetail(formatValue(point.y, y.format), point.detail);
        }),
      ]);
    },
  };
}

/** A row per dot. */
function dotRows(figure: Figure, first: ScatterPanel): PanelRows {
  const named = figure.series.length > 1;
  return {
    columns: ["Name", ...(named ? ["Series"] : []), first.x.label, first.y.label],
    rows: (panel) => {
      const { points, x, y } = panel as ScatterPanel;
      return points.map((point) => [point.name, ...(named ? [figure.series[point.series]?.name ?? ""] : []), formatValue(point.x, x.format), formatValue(point.y, y.format)]);
    },
  };
}

/** A row per row of a map with a column per named column; a row per cell of one whose columns have no names. */
function mapRows(first: MapPanel): PanelRows {
  const label = first.rows.label ?? "";
  if (!("categories" in first.columns)) {
    return {
      columns: [label, first.columns.label ?? "Column", first.value.label],
      rows: (panel) =>
        (panel as MapPanel).cells.flatMap((cell) =>
          cell.value === null ? [] : [[(panel as MapPanel).rows.categories[cell.row] ?? "", cell.name ?? "", withDetail(formatValue(cell.value, (panel as MapPanel).value.format), cell.detail)]]
        ),
    };
  }
  const names = first.columns.categories;
  return {
    columns: [label, ...names],
    rows: (panel) => {
      const { rows, cells, value } = panel as MapPanel;
      return rows.categories.map((name, row) => [
        name,
        ...names.map((_, column) => {
          const cell = cells.find((of) => of.row === row && of.column === column);
          return !cell || cell.value === null ? "" : withDetail(formatValue(cell.value, value.format), cell.detail);
        }),
      ]);
    },
  };
}

function rowsOf(figure: Figure, first: FigurePanel): PanelRows {
  switch (first.kind) {
    case "violin":
      return violinRows(figure, first);
    case "line":
    case "bar":
      return placeRows(figure, first);
    case "scatter":
      return dotRows(figure, first);
    case "map":
      return mapRows(first);
  }
}

/** The numbers behind a figure as a table; its panels are all of the kind of the first one. A column without anything to tell apart is left out. */
export function figureTable(figure: Figure): FigureTable {
  const first = figure.panels[0];
  if (!first) {
    return { columns: [], rows: [] };
  }
  const titled = figure.panels.some((panel) => panel.title);
  const { columns, rows } = rowsOf(figure, first);
  return {
    columns: [...(titled ? [""] : []), ...columns],
    rows: figure.panels.filter((panel) => panel.kind === first.kind).flatMap((panel) => rows(panel).map((row) => [...(titled ? [panel.title ?? ""] : []), ...row])),
  };
}

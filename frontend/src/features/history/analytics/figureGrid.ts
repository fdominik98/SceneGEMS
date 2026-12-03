import { plural } from "../../campaigns/campaignFormat";
import { sideAxis } from "./figureAxes";
import type { Figure } from "./figureTypes";

/** The most panels beside each other that are offered. */
export const MAX_GRID_COLUMNS = 8;
/** The widest a panel of a chosen grid is on the page, unless it has names down its left, which are read better beside wide plots. */
const MAX_PANEL_WIDTH = 720;

export interface GridChoice {
  columns: number;
  label: string;
}

/** The grids the panels of a figure can be laid out in; none for a figure of one panel. */
export function gridChoices(figure: Figure): GridChoice[] {
  const panels = figure.panels.length;
  return panels < 2
    ? []
    : Array.from({ length: Math.min(panels, MAX_GRID_COLUMNS) }, (_, index) => {
        const columns = index + 1;
        return { columns, label: `${plural(columns, "column")}, ${plural(Math.ceil(panels / columns), "row")}` };
      });
}

/** What the choice of a figure's grid is remembered under. */
export function gridKey(figure: Figure): string {
  return figure.gridKey ?? figure.id;
}

/** The figure in the grid that was chosen for it; as many columns as it has panels when it has fewer of them by now. */
export function withGrid(figure: Figure, columns: number | undefined): Figure {
  const { length } = figure.panels;
  return columns === undefined || length < 2 ? figure : { ...figure, grid: Math.min(columns, length) };
}

function hasSideNames(figure: Figure): boolean {
  return figure.panels.some((panel) => sideAxis(panel) !== null);
}

/** Whether the files of a figure are as wide as a page rather than a column: one panel under the other needs a column alone. */
export function fillsPage(figure: Figure): boolean {
  return figure.wide === true && (figure.grid !== 1 || hasSideNames(figure));
}

/** The most room the drawing of a figure takes on the page; all there is unless a grid was chosen. */
export function pageWidth(figure: Figure): number | undefined {
  return figure.grid === undefined || hasSideNames(figure) ? undefined : figure.grid * MAX_PANEL_WIDTH;
}

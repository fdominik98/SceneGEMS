import { fillsPage } from "./figureGrid";
import { layoutFigure } from "./figureLayout";
import type { FigureScene } from "./figureScene";
import { PAPER_STYLE } from "./figureStyle";
import type { Figure } from "./figureTypes";

/** The widths of the figures for a paper in CSS pixels: one that fits a column, and one over the page. */
const COLUMN_WIDTH = 430;
const PAGE_WIDTH = 720;

/** Times New Roman where it is installed, else a font with the same widths. */
export const PAPER_FONTS = "'Times New Roman', Times, 'Liberation Serif', serif";

/** Labels a paper writes in lower case, as they are no names. */
const LOWER_CASE_LABELS = new Set(["Own ship", "Target ships", "Any vessel"]);

function paperLabel(label: string): string {
  return LOWER_CASE_LABELS.has(label) ? label.toLowerCase() : label;
}

/** A figure with its labels as a paper writes them. */
export function paperFigure(figure: Figure): Figure {
  return {
    ...figure,
    series: figure.series.map((series) => ({ ...series, name: paperLabel(series.name) })),
    panels: figure.panels.map((panel) => (panel.title === undefined ? panel : { ...panel, title: paperLabel(panel.title) })),
  };
}

/** The drawing of a figure for a paper. */
export function paperScene(figure: Figure): FigureScene {
  return layoutFigure(paperFigure(figure), fillsPage(figure) ? PAGE_WIDTH : COLUMN_WIDTH, PAPER_STYLE);
}

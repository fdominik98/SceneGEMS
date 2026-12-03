import type { FigureTypeface } from "./textMetrics";

/** How a figure is laid out: its texts and the room around them, in CSS pixels. */
export interface FigureStyle {
  typeface: FigureTypeface;
  /** The values of the axes. */
  tickSize: number;
  /** The names of categories and series and the titles of the axes. */
  labelSize: number;
  /** The titles of panels. */
  titleSize: number;
  /** The smallest text of a category between its neighbors. */
  minLabelSize: number;
  lineHeight: number;
  /** Between a plot and the texts beside it. */
  gap: number;
  /** Between the title of a vertical axis and the values beside it. */
  titleGap: number;
  /** Above a plot without a title. */
  top: number;
  /** Right of a plot, unless a text of its bottom axis reaches further; of one with its categories down the left. */
  right: number;
  rightOfHorizontal: number;
  /** Between the category names of a plot and what is under them. */
  belowCategories: number;
  /** Between the last line of a panel and the bottom of its title. */
  belowTitle: number;
  /** Below the axis of a legend's last row. */
  belowLegend: number;
  panelGap: number;
  panelRowGap: number;
  /** Panels beside each other are at least this wide. */
  minPanelWidth: number;
  /** The widest violin with the room beside it. */
  maxLane: number;
  /** The least height of a row of a plot with its categories down the left. */
  minRow: number;
  /** Between the names of two rows. */
  rowGap: number;
  /** Pulls the first and the last category to the ends of the axis: no more room there than their marks and names need. */
  trimEnds: boolean;
  /** Only the first of the panels beside each other has the value axis all of them share. */
  sharedAxis: boolean;
}

/** The page, and the files that look like it. */
export const SCREEN_STYLE: FigureStyle = {
  typeface: "sans",
  tickSize: 11,
  labelSize: 11,
  titleSize: 12,
  minLabelSize: 8,
  lineHeight: 14,
  gap: 8,
  titleGap: 8,
  top: 10,
  right: 14,
  rightOfHorizontal: 22,
  belowCategories: 8,
  belowTitle: 8,
  belowLegend: 14,
  panelGap: 16,
  panelRowGap: 12,
  minPanelWidth: 210,
  maxLane: 64,
  minRow: 32,
  rowGap: 4,
  trimEnds: false,
  sharedAxis: false,
};

/** For a paper: Times New Roman at a size that reads like the text around it at the width of a column, and little room around it. */
export const PAPER_STYLE: FigureStyle = {
  typeface: "serif",
  tickSize: 14,
  labelSize: 16,
  titleSize: 16,
  minLabelSize: 10,
  lineHeight: 17,
  gap: 6,
  titleGap: 6,
  top: 10,
  right: 3,
  rightOfHorizontal: 3,
  belowCategories: 3,
  belowTitle: 6,
  belowLegend: 12,
  panelGap: 18,
  panelRowGap: 10,
  minPanelWidth: 200,
  maxLane: 88,
  minRow: 24,
  rowGap: 6,
  trimEnds: true,
  sharedAxis: true,
};

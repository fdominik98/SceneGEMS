/**
 * What a figure of the analytics is: one or more panels of violins, lines, bars, dots or a map, described by its data.
 * `figureLayout.ts` turns it into drawing primitives, which the page (`FigureCard.tsx`) and the exports (`figureSvg.ts`,
 * `pdfWriter.ts`) draw, so a figure looks the same on the page and in a file.
 */

/** How the values of an axis are written. */
export type ValueFormat = "number" | "percent" | "seconds" | "minutes" | "hours";

export interface FigureSeries {
  name: string;
  /** Its place in the palette (0 to 7), which follows what the series is, not how many are shown. */
  slot: number;
  /** A gray in place of the slot's color, from the darkest (0) to the lightest (2): for what never was, such as tasks that did not start. */
  neutral?: 0 | 1 | 2;
  /** One of the states something can be in: the legend names it even when it is the only one that occurs. */
  state?: true;
}

export interface ValueAxis {
  label: string;
  format: ValueFormat;
  /** A log axis shows no value of zero or less. */
  log?: boolean;
  /** What the axis has to cover; by default its values (from zero, unless it is a log axis). */
  domain?: [number, number];
  /** Ends where its domain does rather than at the next round value: a stretch of time that is zoomed into. */
  exact?: boolean;
}

export interface CategoryAxis {
  label?: string;
  categories: string[];
  /** A short second line under a category, such as how many tasks it stands for. */
  notes?: (string | null)[];
}

export interface LinePoint {
  /** The index of the category, or the value on a value axis. */
  x: number;
  y: number | null;
  /** What the tooltip and the table add to the value, such as "12 of 30". */
  detail?: string;
  /** What is written in a bar that has room for it. */
  label?: string;
}

/** The points of one series. */
export interface FigureLine {
  /** Index into the figure's series. */
  series: number;
  points: LinePoint[];
}

/** A range around a line, such as the middle half of the values the line is the median of. */
export interface FigureBand {
  /** Index into the figure's series: the band has its color, paler. */
  series: number;
  points: { x: number; low: number; high: number }[];
}

export interface LinePanel {
  kind: "line";
  title?: string;
  /** Where the points are: categories, or the values of an axis such as the time. */
  x: ({ kind: "category" } & CategoryAxis) | ({ kind: "value" } & ValueAxis);
  y: ValueAxis;
  lines: FigureLine[];
  /** Drawn under the lines; a value that is not a number (NaN) breaks a band. Not for stacked lines. */
  bands?: FigureBand[];
  /** The categories down the left and the values along the bottom, for long category names. */
  horizontal?: boolean;
  /** A value holds until the next point: a count over time. */
  stepped?: boolean;
  /** The lines stand on each other, in the order of the panel, each on its filled area. Their points are at the same places. */
  stacked?: boolean;
}

/** Bars whose series stand on each other, in the order of the panel. */
export interface BarPanel {
  kind: "bar";
  title?: string;
  /** Lying bars with the categories down the left, or standing ones over the intervals of a value axis, each from its x on. */
  x: ({ kind: "category" } & CategoryAxis) | ({ kind: "value"; interval: number } & ValueAxis);
  y: ValueAxis;
  bars: FigureLine[];
  /** What is written at the end of the bar of each category. */
  ends?: (string | null)[];
}

export interface ViolinGroup {
  category: number;
  series: number;
  values: number[];
}

export interface ViolinPanel {
  kind: "violin";
  title?: string;
  x: CategoryAxis;
  y: ValueAxis;
  groups: ViolinGroup[];
  horizontal?: boolean;
}

export interface ScatterPoint {
  series: number;
  x: number;
  y: number;
  /** Names the point in its tooltip. */
  name: string;
}

export interface ScatterPanel {
  kind: "scatter";
  title?: string;
  x: ValueAxis;
  y: ValueAxis;
  points: ScatterPoint[];
}

export interface MapCell {
  row: number;
  column: number;
  /** Null for a cell nothing is known of, which stays empty. */
  value: number | null;
  detail?: string;
  /** What the tooltip calls the cell's column, when the columns have no names. */
  name?: string;
}

/** Neighboring columns of a map under one name. */
export interface MapBand {
  label: string;
  columns: number;
}

/** A value per row and column, as the strength of one color. */
export interface MapPanel {
  kind: "map";
  title?: string;
  rows: CategoryAxis;
  /** Names for the columns, or bands of columns that have no name of their own. */
  columns: { label?: string } & ({ categories: string[] } | { bands: MapBand[] });
  value: ValueAxis;
  cells: MapCell[];
}

export type FigurePanel = LinePanel | BarPanel | ViolinPanel | ScatterPanel | MapPanel;

export interface Figure {
  /** Names the figure's files: snake_case, unique among the figures. */
  id: string;
  title: string;
  /** What it shows and over what, read under the title on the page; not part of the exported figure. */
  note: string;
  /** The heading of the page the figure is under, with those before and after it of the same one. */
  section?: string;
  series: FigureSeries[];
  panels: FigurePanel[];
  /** Panels its own share their value scale with, although they are not drawn: those of the figure it is one diagram of. */
  scaledWith?: FigurePanel[];
  /** The most panels beside each other, as far as there is room for them. */
  columns?: number;
  /** The panels beside each other as they were chosen, which then make the figure as wide as they need. */
  grid?: number;
  /** Names what the choice of its grid is remembered for, when several figures share it; its id by default. */
  gridKey?: string;
  /** Takes the whole width of the page: many panels or long names. */
  wide?: boolean;
}

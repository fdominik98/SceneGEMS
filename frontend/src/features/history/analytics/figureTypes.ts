/**
 * What a figure of the analytics is: one or more panels of violins or lines, described by its data. `figureLayout.ts`
 * turns it into drawing primitives, which the page (`FigureCard.tsx`) and the exports (`figureSvg.ts`, `pdfWriter.ts`)
 * draw, so a figure looks the same on the page and in a file.
 */

/** How the values of an axis are written. */
export type ValueFormat = "number" | "percent" | "seconds" | "hours";

export interface FigureSeries {
  name: string;
  /** Its place in the palette (0 to 7), which follows what the series is, not how many are shown. */
  slot: number;
}

export interface ValueAxis {
  label: string;
  format: ValueFormat;
  /** A log axis shows no value of zero or less. */
  log?: boolean;
  /** What the axis has to cover; by default its values (from zero, unless it is a log axis). */
  domain?: [number, number];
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
}

export interface FigureLine {
  /** Index into the figure's series. */
  series: number;
  points: LinePoint[];
}

export interface LinePanel {
  kind: "line";
  title?: string;
  /** Where the points are: categories, or the values of an axis such as the time. */
  x: ({ kind: "category" } & CategoryAxis) | ({ kind: "value" } & ValueAxis);
  y: ValueAxis;
  lines: FigureLine[];
  /** The categories down the left and the values along the bottom, for long category names. */
  horizontal?: boolean;
  /** A value holds until the next point: a count over time. */
  stepped?: boolean;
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

export type FigurePanel = LinePanel | ViolinPanel;

export interface Figure {
  /** Names the figure's files: snake_case, unique among the figures. */
  id: string;
  title: string;
  /** What it shows and over what, read under the title on the page; not part of the exported figure. */
  note: string;
  series: FigureSeries[];
  panels: FigurePanel[];
  /** The most panels beside each other. */
  columns?: number;
  /** Takes the whole width of the page: many panels or long names. */
  wide?: boolean;
}

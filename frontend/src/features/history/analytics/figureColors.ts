import type { FigureColor } from "./figureScene";

/** The colors of a drawing: theme tokens on the page, a fixed light palette in the exported files. */

const PAGE_SERIES = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)", "var(--chart-6)", "var(--chart-7)", "var(--chart-8)"];

const PAGE_COLORS: Record<string, string> = {
  text: "var(--text)",
  muted: "var(--text-muted)",
  grid: "var(--chart-grid)",
  axis: "var(--border-strong)",
  surface: "var(--bg-panel)",
  ink: "var(--on-bright)",
  "neutral-0": "var(--chart-neutral-1)",
  "neutral-1": "var(--chart-neutral-2)",
  "neutral-2": "var(--chart-neutral-3)",
};

/** What the files are drawn with: the light mode's palette on white, so they read on paper whatever mode the console is in. */
const PRINT_SERIES = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];

const PRINT_COLORS: Record<string, string> = {
  text: "#0f172a",
  muted: "#334155",
  grid: "#e2e8f0",
  axis: "#64748b",
  surface: "#ffffff",
  ink: "#0b1220",
  "neutral-0": "#94a3b8",
  "neutral-1": "#c3cedb",
  "neutral-2": "#e2e8f0",
};

function slotOf(color: FigureColor): number | null {
  return color.startsWith("series-") ? Number(color.slice("series-".length)) : null;
}

export function pageColor(color: FigureColor): string {
  const slot = slotOf(color);
  return slot === null ? PAGE_COLORS[color]! : PAGE_SERIES[slot % PAGE_SERIES.length]!;
}

export function printColor(color: FigureColor): string {
  const slot = slotOf(color);
  return slot === null ? PRINT_COLORS[color]! : PRINT_SERIES[slot % PRINT_SERIES.length]!;
}

/** A print color as PDF writes it: red, green and blue from 0 to 1. */
export function printRgb(color: FigureColor): [number, number, number] {
  const hex = printColor(color);
  return [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255) as [number, number, number];
}

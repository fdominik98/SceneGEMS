import type { TaskRow } from "../../../domain/cluster/historyApi";
import { plural } from "../../campaigns/campaignFormat";
import { encounterKey, GROUPING_AXES, type Group, type Grouping } from "./analyticsModel";
import type { CategoryAxis, Figure, FigureLine, FigureSeries, LinePoint } from "./figureTypes";
import { share } from "./statistics";

/** What the figures of every view are made of. */

/** How many places a line over time is drawn at. */
export const TIME_POINTS = 120;

export const ENDED: ReadonlySet<TaskRow["state"]> = new Set(["complete", "dropped", "failed"]);

export function series(names: readonly string[]): FigureSeries[] {
  return names.map((name, slot) => ({ name, slot }));
}

export function sharePoint(x: number, part: number, whole: number): LinePoint {
  return { x, y: share(part, whole), detail: `${part} of ${whole}` };
}

/** "n = 36" under each category, when every series has as many there. */
export function countNotes(counts: readonly (readonly number[])[]): (string | null)[] {
  return counts.map((perSeries) => (perSeries.length > 0 && perSeries.every((count) => count === perSeries[0]) ? `n = ${perSeries[0]}` : null));
}

export function groupAxis(grouping: Grouping, notes?: (string | null)[]): CategoryAxis {
  return { label: GROUPING_AXES[grouping.by], categories: grouping.groups.map((group) => group.label), notes };
}

/** What there is to say about the groups of FECs: the key to the codes, a FEC in several groups, FECs in none. */
export function groupingNote(grouping: Grouping): string {
  const parts: string[] = [];
  if (grouping.by === "encounter") {
    parts.push(`A FEC counts for every type it contains (${encounterKey(grouping.groups.map((group) => group.key))}).`);
  }
  if (grouping.unknown > 0) {
    parts.push(`${plural(grouping.unknown, "FEC")} without known encounter types left out.`);
  }
  return parts.join(" ");
}

function hasData(figure: Figure): boolean {
  return figure.panels.some((panel) => {
    switch (panel.kind) {
      case "violin":
        return panel.groups.some((group) => group.values.length > 0);
      case "line":
        return panel.lines.some((line) => line.points.some((point) => point.y !== null));
      case "bar":
        return panel.bars.some((bar) => bar.points.some((point) => (point.y ?? 0) > 0));
      case "scatter":
        return panel.points.length > 0;
      case "map":
        return panel.cells.some((cell) => cell.value !== null);
    }
  });
}

export function withData(figures: readonly Figure[]): Figure[] {
  return figures.filter(hasData);
}

/** The time of the worker nodes spent on a task: its jobs of every try and its monitor. */
export function taskTimeS(task: TaskRow): number | null {
  return task.total_runtime_s ?? task.runtime_s ?? null;
}

/** A group as a series is named. */
export function groupName(grouping: Grouping, group: Group): string {
  return grouping.by === "vessels" ? `${group.label} vessels` : grouping.by === "role" ? `OS ${group.label}` : group.label;
}

export function groupSeries(grouping: Grouping): FigureSeries[] {
  return grouping.groups.map((group, slot) => ({ name: groupName(grouping, group), slot }));
}

export function inGroup<T extends { fecId: string }>(items: readonly T[], group: Group): T[] {
  return items.filter((item) => group.fecs.has(item.fecId));
}

/** The runs of the config that some result is of, with their names. */
export function runsShown(runNames: readonly string[], indexes: readonly number[]): { index: number; name: string }[] {
  return [...new Set(indexes)].sort((a, b) => a - b).map((index) => ({ index, name: runNames[index] ?? `Run ${index + 1}` }));
}

export function runSeries(runs: readonly { index: number; name: string }[]): FigureSeries[] {
  return runs.map(({ index, name }) => ({ name, slot: index }));
}

// States, each of one color in every figure

/** A state things are counted by, as a part of a bar or an area. */
export interface StatePart {
  series: FigureSeries;
  /** How many of each row are in the state. */
  counts: number[];
}

export const STATE_SERIES = {
  complete: { name: "Complete", slot: 2, state: true },
  inProgress: { name: "Queued or running", slot: 0, state: true },
  lost: { name: "Dropped or failed", slot: 7, state: true },
  dropped: { name: "Dropped", slot: 7, state: true },
  failed: { name: "Failed", slot: 6, state: true },
  cancelled: { name: "Cancelled", slot: 0, neutral: 0, state: true },
  waiting: { name: "Waiting", slot: 0, neutral: 1, state: true },
  notReached: { name: "Not reached", slot: 0, neutral: 2, state: true },
  passed: { name: "No failed rule", slot: 2, state: true },
  ruleFailed: { name: "Some rule failed", slot: 7, state: true },
  unmonitored: { name: "Not monitored", slot: 0, neutral: 1, state: true },
} as const satisfies Record<string, FigureSeries>;

/** The parts some row has any of, as the series and the bars of a figure: what nothing is in needs no place in the legend. */
export function stateBars(parts: readonly StatePart[], rows: number, of: "share" | "count"): { series: FigureSeries[]; bars: FigureLine[]; totals: number[] } {
  const used = parts.filter((part) => part.counts.some((count) => count > 0));
  const totals = Array.from({ length: rows }, (_, row) => used.reduce((sum, part) => sum + part.counts[row]!, 0));
  return {
    series: used.map((part) => part.series),
    totals,
    bars: used.map((part, index) => ({
      series: index,
      points: part.counts.map((count, x): LinePoint => (of === "share" ? { ...sharePoint(x, count, totals[x]!), label: String(count) } : { x, y: count, label: String(count) })),
    })),
  };
}

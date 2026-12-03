import type { MachineUse, WorkerNodeUse } from "../../../domain/cluster/historyApi";
import { jobTypeLabel } from "../../../domain/cluster/jobTypeLabels";
import { MEASURE_ORDER, MEASURES, measureDomain, measureSeries, nodeTitle, orderedWorkerNodes, runLengthS, type MachineMeasure } from "../resourceModel";
import type { Figure, FigureSeries, LinePoint, ValueAxis, ValueFormat } from "./figureTypes";

/** The figures of the machine use: a measure each, with a diagram per worker node over the time of the run. */

/** A stretch of the run, in seconds from its start. */
export interface RunWindow {
  start: number;
  end: number;
}

export interface MachineFigure {
  measure: MachineMeasure;
  /** Null when no worker node reports the measure. */
  figure: Figure | null;
  /** The worker nodes that do not report it, and why they have no diagram. */
  missing: { name: string; reason: string }[];
}

/** The unit of the time axis of a run, and how many seconds it is. */
export interface RunUnit {
  seconds: number;
  format: ValueFormat;
  sign: string;
}

export function runUnit(lengthS: number): RunUnit {
  if (lengthS < 300) {
    return { seconds: 1, format: "seconds", sign: "s" };
  }
  return lengthS < 3600 ? { seconds: 60, format: "minutes", sign: "min" } : { seconds: 3600, format: "hours", sign: "h" };
}

const AXES: Record<MachineMeasure, { label: string; format: ValueFormat }> = {
  cpu: { label: "CPU in use", format: "percent" },
  load: { label: "Load per CPU", format: "number" },
  memory: { label: "Memory in use (GB)", format: "number" },
  disk: { label: "Disk free (GB)", format: "number" },
  slots: { label: "Slots in use", format: "number" },
  entry_jobs: { label: "Running jobs", format: "number" },
};

/** What the value of a bucket is. */
const BUCKET_VALUES: Record<MachineMeasure, string> = {
  cpu: "its mean",
  load: "its mean",
  memory: "its peak",
  disk: "its lowest",
  slots: "its peak",
  entry_jobs: "its mean",
};

const MISSING: Record<MachineMeasure, string> = {
  cpu: "no CPU in use reported, as it runs an older release",
  load: "no samples over this run",
  memory: "no samples over this run",
  disk: "no samples over this run",
  slots: "no slots in use reported over this run",
  entry_jobs: "no samples over this run",
};

interface TimePoint {
  t: number;
  y: number | null;
}

/** The points with a break where a worker node did not report for more than two buckets. */
export function withBreaks(points: readonly TimePoint[], bucketS: number): TimePoint[] {
  return points.flatMap((point, index) => {
    const before = points[index - 1];
    return before && point.t - before.t > bucketS * 2 ? [{ t: (before.t + point.t) / 2, y: null }, point] : [point];
  });
}

/** The points within a stretch of time, with the values the line has at its ends. */
export function cutPoints(points: readonly TimePoint[], { start, end }: RunWindow): TimePoint[] {
  return points.flatMap((point, index) => {
    const before = points[index - 1];
    const edges = before ? [start, end].filter((edge) => before.t < edge && edge < point.t) : [];
    const within = point.t >= start && point.t <= end ? [point] : [];
    return [...edges.map((t) => ({ t, y: before!.y === null || point.y === null ? null : before!.y + ((point.y - before!.y) * (t - before!.t)) / (point.t - before!.t) })), ...within];
  });
}

const IDLE: FigureSeries = { name: "Ran none of this entry's jobs", slot: 0, neutral: 0, state: true };

function machineFigure(use: MachineUse, measure: MachineMeasure, jobType: string | null, window: RunWindow): MachineFigure {
  const bucketS = use.bucket_s ?? 5;
  const unit = runUnit(runLengthS(use));
  const factor = measure === "cpu" ? 0.01 : 1;
  const nodes = orderedWorkerNodes(use).map((node) => ({ node, points: measureSeries(node, measure, jobType) }));
  const shown = nodes.filter(({ points }) => points.length > 0 && window.end > window.start);
  const missing = nodes
    .filter(({ points }) => points.length === 0)
    .map(({ node }) => ({ name: nodeTitle(node), reason: node.samples.length === 0 ? "no samples over this run, as it did not report while the entry ran" : MISSING[measure] }));
  if (shown.length === 0) {
    return { measure, figure: null, missing };
  }
  const isIdle = (node: WorkerNodeUse) => node.campaign_executions === 0;
  const of = jobType === null ? "" : ` of ${jobTypeLabel(jobType)}`;
  const busy: FigureSeries = { name: "Ran jobs of this entry", slot: 0, state: true };
  // Idle worker nodes are told apart where there are any
  const series: FigureSeries[] = shown.some(({ node }) => isIdle(node)) ? [busy, IDLE] : [{ name: AXES[measure].label, slot: 0 }];
  const highest = Math.max(...shown.map(({ node, points }) => measureDomain(node, measure, jobType, points)[1] * factor));
  const time: ValueAxis = { label: `Time since the start (${unit.sign})`, format: unit.format, domain: [window.start / unit.seconds, window.end / unit.seconds], exact: true };
  return {
    measure,
    missing,
    figure: {
      id: `machine_use_${measure}${jobType === null ? "" : `_${jobType}`}`,
      gridKey: "machine_use",
      title: `${MEASURES[measure].label}${of}`,
      note: `A diagram per worker node over the run, a value per ${Math.round(bucketS)} s: ${BUCKET_VALUES[measure]}. A click moves the play head, Ctrl and the wheel zoom into the time, a drag moves it and a double click shows the whole run; the files show the same stretch of time, without the play head.`,
      series,
      columns: 4,
      wide: true,
      panels: shown.map(({ node, points }) => ({
        kind: "line",
        title: nodeTitle(node),
        x: { kind: "value", ...time },
        y: { label: `${AXES[measure].label}${of}`, format: AXES[measure].format, domain: [0, highest] },
        lines: [
          {
            series: isIdle(node) ? 1 : 0,
            points: cutPoints(withBreaks(points, bucketS), window).map(({ t, y }): LinePoint => ({ x: t / unit.seconds, y: y === null ? null : y * factor })),
          },
        ],
      })),
    },
  };
}

/** The figure of every measure over a stretch of the run; those counted per job type of one of them, or of all added up. */
export function machineFigures(use: MachineUse, jobType: string | null, window: RunWindow): MachineFigure[] {
  return MEASURE_ORDER.map((measure) => machineFigure(use, measure, MEASURES[measure].perJobType ? jobType : null, window));
}

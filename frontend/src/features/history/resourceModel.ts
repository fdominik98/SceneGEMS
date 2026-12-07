import { jobTypeLabel } from "../../domain/cluster/jobTypeLabels";
import { OperatorApiError } from "../../domain/cluster/operatorApi";
import type { MachineUse, ResourceSample, WorkerNodeUse } from "../../domain/cluster/historyApi";
import type { MetricSeriesPoint } from "../workbench/metrics/MetricTimeSeriesChart";

/**
 * The machine use panel of an entry, as pure functions: what each measure reads from a worker
 * node's samples, the values at the play head, the playback speeds and the order of the
 * worker nodes. Times are seconds from the entry's start, as the control node sends them.
 */

export type MachineMeasure = "cpu" | "load" | "memory" | "disk" | "slots" | "entry_jobs";

export interface MeasureInfo {
  label: string;
  /** Counted per job type: the panel offers a job type to show, or all of them added up. */
  perJobType: boolean;
}

export const MEASURES: Record<MachineMeasure, MeasureInfo> = {
  cpu: { label: "CPU in use", perJobType: false },
  load: { label: "Load per CPU", perJobType: false },
  memory: { label: "Memory in use", perJobType: false },
  disk: { label: "Disk free", perJobType: false },
  slots: { label: "Slots in use", perJobType: true },
  entry_jobs: { label: "This entry's jobs", perJobType: true },
};

export const MEASURE_ORDER: readonly MachineMeasure[] = ["cpu", "load", "memory", "disk", "slots", "entry_jobs"];

/** Every job type of the worker nodes' slots and of the entry's jobs, sorted by its label. */
export function jobTypesOf(use: MachineUse): string[] {
  const types = new Set<string>();
  for (const node of use.worker_nodes) {
    for (const jobType of Object.keys(node.slots)) {
      types.add(jobType);
    }
    for (const sample of node.samples) {
      for (const jobType of Object.keys(sample.campaign_jobs)) {
        types.add(jobType);
      }
    }
  }
  return [...types].sort((a, b) => jobTypeLabel(a).localeCompare(jobTypeLabel(b)));
}

function countOf(counts: Record<string, number>, jobType: string | null): number {
  if (jobType !== null) {
    return counts[jobType] ?? 0;
  }
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

const GB = 1024;

/** The value of a measure in one bucket; null where the bucket does not report it (no CPU in use from an older release, no slots in use from a Hello). */
export function measureValue(sample: ResourceSample, measure: MachineMeasure, jobType: string | null): number | null {
  switch (measure) {
    case "cpu":
      return sample.cpu_usage === null ? null : sample.cpu_usage * 100;
    case "load":
      return sample.load;
    case "memory":
      return sample.memory_used_mb / GB;
    case "disk":
      return sample.free_disk_mb / GB;
    case "slots":
      return sample.slots_in_use === null ? null : countOf(sample.slots_in_use, jobType);
    case "entry_jobs":
      return countOf(sample.campaign_jobs, jobType);
  }
}

/** The chart's points: the buckets that report the measure. */
export function measureSeries(node: WorkerNodeUse, measure: MachineMeasure, jobType: string | null): MetricSeriesPoint[] {
  const points: MetricSeriesPoint[] = [];
  for (const sample of node.samples) {
    const y = measureValue(sample, measure, jobType);
    if (y !== null) {
      points.push({ t: sample.t, y });
    }
  }
  return points;
}

/** The value axis of a measure: from 0 to what the worker node has (CPU, memory, slots), or to the largest value. */
export function measureDomain(node: WorkerNodeUse, measure: MachineMeasure, jobType: string | null, points: readonly MetricSeriesPoint[]): [number, number] {
  const largest = points.reduce((max, point) => Math.max(max, point.y), 0);
  switch (measure) {
    case "cpu":
      return [0, 100];
    case "load":
      return [0, Math.max(1, largest)];
    case "memory":
      return [0, Math.max(largest, (node.memory_mb ?? 0) / GB)];
    case "disk":
      return [0, Math.max(largest, 1)];
    case "slots":
    case "entry_jobs":
      return [0, Math.max(1, largest, countOf(node.slots, jobType))];
  }
}

/** The bucket at or before t (the first bucket before it starts), or null without samples. */
export function sampleAt(samples: readonly ResourceSample[], t: number): ResourceSample | null {
  if (samples.length === 0) {
    return null;
  }
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (samples[mid]!.t <= t) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return samples[lo]!;
}

/** The bucket that holds t: the one at or before it, unless that one ended before t (a gap in the samples). */
export function sampleHolding(samples: readonly ResourceSample[], t: number, bucketS: number): ResourceSample | null {
  const sample = sampleAt(samples, t);
  return sample !== null && sample.t <= t && t < sample.t + bucketS * 2 ? sample : null;
}

function formatNumber(value: number, decimals: number): string {
  return value.toFixed(decimals);
}

/** The values of one bucket as the table at the play head reads them. */
export interface SampleCells {
  cpu: string;
  load: string;
  memory: string;
  disk: string;
  /** A line per job type. */
  slots: string[];
  entryJobs: string[];
}

/** The cells of a worker node's row at the play head; every cell is "-" when no bucket holds it. */
export function sampleCells(node: WorkerNodeUse, sample: ResourceSample | null): SampleCells {
  if (sample === null) {
    return { cpu: "-", load: "-", memory: "-", disk: "-", slots: ["-"], entryJobs: ["-"] };
  }
  const slotTypes = Object.keys(sample.slots).sort((a, b) => jobTypeLabel(a).localeCompare(jobTypeLabel(b)));
  const slots =
    sample.slots_in_use === null || slotTypes.length === 0
      ? ["-"]
      : slotTypes.map((jobType) => `${jobTypeLabel(jobType)} ${sample.slots_in_use?.[jobType] ?? 0}/${sample.slots[jobType]}`);
  const entryTypes = Object.keys(sample.campaign_jobs).sort((a, b) => jobTypeLabel(a).localeCompare(jobTypeLabel(b)));
  const entryJobs = entryTypes.length === 0 ? ["none"] : entryTypes.map((jobType) => `${jobTypeLabel(jobType)} ${formatNumber(sample.campaign_jobs[jobType] ?? 0, 1)}`);
  return {
    cpu: sample.cpu_usage === null ? "-" : `${Math.round(sample.cpu_usage * 100)}%`,
    load: formatNumber(sample.load, 2),
    memory: `${formatNumber(sample.memory_used_mb / GB, 1)} of ${formatNumber((node.memory_mb ?? sample.memory_mb) / GB, 1)} GB`,
    disk: `${formatNumber(sample.free_disk_mb / GB, 1)} GB`,
    slots,
    entryJobs,
  };
}

/** The run's length in seconds: from the entry's start to its finish, or to now while it runs. */
export function runLengthS(use: MachineUse): number {
  if (use.start === null || use.end === null) {
    return 0;
  }
  return Math.max(0, (Date.parse(use.end) - Date.parse(use.start)) / 1000);
}

/** Playback speeds in run seconds per second, with their names. */
export const RESOURCE_SPEEDS: readonly { speed: number; label: string }[] = [
  { speed: 1, label: "1x" },
  { speed: 10, label: "10x" },
  { speed: 60, label: "1 min/s" },
  { speed: 300, label: "5 min/s" },
  { speed: 900, label: "15 min/s" },
  { speed: 3600, label: "1 h/s" },
];

/** The slowest speed that plays the whole run in at most `seconds` seconds, the fastest when none does. */
export function defaultSpeed(lengthS: number, seconds = 60): number {
  return (RESOURCE_SPEEDS.find((choice) => lengthS / choice.speed <= seconds) ?? RESOURCE_SPEEDS[RESOURCE_SPEEDS.length - 1]!).speed;
}

/** The worker nodes that ran the entry's jobs first, each group by name. */
export function orderedWorkerNodes(use: MachineUse): WorkerNodeUse[] {
  return [...use.worker_nodes].sort((a, b) => Number(b.campaign_executions > 0) - Number(a.campaign_executions > 0) || a.name.localeCompare(b.name));
}

/** A worker node with the machine it runs on. */
export function nodeTitle(node: WorkerNodeUse): string {
  return node.machine ? `${node.name} on ${node.machine}` : node.name;
}

/** What the panel says when there is nothing to replay; null when there is. */
export function emptyReason(use: MachineUse): string | null {
  if (use.start === null) {
    return "The entry has not started: there is no machine use to show yet.";
  }
  if (use.worker_nodes.every((node) => node.samples.length === 0)) {
    return use.worker_nodes.length > 0
      ? "No machine samples over this run. It ran before the control node recorded them, or no worker node reported in the meantime."
      : "No worker node reported over this run yet.";
  }
  return null;
}

/** A control node of an older release has no machine use route: it answers 404 for it. */
export function isMissingRoute(error: unknown): boolean {
  return error instanceof OperatorApiError && error.status === 404;
}

export const MACHINE_USE_POLL_MS = 15_000;
export const MACHINE_USE_POLL_MAX_MS = 120_000;

/**
 * How long to wait before the machine use of a running entry is read again. A read costs the
 * control node the whole run so far, and one that comes within a bucket only refines the last
 * bucket, so the wait is a bucket long: it grows with the run. It is never shorter than
 * MACHINE_USE_POLL_MS and never longer than MACHINE_USE_POLL_MAX_MS, so the values at the play
 * head stay fresh on a long run too.
 */
export function machineUsePollMs(bucketS: number | null | undefined): number {
  return Math.min(MACHINE_USE_POLL_MAX_MS, Math.max(MACHINE_USE_POLL_MS, (bucketS ?? 0) * 1000));
}

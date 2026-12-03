import { buildNiceScale, tickDecimals } from "../../workbench/metrics/metricChartScale";
import type { ValueAxis, ValueFormat } from "./figureTypes";

/** The scale of a value axis: where a value is between its ends (0 to 1), and its ticks with their texts. */
export interface ValueScale {
  min: number;
  max: number;
  ticks: { value: number; text: string }[];
  at: (value: number) => number;
}

const STEPS = [1, 2, 5];
/** Log axes over more decades than this mark the powers of ten only. */
const DECADES_WITH_STEPS = 2.2;

/** Values as 1, 2 or 5 times a power of ten: the largest one up to `value`, or the smallest one from it. */
function roundStep(value: number, direction: "down" | "up"): number {
  const exponent = Math.floor(Math.log10(value));
  const candidates = [exponent, exponent + 1].flatMap((power) => STEPS.map((step) => step * 10 ** power));
  // A value that is a step itself stays, whatever floating point makes of it
  const near = candidates.find((candidate) => Math.abs(candidate / value - 1) < 1e-9);
  if (near !== undefined) {
    return near;
  }
  return direction === "down" ? Math.max(...candidates.filter((candidate) => candidate <= value)) : Math.min(...candidates.filter((candidate) => candidate >= value));
}

function plain(value: number, decimals = 0): string {
  return Number(value.toFixed(decimals)).toLocaleString("en-US", { maximumFractionDigits: decimals });
}

/** A value with its unit, for tooltips and tables. */
export function formatValue(value: number, format: ValueFormat): string {
  const size = Math.abs(value);
  switch (format) {
    case "percent":
      return `${plain(value * 100, value > 0 && value < 0.1 ? 1 : 0)}%`;
    case "seconds":
      return `${plain(value, size < 10 ? 2 : size < 100 ? 1 : 0)} s`;
    case "minutes":
      return `${plain(value, 2)} min`;
    case "hours":
      return `${plain(value, 2)} h`;
    default:
      return plain(value, size < 10 ? 2 : size < 100 ? 1 : 0);
  }
}

function logScale(values: readonly number[], axis: ValueAxis): ValueScale {
  const positive = [...values, ...(axis.domain ?? [])].filter((value) => value > 0);
  const lowest = positive.length > 0 ? positive.reduce((a, b) => Math.min(a, b)) : 1;
  const highest = positive.length > 0 ? positive.reduce((a, b) => Math.max(a, b)) : 10;
  let min = roundStep(lowest, "down");
  let max = roundStep(highest, "up");
  if (min === max) {
    min /= 10;
    max *= 10;
  }
  const steps = Math.log10(max / min) > DECADES_WITH_STEPS ? [1] : STEPS;
  const ticks: number[] = [];
  for (let power = Math.floor(Math.log10(min)); power <= Math.ceil(Math.log10(max)); power += 1) {
    for (const step of steps) {
      const tick = step * 10 ** power;
      if (tick >= min * 0.999 && tick <= max * 1.001) {
        ticks.push(tick);
      }
    }
  }
  return {
    min,
    max,
    ticks: ticks.map((value) => ({ value, text: plain(value, Math.max(0, Math.ceil(-Math.log10(value)))) })),
    at: (value) => Math.log10(value / min) / Math.log10(max / min),
  };
}

function percentScale(low: number, high: number): ValueScale {
  const span = high - low;
  const step = span > 0.6 ? 0.25 : span > 0.3 ? 0.1 : span > 0.12 ? 0.05 : 0.02;
  const max = Math.max(low + step, low + Math.ceil((span - 1e-9) / step) * step);
  const count = Math.round((max - low) / step);
  const ticks = Array.from({ length: count + 1 }, (_, index) => low + index * step);
  return { min: low, max, ticks: ticks.map((value) => ({ value, text: `${plain(value * 100)}%` })), at: (value) => (value - low) / (max - low) };
}

/** The scale of an axis over its values: from zero, unless it is a log axis or has a domain of its own. */
export function valueScale(values: readonly number[], axis: ValueAxis, targetTicks = 5): ValueScale {
  const finite = values.filter(Number.isFinite);
  if (axis.log) {
    return logScale(finite, axis);
  }
  const lowest = finite.reduce((a, b) => Math.min(a, b), 0);
  const highest = finite.reduce((a, b) => Math.max(a, b), 0);
  const [low, high] = axis.domain ?? (axis.format === "percent" ? [0, 1] : [lowest, highest]);
  if (axis.format === "percent") {
    return percentScale(low, high);
  }
  const nice = low === high ? { min: low, max: low + 1, ticks: [low, low + 1] } : buildNiceScale(low, high, targetTicks);
  const decimals = tickDecimals(nice.ticks);
  const [min, max] = axis.exact && low < high ? [low, high] : [nice.min, nice.max];
  const near = (max - min) * 1e-6;
  return {
    min,
    max,
    ticks: nice.ticks.filter((value) => value >= min - near && value <= max + near).map((value) => ({ value, text: plain(value, decimals) })),
    at: (value) => (value - min) / (max - min),
  };
}

/** The statistics the violins and lines of the analytics are made of. */

/** The quantile of sorted values, interpolated between neighbors (type 7, as NumPy and R do by default). */
export function quantile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return Number.NaN;
  }
  const at = (sorted.length - 1) * p;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}

export interface Summary {
  n: number;
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  mean: number;
}

export function summarize(values: readonly number[]): Summary | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    min: sorted[0]!,
    q1: quantile(sorted, 0.25),
    median: quantile(sorted, 0.5),
    q3: quantile(sorted, 0.75),
    max: sorted[sorted.length - 1]!,
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
  };
}

export interface DensityPoint {
  value: number;
  /** Relative to the highest density of the group: 0 to 1. */
  density: number;
}

/**
 * The kernel density of the values (a Gaussian kernel, Silverman's rule of thumb), from their lowest to their
 * highest: a violin never reaches past what was measured. Null when the values do not spread.
 */
export function densityOf(values: readonly number[], points = 48): DensityPoint[] | null {
  const summary = summarize(values);
  if (summary === null || summary.max <= summary.min || values.length < 2) {
    return null;
  }
  const variance = values.reduce((sum, value) => sum + (value - summary.mean) ** 2, 0) / (values.length - 1);
  const iqr = (summary.q3 - summary.q1) / 1.349;
  const spread = iqr > 0 ? Math.min(Math.sqrt(variance), iqr) : Math.sqrt(variance);
  const bandwidth = Math.max(0.9 * spread * values.length ** -0.2, (summary.max - summary.min) / 60);
  const grid = Array.from({ length: points }, (_, index) => summary.min + ((summary.max - summary.min) * index) / (points - 1));
  const raw = grid.map((at) => values.reduce((sum, value) => sum + Math.exp(-0.5 * ((at - value) / bandwidth) ** 2), 0));
  const highest = Math.max(...raw);
  return grid.map((value, index) => ({ value, density: raw[index]! / highest }));
}

/** The share of `part` in `whole`, null of nothing. */
export function share(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

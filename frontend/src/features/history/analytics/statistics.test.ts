import { describe, expect, it } from "vitest";
import { densityOf, quantile, share, summarize } from "./statistics";

describe("the statistics of the figures", () => {
  it("interpolates quantiles between neighbors, as NumPy does", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.25)).toBe(1.75);
    expect(quantile([7], 0.75)).toBe(7);
    expect(quantile([], 0.5)).toBeNaN();
  });

  it("summarizes values in any order and leaves them as they are", () => {
    const values = [4, 1, 3, 2];
    expect(summarize(values)).toEqual({ n: 4, min: 1, q1: 1.75, median: 2.5, q3: 3.25, max: 4, mean: 2.5 });
    expect(values).toEqual([4, 1, 3, 2]);
    expect(summarize([])).toBeNull();
  });

  it("draws the density from the lowest to the highest value, its peak at 1 where the values are", () => {
    const density = densityOf([1, 5, 5, 5, 5, 9], 33)!;
    expect(density).toHaveLength(33);
    expect(density[0]!.value).toBe(1);
    expect(density.at(-1)!.value).toBe(9);
    const peak = density.reduce((best, point) => (point.density > best.density ? point : best));
    expect(peak.density).toBe(1);
    expect(peak.value).toBeCloseTo(5);
  });

  it("has no density for values that do not spread", () => {
    expect(densityOf([3, 3, 3])).toBeNull();
    expect(densityOf([3])).toBeNull();
    expect(densityOf([])).toBeNull();
  });

  it("has no share of nothing", () => {
    expect(share(1, 4)).toBe(0.25);
    expect(share(0, 0)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { formatValue, valueScale } from "./figureScale";

const texts = (scale: ReturnType<typeof valueScale>) => scale.ticks.map((tick) => tick.text);

describe("the scale of a value axis", () => {
  it("starts at zero and ends at a round value", () => {
    const scale = valueScale([3, 47], { label: "n", format: "number" });
    expect(scale.min).toBe(0);
    expect(scale.max).toBeGreaterThanOrEqual(47);
    expect(scale.at(0)).toBe(0);
    expect(scale.at(scale.max)).toBe(1);
  });

  it("shows all of a share unless the axis has a domain", () => {
    expect(texts(valueScale([0.2], { label: "share", format: "percent" }))).toEqual(["0%", "25%", "50%", "75%", "100%"]);
    expect(texts(valueScale([0.2], { label: "share", format: "percent", domain: [0, 0.22] }))).toEqual(["0%", "5%", "10%", "15%", "20%", "25%"]);
  });

  it("marks the powers of ten of a wide log axis, and 1, 2 and 5 of a narrow one", () => {
    const wide = valueScale([12, 8000], { label: "s", format: "seconds", log: true });
    expect(texts(wide)).toEqual(["10", "100", "1,000", "10,000"]);
    expect(wide.at(10)).toBe(0);
    expect(wide.at(100)).toBeCloseTo(1 / 3);
    expect(texts(valueScale([2.2, 18], { label: "factor", format: "number", log: true }))).toEqual(["2", "5", "10", "20"]);
  });

  it("leaves what a log axis cannot show out of its ends", () => {
    const scale = valueScale([0, -3, 4], { label: "s", format: "seconds", log: true });
    expect(scale.min).toBeGreaterThan(0);
    expect(scale.max).toBeGreaterThan(scale.min);
  });

  it("ends where its domain does when that is exact, with round values between", () => {
    const axis = { label: "t", format: "hours" as const, domain: [0.27, 1.265] as [number, number] };
    const scale = valueScale([], { ...axis, exact: true });
    expect([scale.min, scale.max]).toEqual([0.27, 1.265]);
    expect(texts(scale)).toEqual(["0.4", "0.6", "0.8", "1", "1.2"]);
    expect([scale.at(0.27), scale.at(1.265)]).toEqual([0, 1]);
    expect(valueScale([], axis).max).toBeGreaterThan(1.265);
    // The round values at the ends are kept
    expect(texts(valueScale([], { ...axis, domain: [0, 1], exact: true }))).toEqual(expect.arrayContaining(["0", "1"]));
    expect(valueScale([], { ...axis, domain: [2, 2], exact: true }).max).toBeGreaterThan(2);
  });

  it("stands without values", () => {
    expect(valueScale([], { label: "n", format: "number" }).max).toBeGreaterThan(0);
    expect(valueScale([], { label: "n", format: "number", log: true }).max).toBeGreaterThan(1);
  });
});

describe("a value in words", () => {
  it("has its unit and as many decimals as its size needs", () => {
    expect(formatValue(0.416, "percent")).toBe("42%");
    expect(formatValue(0.032, "percent")).toBe("3.2%");
    expect(formatValue(0, "percent")).toBe("0%");
    expect(formatValue(2.214, "seconds")).toBe("2.21 s");
    expect(formatValue(694.88, "seconds")).toBe("695 s");
    expect(formatValue(1.5, "hours")).toBe("1.5 h");
    expect(formatValue(12.25, "minutes")).toBe("12.25 min");
    expect(formatValue(77.52, "number")).toBe("77.5");
    expect(formatValue(12345, "number")).toBe("12,345");
  });
});

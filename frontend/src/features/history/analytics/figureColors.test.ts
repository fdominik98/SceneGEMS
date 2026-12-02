import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { pageColor, printColor, printRgb } from "./figureColors";
import { PALETTE_SLOTS, seriesColor } from "./figureLayout";

const slots = Array.from({ length: PALETTE_SLOTS }, (_, slot) => slot);

describe("the colors of the figures", () => {
  it("are tokens of the theme on the page, one per slot of the palette", () => {
    expect(slots.map((slot) => pageColor(seriesColor(slot)))).toEqual(slots.map((slot) => `var(--chart-${slot + 1})`));
    expect(pageColor("grid")).toBe("var(--chart-grid)");
  });

  it("are the light mode's palette in a file", () => {
    const theme = readFileSync(resolve(__dirname, "../../../theme.css"), "utf8");
    const light = theme.slice(theme.indexOf(':root[data-theme="light"]'));
    for (const slot of slots) {
      const token = new RegExp(`--chart-${slot + 1}:\\s*(#[0-9a-f]{6})`).exec(light)?.[1];
      expect(printColor(seriesColor(slot))).toBe(token);
    }
  });

  it("start over after the last slot", () => {
    expect(seriesColor(PALETTE_SLOTS)).toBe(seriesColor(0));
  });

  it("are parts of one in a PDF", () => {
    expect(printRgb("surface")).toEqual([1, 1, 1]);
    const [red, green, blue] = printRgb("series-0");
    expect(red).toBeCloseTo(0x25 / 255);
    expect(green).toBeCloseTo(0x7d / 255);
    expect(blue).toBeCloseTo(0xe0 / 255);
  });
});

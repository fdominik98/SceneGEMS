import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { pageColor, printColor, printRgb } from "./figureColors";
import { PALETTE_SLOTS, slotColor } from "./figureScene";

const slots = Array.from({ length: PALETTE_SLOTS }, (_, slot) => slot);

describe("the colors of the figures", () => {
  it("are tokens of the theme on the page, one per slot of the palette", () => {
    expect(slots.map((slot) => pageColor(slotColor(slot)))).toEqual(slots.map((slot) => `var(--chart-${slot + 1})`));
    expect(pageColor("grid")).toBe("var(--chart-grid)");
  });

  it("are the light mode's palette in a file", () => {
    const theme = readFileSync(resolve(__dirname, "../../../theme.css"), "utf8");
    const light = theme.slice(theme.indexOf(':root[data-theme="light"]'));
    for (const slot of slots) {
      const token = new RegExp(`--chart-${slot + 1}:\\s*(#[0-9a-f]{6})`).exec(light)?.[1];
      expect(printColor(slotColor(slot))).toBe(token);
    }
  });

  it("have grays of their own, in a file those of the light mode", () => {
    const theme = readFileSync(resolve(__dirname, "../../../theme.css"), "utf8");
    const light = theme.slice(theme.indexOf(':root[data-theme="light"]'));
    for (const neutral of [0, 1, 2] as const) {
      expect(pageColor(`neutral-${neutral}`)).toBe(`var(--chart-neutral-${neutral + 1})`);
      expect(printColor(`neutral-${neutral}`)).toBe(new RegExp(`--chart-neutral-${neutral + 1}:\\s*(#[0-9a-f]{6})`).exec(light)?.[1]);
      expect(printRgb(`neutral-${neutral}`).every((part) => part > 0 && part < 1)).toBe(true);
    }
  });

  it("start over after the last slot", () => {
    expect(slotColor(PALETTE_SLOTS)).toBe(slotColor(0));
  });

  it("are parts of one in a PDF", () => {
    expect(printRgb("surface")).toEqual([1, 1, 1]);
    const [red, green, blue] = printRgb("series-0");
    expect(red).toBeCloseTo(0x25 / 255);
    expect(green).toBeCloseTo(0x7d / 255);
    expect(blue).toBeCloseTo(0xe0 / 255);
  });
});

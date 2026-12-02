import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { textWidth, wrapText } from "./textMetrics";
import { readTrueType } from "./trueType";

describe("the width of a text", () => {
  it("is what the font of the exported figures gives each character", () => {
    const font = readTrueType(new Uint8Array(readFileSync(resolve(__dirname, "figure_font.ttf"))));
    for (let code = 32; code <= 126; code += 1) {
      expect(Math.abs(textWidth(String.fromCharCode(code), 1000) - font.widthOf(font.glyphOf(code))), String.fromCharCode(code)).toBeLessThanOrEqual(1);
    }
  });

  it("grows with the size and the text", () => {
    expect(textWidth("", 11)).toBe(0);
    expect(textWidth("Rule 8", 22)).toBeCloseTo(2 * textWidth("Rule 8", 11));
    expect(textWidth("é", 10)).toBeGreaterThan(0);
  });

  it("wraps between words and keeps a long word whole", () => {
    expect(wrapText("Give-Way Vessel Takes Early Action", 100, 11).length).toBeGreaterThan(1);
    expect(wrapText("Give-Way Vessel Takes Early Action", 100, 11).join(" ")).toBe("Give-Way Vessel Takes Early Action");
    expect(wrapText("unbreakable", 5, 11)).toEqual(["unbreakable"]);
    expect(wrapText("short", 500, 11)).toEqual(["short"]);
  });
});

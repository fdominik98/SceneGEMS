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

  it("is narrower in the serif of the papers, whose characters are those of Times New Roman", () => {
    // "M" 889, "W" 944, "a" 444, "i" 278, "0" 500 and the space 250 thousandths of the size
    expect(textWidth("MWai0 ", 1000, "serif")).toBe(889 + 944 + 444 + 278 + 500 + 250);
    expect(textWidth("~", 1000, "serif")).toBe(541);
    expect(textWidth("Failed rules per run", 16, "serif")).toBeLessThan(textWidth("Failed rules per run", 16));
    const title = "Share of runs with a failure";
    expect(wrapText(title, 180, 16, "serif").length).toBeLessThan(wrapText(title, 180, 16).length);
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

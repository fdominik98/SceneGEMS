import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readTrueType } from "./trueType";

const bytes = new Uint8Array(readFileSync(resolve(__dirname, "figure_font.ttf")));

describe("the font of the exported figures", () => {
  it("has a glyph and a width for every character the figures write", () => {
    const font = readTrueType(bytes);
    for (let code = 32; code <= 126; code += 1) {
      expect(font.glyphOf(code), String.fromCharCode(code)).toBeGreaterThan(0);
      expect(font.widthOf(font.glyphOf(code))).toBeGreaterThan(0);
    }
    expect(font.widthOf(font.glyphOf("i".charCodeAt(0)))).toBeLessThan(font.widthOf(font.glyphOf("m".charCodeAt(0))));
  });

  it("gives a character it does not have the missing glyph", () => {
    expect(readTrueType(bytes).glyphOf(0x4e2d)).toBe(0);
  });

  it("tells the measures a PDF states", () => {
    const font = readTrueType(bytes);
    expect(font.ascent).toBeGreaterThan(0);
    expect(font.descent).toBeLessThan(0);
    expect(font.box[2]).toBeGreaterThan(font.box[0]);
    expect(font.box[3]).toBeGreaterThan(font.box[1]);
  });

  it("reads a font inside a larger buffer", () => {
    const larger = new Uint8Array(bytes.length + 7);
    larger.set(bytes, 7);
    expect(readTrueType(larger.subarray(7)).glyphOf(65)).toBe(readTrueType(bytes).glyphOf(65));
  });

  it("says which table a file lacks", () => {
    expect(() => readTrueType(new Uint8Array(12))).toThrow("The font has no head table");
  });
});

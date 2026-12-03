import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { FigureScene } from "./figureScene";
import { scenePdf } from "./pdfWriter";
import { readTrueType } from "./trueType";

const font = readTrueType(new Uint8Array(readFileSync(resolve(__dirname, "figure_font.ttf"))));

const SCENE: FigureScene = {
  width: 480,
  height: 200,
  hits: [],
  plots: [],
  shapes: [
    { kind: "path", commands: [["M", 10, 10], ["L", 50, 10], ["C", 60, 10, 60, 30, 50, 30], ["Z"]], fill: "series-0", fillOpacity: 0.35, stroke: "series-0", strokeWidth: 1.25 },
    { kind: "path", commands: [["M", 0, 100], ["L", 480, 100]], stroke: "grid", strokeWidth: 1 },
    { kind: "text", x: 240, y: 190, text: "Vessels (n)", size: 11, color: "text", anchor: "middle", rotated: false },
    { kind: "text", x: 12, y: 100, text: "Share", size: 11, color: "muted", anchor: "middle", rotated: true },
  ],
};

const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");

/** The streams of the file, unpacked, by object number. */
function streams(file: Uint8Array): Map<number, string> {
  const text = latin1(file);
  const found = new Map<number, string>();
  for (const match of text.matchAll(/(\d+) 0 obj\n<< \/Length (\d+)( \/Filter \/FlateDecode)?[^\n]*\nstream\n/g)) {
    const start = match.index + match[0].length;
    const body = file.subarray(start, start + Number(match[2]));
    found.set(Number(match[1]), latin1(match[3] ? inflateSync(body) : body));
  }
  return found;
}

describe("the PDF of a figure", () => {
  it("is a file whose table finds every object", async () => {
    const file = await scenePdf(SCENE, "Failed rules", font);
    const text = latin1(file);
    expect(text.startsWith("%PDF-1.5\n")).toBe(true);
    expect(text.endsWith("%%EOF\n")).toBe(true);
    const tableAt = Number(/startxref\n(\d+)\n/.exec(text)![1]);
    expect(text.slice(tableAt, tableAt + 4)).toBe("xref");
    const offsets = [...text.slice(tableAt).matchAll(/(\d{10}) 00000 n /g)].map((match) => Number(match[1]));
    expect(offsets.length).toBeGreaterThan(8);
    offsets.forEach((offset, index) => expect(text.slice(offset).startsWith(`${index + 1} 0 obj\n`), `object ${index + 1}`).toBe(true));
  });

  it("has one page as large as the figure, and its title", async () => {
    const text = latin1(await scenePdf(SCENE, "Failed rules", font));
    expect(text).toContain("/MediaBox [0 0 360 150]");
    expect(text).toContain("/Count 1");
    expect(text).toContain(`/Title <FEFF${Buffer.from("Failed rules", "utf16le").swap16().toString("hex").toUpperCase()}>`);
    const pages = /\/Type \/Page \/Parent (\d+) 0 R/.exec(text)![1];
    expect(text).toContain(`${pages} 0 obj\n<< /Type /Pages`);
  });

  it("embeds the font and says which character each glyph is", async () => {
    const file = await scenePdf(SCENE, "Failed rules", font);
    const text = latin1(file);
    const unpacked = streams(file);
    const fontFile = Number(/\/FontFile2 (\d+) 0 R/.exec(text)![1]);
    expect(unpacked.get(fontFile)).toHaveLength(font.bytes.length);
    const unicode = unpacked.get(Number(/\/ToUnicode (\d+) 0 R/.exec(text)![1]))!;
    for (const char of "VesslShar(n)") {
      const glyph = font.glyphOf(char.charCodeAt(0)).toString(16).padStart(4, "0").toUpperCase();
      expect(unicode).toContain(`<${glyph}> <${char.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}>`);
    }
  });

  it("draws vector paths, their opacity, and text on its baseline", async () => {
    const file = await scenePdf(SCENE, "Failed rules", font);
    const content = [...streams(file).values()].find((stream) => stream.includes(" cm\n"))!;
    expect(content.startsWith("0.75 0 0 -0.75 0 150 cm")).toBe(true);
    expect(content).toContain("10 10 m\n50 10 l\n60 10 60 30 50 30 c\nh\nB");
    expect(content).toContain("/GS1 gs");
    expect(latin1(file)).toContain("/GS1 << /Type /ExtGState /ca 0.35 >>");
    const width = [..."Vessels (n)"].reduce((sum, char) => sum + font.widthOf(font.glyphOf(char.charCodeAt(0))), 0);
    expect(content).toContain(`1 0 0 -1 ${Number((240 - (width * 11) / 2000).toFixed(3))} 190 Tm`);
    expect(content).toContain("0 -1 -1 0 12 ");
  });

  it("writes a character the font lacks as its missing glyph", async () => {
    const scene: FigureScene = { ...SCENE, shapes: [{ kind: "text", x: 0, y: 10, text: "中", size: 11, color: "text", anchor: "start", rotated: false }] };
    const content = [...streams(await scenePdf(scene, "t", font)).values()].find((stream) => stream.includes(" cm\n"))!;
    expect(content).toContain("<0000> Tj");
  });
});

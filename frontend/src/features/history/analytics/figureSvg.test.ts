import { describe, expect, it } from "vitest";
import type { FigureScene } from "./figureScene";
import { pathData, sceneSvg } from "./figureSvg";

const SCENE: FigureScene = {
  width: 480,
  height: 200,
  hits: [],
  plots: [],
  shapes: [
    { kind: "path", commands: [["M", 10, 10.123456], ["L", 50, 10], ["Z"]], fill: "series-0", fillOpacity: 0.35, stroke: "text", strokeWidth: 1.25 },
    { kind: "text", x: 12, y: 100, text: 'a < b & "c"', size: 11, color: "muted", anchor: "middle", rotated: true },
  ],
};

describe("the SVG of a figure", () => {
  it("writes the commands of a path", () => {
    expect(pathData([["M", 1, 2], ["L", 3.14159, 4], ["C", 1, 2, 3, 4, 5, 6], ["Z"]])).toBe("M1 2L3.14 4C1 2 3 4 5 6Z");
  });

  it("is a file of its own with the size, the title and fixed colors on white", () => {
    const svg = sceneSvg(SCENE, "Runs & rules");
    expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(svg).toContain('width="480" height="200" viewBox="0 0 480 200"');
    expect(svg).toContain("<title>Runs &amp; rules</title>");
    expect(svg).toContain('<rect width="480" height="200" fill="#ffffff"/>');
    expect(svg).toContain('<path d="M10 10.12L50 10Z" fill="#257de0" fill-opacity="0.35" stroke="#0f172a" stroke-width="1.25"');
    expect(svg).not.toMatch(/var\(|class=|<style/);
  });

  it("escapes its texts and turns the ones of a vertical axis", () => {
    const svg = sceneSvg(SCENE, "t");
    expect(svg).toContain('transform="rotate(-90 12 100)">a &lt; b &amp; &quot;c&quot;</text>');
  });

  it("holds the font for the picture that is made of it", () => {
    expect(sceneSvg(SCENE, "t", { fontData: "data:font/ttf;base64,AAAA" })).toContain('@font-face{font-family:"DejaVu Sans";src:url(data:font/ttf;base64,AAAA)}');
  });

  it("takes other fonts, and leaves out the white behind it", () => {
    const svg = sceneSvg(SCENE, "t", { fonts: "'Times New Roman', serif", transparent: true });
    expect(svg).toContain(`font-family="'Times New Roman', serif">`);
    expect(svg).not.toContain("<rect");
  });
});

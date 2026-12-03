import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveBlob } from "../../../components/saveBlob";
import { exportScene, figureBlob, figuresZip, fileStem, saveDiagrams, saveFigure, saveFigures } from "./exportFigure";
import { figureDiagrams } from "./figureDiagrams";
import type { Figure } from "./figureTypes";

vi.mock("../../../components/saveBlob", () => ({ saveBlob: vi.fn() }));

const FONT = readFileSync(resolve(__dirname, "figure_font.ttf"));

const FIGURE: Figure = {
  id: "scene_success",
  title: "Success",
  note: "",
  series: [{ name: "Complete", slot: 0 }],
  panels: [{ kind: "line", x: { kind: "category", categories: ["2", "3"] }, y: { label: "Share", format: "percent" }, lines: [{ series: 0, points: [{ x: 0, y: 0.5 }, { x: 1, y: 1 }] }] }],
};

const bytesOf = async (blob: Blob) => Buffer.from(await blob.arrayBuffer()).toString("latin1");

/** The pictures the browser was asked to draw, and at what size. */
let drawn: { source: string; width: number; height: number }[] = [];

beforeEach(() => {
  drawn = [];
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(FONT)));
  // jsdom draws no pictures: the canvas answers a file that names its size
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: () => Promise.resolve() });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage: (image: HTMLImageElement, _x: number, _y: number, width: number, height: number) => drawn.push({ source: image.src, width, height }) }) as never
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done, type) => done(new Blob(["png"], { type })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(saveBlob).mockClear();
});

describe("the file of a figure", () => {
  it("has the same width whatever the page's, wider for a wide figure", () => {
    expect(exportScene(FIGURE).width).toBe(480);
    expect(exportScene({ ...FIGURE, wide: true }).width).toBe(720);
  });

  it("has the grid that was chosen for it, and the width that takes", async () => {
    const titles = ["A", "B", "C", "D", "E"];
    const five: Figure = { ...FIGURE, wide: true, columns: 3, panels: titles.map((title) => ({ ...FIGURE.panels[0]!, title })) };
    const widths = [1, 2, 3, 5].map((grid) => exportScene({ ...five, grid }).width);
    expect(widths.slice(0, 3)).toEqual([480, 720, 720]);
    expect(widths[3]).toBeGreaterThan(720);
    for (const format of ["svg", "paper_svg"] as const) {
      const files = await Promise.all([1, 5].map(async (grid) => bytesOf(await figureBlob({ ...five, grid }, format))));
      const heights = files.map((file) => Number(/ height="(\d+)"/.exec(file)![1]));
      expect(heights[0]).toBeGreaterThan(heights[1]! * 4);
      titles.forEach((title) => files.forEach((file) => expect(file).toContain(`>${title}</text>`)));
    }
  });

  it("is an SVG, one for a paper, a PDF or a PNG", async () => {
    const svg = await figureBlob(FIGURE, "svg");
    expect(svg.type).toBe("image/svg+xml");
    expect(await bytesOf(svg)).toContain("<title>Success</title>");
    const paper = await figureBlob(FIGURE, "paper_svg");
    expect(paper.type).toBe("image/svg+xml");
    expect(await bytesOf(paper)).toContain(`font-family="'Times New Roman', `);
    expect(await bytesOf(paper)).not.toContain("<rect");
    const pdf = await figureBlob(FIGURE, "pdf");
    expect(pdf.type).toBe("application/pdf");
    expect((await bytesOf(pdf)).startsWith("%PDF-")).toBe(true);
    expect((await figureBlob(FIGURE, "png")).type).toBe("image/png");
  });

  it("is a PNG of four pixels per pixel, drawn with the font of the layout", async () => {
    await figureBlob(FIGURE, "png");
    const scene = exportScene(FIGURE);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toMatchObject({ width: scene.width * 4, height: scene.height * 4 });
    expect(decodeURIComponent(drawn[0]!.source)).toContain("@font-face");
  });

  it("is named after the figure", async () => {
    await saveFigure(FIGURE, "svg");
    await saveFigure(FIGURE, "paper_svg");
    expect(vi.mocked(saveBlob).mock.calls.map(([blob, name]) => [blob.type, name])).toEqual([
      ["image/svg+xml", "scene_success.svg"],
      ["image/svg+xml", "scene_success_paper.svg"],
    ]);
  });
});

describe("the diagrams of a figure", () => {
  it("are files of one format in an archive named after the figure", async () => {
    const figure: Figure = { ...FIGURE, id: "by_group", panels: ["Rule 8", "Rule 16"].map((title) => ({ ...FIGURE.panels[0]!, title })) };
    await saveDiagrams(figure, figureDiagrams(figure), "paper_svg");
    const [blob, name] = vi.mocked(saveBlob).mock.calls[0]!;
    expect(name).toBe("by_group_paper_svg.zip");
    const archive = await JSZip.loadAsync(await blob.arrayBuffer());
    expect(Object.keys(archive.files).sort()).toEqual(["by_group_rule_16_paper.svg", "by_group_rule_8_paper.svg"]);
    const svg = await archive.file("by_group_rule_16_paper.svg")!.async("string");
    expect(svg).toContain("Rule 16");
    expect(svg).not.toContain("Rule 8");
  });
});

describe("the files of all figures", () => {
  it("are an archive with a folder per format", async () => {
    const archive = await JSZip.loadAsync(await (await figuresZip([FIGURE, { ...FIGURE, id: "scene_tries" }])).arrayBuffer());
    const names = Object.values(archive.files).flatMap((file) => (file.dir ? [] : [file.name]));
    expect(names.sort()).toEqual(["paper_svg/scene_success_paper.svg", "paper_svg/scene_tries_paper.svg", "pdf/scene_success.pdf", "pdf/scene_tries.pdf", "png/scene_success.png", "png/scene_tries.png", "svg/scene_success.svg", "svg/scene_tries.svg"]);
    expect(await archive.file("svg/scene_tries.svg")!.async("string")).toContain("<svg ");
  });

  it("are named after the campaign", async () => {
    await saveFigures([FIGURE], "Panamax MooS-IvP Campaign 2--4 vessels");
    expect(vi.mocked(saveBlob).mock.calls[0]![1]).toBe("panamax_moos_ivp_campaign_2_4_vessels_figures.zip");
    expect(fileStem("--")).toBe("campaign");
  });
});

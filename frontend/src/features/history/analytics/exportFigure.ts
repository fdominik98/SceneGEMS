import JSZip from "jszip";
import { saveBlob } from "../../../components/saveBlob";
import fontUrl from "./figure_font.ttf?url";
import { snakeCase } from "./figureDiagrams";
import { fillsPage } from "./figureGrid";
import { layoutFigure } from "./figureLayout";
import type { FigureScene } from "./figureScene";
import { sceneSvg } from "./figureSvg";
import type { Figure } from "./figureTypes";
import { PAPER_FONTS, paperScene } from "./paperFigure";
import { scenePdf } from "./pdfWriter";
import { readTrueType, type TrueTypeFont } from "./trueType";

export const FIGURE_FORMATS = ["svg", "paper_svg", "pdf", "png"] as const;
export type FigureFormat = (typeof FIGURE_FORMATS)[number];

/** What each format is called, how it looks and what its files end in. */
export const FORMAT_INFO: Record<FigureFormat, { label: string; tip: string; ending: string }> = {
  svg: { label: "SVG", tip: "The figure as on the page, on white", ending: ".svg" },
  paper_svg: { label: "Paper SVG", tip: "The figure for a paper: Times New Roman, larger text, little room around it, no background", ending: "_paper.svg" },
  pdf: { label: "PDF", tip: "The figure as on the page, with its font embedded", ending: ".pdf" },
  png: { label: "PNG", tip: "The figure as on the page, as a picture of 384 dots per inch", ending: ".png" },
};

/** The widths of the exported figures in CSS pixels, whatever the width of the page: 5 and 7.5 inches, or as wide as a chosen grid needs. */
const EXPORT_WIDTH = 480;
const WIDE_EXPORT_WIDTH = 720;
/** Pixels of the PNG per CSS pixel: 384 dots per inch. */
const PNG_SCALE = 4;

export function exportScene(figure: Figure): FigureScene {
  return layoutFigure(figure, fillsPage(figure) ? WIDE_EXPORT_WIDTH : EXPORT_WIDTH);
}

let fontLoad: Promise<TrueTypeFont> | null = null;

/** The font of the PDFs and PNGs, read once when the first one is made. */
export function loadFigureFont(): Promise<TrueTypeFont> {
  fontLoad ??= fetch(fontUrl)
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`The font of the figures did not load (${response.status})`);
      }
      return readTrueType(new Uint8Array(await response.arrayBuffer()));
    })
    .catch((error: unknown) => {
      // The next export tries again
      fontLoad = null;
      throw error;
    });
  return fontLoad;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

async function scenePng(scene: FigureScene, title: string): Promise<Blob> {
  const image = new Image();
  image.width = scene.width;
  image.height = scene.height;
  // An image has no fonts but its own: with the font in it, the PNG reads like the PDF on every machine
  const fontData = `data:font/ttf;base64,${base64((await loadFigureFont()).bytes)}`;
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sceneSvg(scene, title, { fontData }))}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(scene.width * PNG_SCALE);
  canvas.height = Math.round(scene.height * PNG_SCALE);
  const context = canvas.getContext("2d");
  if (context === null) {
    throw new Error("The browser cannot draw the figure");
  }
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob === null ? reject(new Error("The browser cannot write the figure as PNG")) : resolve(blob)), "image/png");
  });
}

/** A figure as a file of a format. */
export async function figureBlob(figure: Figure, format: FigureFormat): Promise<Blob> {
  switch (format) {
    case "svg":
      return new Blob([sceneSvg(exportScene(figure), figure.title)], { type: "image/svg+xml" });
    case "paper_svg":
      return new Blob([sceneSvg(paperScene(figure), figure.title, { fonts: PAPER_FONTS, transparent: true })], { type: "image/svg+xml" });
    case "pdf":
      return new Blob([(await scenePdf(exportScene(figure), figure.title, await loadFigureFont())) as BlobPart], { type: "application/pdf" });
    case "png":
      return scenePng(exportScene(figure), figure.title);
  }
}

export async function saveFigure(figure: Figure, format: FigureFormat): Promise<void> {
  saveBlob(await figureBlob(figure, format), `${figure.id}${FORMAT_INFO[format].ending}`);
}

/** Adds a figure to an archive, under its own name in a folder. */
async function addFile(zip: JSZip, folder: string, figure: Figure, format: FigureFormat): Promise<void> {
  const blob = await figureBlob(figure, format);
  zip.file(`${folder}${figure.id}${FORMAT_INFO[format].ending}`, await blob.arrayBuffer());
}

const zipBlob = (zip: JSZip) => zip.generateAsync({ type: "blob", compression: "DEFLATE" });

/** The figures in every format, a folder per format. */
export async function figuresZip(figures: readonly Figure[]): Promise<Blob> {
  const zip = new JSZip();
  for (const format of FIGURE_FORMATS) {
    for (const figure of figures) {
      await addFile(zip, `${format}/`, figure, format);
    }
  }
  return zipBlob(zip);
}

/** The diagrams of a figure in one format, each a file of its own in an archive named after the figure. */
export async function saveDiagrams(figure: Figure, diagrams: readonly Figure[], format: FigureFormat): Promise<void> {
  const zip = new JSZip();
  for (const diagram of diagrams) {
    await addFile(zip, "", diagram, format);
  }
  saveBlob(await zipBlob(zip), `${figure.id}_${format}.zip`);
}

/** A campaign's name as the name of a file. */
export function fileStem(name: string): string {
  return snakeCase(name) || "campaign";
}

export async function saveFigures(figures: readonly Figure[], campaignName: string): Promise<void> {
  saveBlob(await figuresZip(figures), `${fileStem(campaignName)}_figures.zip`);
}

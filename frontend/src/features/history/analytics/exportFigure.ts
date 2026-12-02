import JSZip from "jszip";
import { saveBlob } from "../../../components/saveBlob";
import fontUrl from "./figure_font.ttf?url";
import { layoutFigure, type FigureScene } from "./figureLayout";
import { sceneSvg } from "./figureSvg";
import type { Figure } from "./figureTypes";
import { scenePdf } from "./pdfWriter";
import { readTrueType, type TrueTypeFont } from "./trueType";

export const FIGURE_FORMATS = ["svg", "pdf", "png"] as const;
export type FigureFormat = (typeof FIGURE_FORMATS)[number];

/** The widths of the exported figures in CSS pixels, whatever the width of the page: 5 and 7.5 inches. */
const EXPORT_WIDTH = 480;
const WIDE_EXPORT_WIDTH = 720;
/** Pixels of the PNG per CSS pixel: 384 dots per inch. */
const PNG_SCALE = 4;

export function exportScene(figure: Figure): FigureScene {
  return layoutFigure(figure, figure.wide ? WIDE_EXPORT_WIDTH : EXPORT_WIDTH);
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
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sceneSvg(scene, title, fontData))}`;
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
  const scene = exportScene(figure);
  switch (format) {
    case "svg":
      return new Blob([sceneSvg(scene, figure.title)], { type: "image/svg+xml" });
    case "pdf":
      return new Blob([(await scenePdf(scene, figure.title, await loadFigureFont())) as BlobPart], { type: "application/pdf" });
    case "png":
      return scenePng(scene, figure.title);
  }
}

export async function saveFigure(figure: Figure, format: FigureFormat): Promise<void> {
  saveBlob(await figureBlob(figure, format), `${figure.id}.${format}`);
}

/** The figures in every format, a folder per format. */
export async function figuresZip(figures: readonly Figure[]): Promise<Blob> {
  const zip = new JSZip();
  for (const format of FIGURE_FORMATS) {
    for (const figure of figures) {
      const blob = await figureBlob(figure, format);
      zip.file(`${format}/${figure.id}.${format}`, await blob.arrayBuffer());
    }
  }
  return zip.generateAsync({ type: "blob", compression: "DEFLATE" });
}

/** A campaign's name as the name of a file. */
export function fileStem(name: string): string {
  const stem = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return stem === "" ? "campaign" : stem;
}

export async function saveFigures(figures: readonly Figure[], campaignName: string): Promise<void> {
  saveBlob(await figuresZip(figures), `${fileStem(campaignName)}_figures.zip`);
}

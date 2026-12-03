import { printColor } from "./figureColors";
import type { FigureScene, PathCommand, Shape } from "./figureScene";

/** Fonts of the exported SVG, none wider than the metrics the layout is made with (`textMetrics.ts`); the first one present is used. */
const EXPORT_FONTS = "DejaVu Sans, Arial, Helvetica, sans-serif";

export interface SvgOptions {
  /** A `data:` address of the font the layout is made with, put into the file. */
  fontData?: string;
  /** The fonts of the texts, the first one present is used. */
  fonts?: string;
  /** Without the white behind the figure: a page shows through. */
  transparent?: boolean;
}

function number(value: number): string {
  return String(Number(value.toFixed(2)));
}

/** The commands as the `d` attribute of an SVG path. */
export function pathData(commands: readonly PathCommand[]): string {
  return commands.map(([command, ...args]) => `${command}${args.map(number).join(" ")}`).join("");
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function shapeSvg(shape: Shape): string {
  if (shape.kind === "text") {
    const turn = shape.rotated ? ` transform="rotate(-90 ${number(shape.x)} ${number(shape.y)})"` : "";
    return `<text x="${number(shape.x)}" y="${number(shape.y)}" font-size="${shape.size}" text-anchor="${shape.anchor}" fill="${printColor(shape.color)}"${turn}>${escapeXml(shape.text)}</text>`;
  }
  const fill = shape.fill ? ` fill="${printColor(shape.fill)}"${shape.fillOpacity !== undefined ? ` fill-opacity="${shape.fillOpacity}"` : ""}` : ' fill="none"';
  const stroke = shape.stroke ? ` stroke="${printColor(shape.stroke)}" stroke-width="${shape.strokeWidth ?? 1}" stroke-linejoin="round" stroke-linecap="butt"` : "";
  return `<path d="${pathData(shape.commands)}"${fill}${stroke}/>`;
}

/** The drawing as an SVG file of its own: fixed colors on white, no style sheet, nothing to load. */
export function sceneSvg(scene: FigureScene, title: string, { fontData, fonts = EXPORT_FONTS, transparent = false }: SvgOptions = {}): string {
  const { width, height } = scene;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${number(width)}" height="${number(height)}" viewBox="0 0 ${number(width)} ${number(height)}" font-family="${fonts}">`,
    `<title>${escapeXml(title)}</title>`,
    ...(fontData ? [`<style>@font-face{font-family:"DejaVu Sans";src:url(${fontData})}</style>`] : []),
    ...(transparent ? [] : [`<rect width="${number(width)}" height="${number(height)}" fill="${printColor("surface")}"/>`]),
    ...scene.shapes.map(shapeSvg),
    "</svg>",
    "",
  ].join("\n");
}

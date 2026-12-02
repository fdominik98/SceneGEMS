import { printRgb } from "./figureColors";
import type { FigureScene, PathCommand, Shape, TextShape } from "./figureLayout";
import type { TrueTypeFont } from "./trueType";

/** CSS pixels to PDF points. */
const POINTS_PER_PIXEL = 0.75;
const FONT_NAME = "SCGEMS+DejaVuSans";

function number(value: number): string {
  return String(Number(value.toFixed(3)));
}

function latin1(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff);
}

function hex4(value: number): string {
  return value.toString(16).padStart(4, "0").toUpperCase();
}

/** The bytes compressed as PDF's FlateDecode reads them, or null where the browser has no compression. */
async function deflate(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined") {
    return null;
  }
  const { readable, writable } = new CompressionStream("deflate");
  const writer = writable.getWriter();
  // Written while it is read: the stream takes only so much before what it made is taken from it
  const [packed] = await Promise.all([new Response(readable).arrayBuffer(), writer.write(bytes as BufferSource), writer.close()]);
  return new Uint8Array(packed);
}

function pathOperators(commands: readonly PathCommand[]): string {
  return commands
    .map((command) => {
      switch (command[0]) {
        case "M":
          return `${number(command[1])} ${number(command[2])} m`;
        case "L":
          return `${number(command[1])} ${number(command[2])} l`;
        case "C":
          return `${command.slice(1).map((value) => number(value as number)).join(" ")} c`;
        default:
          return "h";
      }
    })
    .join("\n");
}

/** The text as glyphs of the font, and the characters they stand for, so the text can be found and copied. */
function encode(content: string, font: TrueTypeFont, used: Map<number, number>): { glyphs: string; width: number } {
  let glyphs = "";
  let width = 0;
  for (const char of content) {
    const codePoint = char.codePointAt(0) ?? 0;
    const glyph = font.glyphOf(codePoint);
    used.set(glyph, codePoint);
    glyphs += hex4(glyph);
    width += font.widthOf(glyph);
  }
  return { glyphs, width };
}

function textOperators(shape: TextShape, font: TrueTypeFont, used: Map<number, number>): string {
  const { glyphs, width } = encode(shape.text, font, used);
  const before = ((shape.anchor === "start" ? 0 : shape.anchor === "middle" ? 0.5 : 1) * width * shape.size) / 1000;
  const color = printRgb(shape.color).map(number).join(" ");
  // The page is drawn from the top down, so the glyphs are turned over, and a rotated text reads upwards
  const matrix = shape.rotated ? `0 -1 -1 0 ${number(shape.x)} ${number(shape.y + before)}` : `1 0 0 -1 ${number(shape.x - before)} ${number(shape.y)}`;
  return `BT ${color} rg /F1 ${number(shape.size)} Tf ${matrix} Tm <${glyphs}> Tj ET`;
}

function shapeOperators(shape: Shape, font: TrueTypeFont, used: Map<number, number>, alphas: Map<number, string>): string {
  if (shape.kind === "text") {
    return textOperators(shape, font, used);
  }
  const lines: string[] = ["q"];
  if (shape.fill && shape.fillOpacity !== undefined && shape.fillOpacity < 1) {
    const name = alphas.get(shape.fillOpacity) ?? `GS${alphas.size + 1}`;
    alphas.set(shape.fillOpacity, name);
    lines.push(`/${name} gs`);
  }
  if (shape.fill) {
    lines.push(`${printRgb(shape.fill).map(number).join(" ")} rg`);
  }
  if (shape.stroke) {
    lines.push(`${printRgb(shape.stroke).map(number).join(" ")} RG ${number(shape.strokeWidth ?? 1)} w 1 j`);
  }
  lines.push(pathOperators(shape.commands), shape.fill && shape.stroke ? "B" : shape.fill ? "f" : shape.stroke ? "S" : "n", "Q");
  return lines.join("\n");
}

function toUnicode(used: ReadonlyMap<number, number>): string {
  const entries = [...used].sort((a, b) => a[0] - b[0]).map(([glyph, codePoint]) => `<${hex4(glyph)}> <${hex4(codePoint)}>`);
  const blocks: string[] = [];
  for (let at = 0; at < entries.length; at += 100) {
    const block = entries.slice(at, at + 100);
    blocks.push(`${block.length} beginbfchar\n${block.join("\n")}\nendbfchar`);
  }
  return [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange",
    ...blocks,
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  ].join("\n");
}

/** The title as PDF stores a text of any characters: UTF-16 with a byte order mark, in hexadecimal. */
function pdfText(content: string): string {
  return `<FEFF${[...Array(content.length).keys()].map((at) => hex4(content.charCodeAt(at))).join("")}>`;
}

/**
 * The drawing as a PDF file of one page as large as the figure: vector paths, and text in the font the file embeds, so
 * it can be placed in a paper at any size and passes a check for embedded fonts.
 */
export async function scenePdf(scene: FigureScene, title: string, font: TrueTypeFont): Promise<Uint8Array> {
  const used = new Map<number, number>();
  const alphas = new Map<number, string>();
  const [width, height] = [scene.width * POINTS_PER_PIXEL, scene.height * POINTS_PER_PIXEL];
  const content = [`${POINTS_PER_PIXEL} 0 0 -${POINTS_PER_PIXEL} 0 ${number(height)} cm`, ...scene.shapes.map((shape) => shapeOperators(shape, font, used, alphas))].join("\n");
  const widths = [...used.keys()].sort((a, b) => a - b).map((glyph) => `${glyph} [${font.widthOf(glyph)}]`);

  const objects: Uint8Array[][] = [];
  const add = (...parts: (string | Uint8Array)[]): number => {
    objects.push(parts.map((part) => (typeof part === "string" ? latin1(part) : part)));
    return objects.length;
  };
  const addStream = async (bytes: Uint8Array, entries = ""): Promise<number> => {
    const packed = await deflate(bytes);
    const body = packed ?? bytes;
    return add(`<< /Length ${body.length}${packed ? " /Filter /FlateDecode" : ""}${entries} >>\nstream\n`, body, "\nendstream");
  };

  const contentId = await addStream(latin1(content));
  const fileId = await addStream(font.bytes, ` /Length1 ${font.bytes.length}`);
  const unicodeId = await addStream(latin1(toUnicode(used)));
  const descriptorId = add(
    `<< /Type /FontDescriptor /FontName /${FONT_NAME} /Flags 4 /FontBBox [${font.box.join(" ")}] /ItalicAngle 0 /Ascent ${font.ascent} /Descent ${font.descent} /CapHeight ${font.ascent} /StemV 80 /FontFile2 ${fileId} 0 R >>`
  );
  const cidFontId = add(
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${FONT_NAME} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptorId} 0 R /DW 600 /W [${widths.join(" ")}] /CIDToGIDMap /Identity >>`
  );
  const fontId = add(`<< /Type /Font /Subtype /Type0 /BaseFont /${FONT_NAME} /Encoding /Identity-H /DescendantFonts [${cidFontId} 0 R] /ToUnicode ${unicodeId} 0 R >>`);
  const states = [...alphas].map(([alpha, name]) => `/${name} << /Type /ExtGState /ca ${number(alpha)} >>`).join(" ");
  // The page's parent is the object after it
  const pageId = add(
    `<< /Type /Page /Parent ${objects.length + 2} 0 R /MediaBox [0 0 ${number(width)} ${number(height)}] /Resources << /Font << /F1 ${fontId} 0 R >> /ExtGState << ${states} >> >> /Contents ${contentId} 0 R >>`
  );
  const pagesId = add(`<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`);
  const catalogId = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  const infoId = add(`<< /Title ${pdfText(title)} /Creator (SceneGEMS) >>`);

  // The second line marks the file as binary for what transfers it
  const chunks: Uint8Array[] = [latin1("%PDF-1.5\n%âãÏÓ\n")];
  let length = chunks[0]!.length;
  const push = (chunk: Uint8Array) => {
    chunks.push(chunk);
    length += chunk.length;
  };
  const offsets = objects.map((parts, index) => {
    const at = length;
    push(latin1(`${index + 1} 0 obj\n`));
    parts.forEach(push);
    push(latin1("\nendobj\n"));
    return at;
  });
  const tableAt = length;
  push(latin1(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`));
  push(latin1(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${tableAt}\n%%EOF\n`));

  const file = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    file.set(chunk, at);
    at += chunk.length;
  }
  return file;
}

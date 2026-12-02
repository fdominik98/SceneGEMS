/** What a PDF needs to know of the TrueType font it embeds: its glyphs by character, their widths and its measures. */
export interface TrueTypeFont {
  bytes: Uint8Array;
  /** Units of the measures in 1000 of the font size, as PDF counts them. */
  ascent: number;
  descent: number;
  box: [number, number, number, number];
  /** The glyph of a character; 0, the missing glyph, for one the font does not have. */
  glyphOf: (codePoint: number) => number;
  /** The width of a glyph. */
  widthOf: (glyph: number) => number;
}

function readCharacterMap(view: DataView, start: number): Map<number, number> {
  const map = new Map<number, number>();
  const count = view.getUint16(start + 2);
  for (let index = 0; index < count; index += 1) {
    const at = start + view.getUint32(start + 4 + index * 8 + 4);
    if (view.getUint16(at) !== 4) {
      continue;
    }
    const segments = view.getUint16(at + 6) / 2;
    for (let segment = 0; segment < segments; segment += 1) {
      const end = view.getUint16(at + 14 + segment * 2);
      const first = view.getUint16(at + 16 + (segments + segment) * 2);
      const delta = view.getUint16(at + 16 + (2 * segments + segment) * 2);
      const offsetAt = at + 16 + (3 * segments + segment) * 2;
      const offset = view.getUint16(offsetAt);
      for (let code = first; code <= end && code !== 0xffff; code += 1) {
        const glyph = offset === 0 ? (code + delta) & 0xffff : view.getUint16(offsetAt + offset + (code - first) * 2);
        if (glyph !== 0) {
          map.set(code, offset === 0 ? glyph : (glyph + delta) & 0xffff);
        }
      }
    }
    return map;
  }
  throw new Error("The font has no character map of format 4");
}

/** Reads a TrueType file (`.ttf`). */
export function readTrueType(bytes: Uint8Array): TrueTypeFont {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tables = new Map<string, number>();
  const count = view.getUint16(4);
  for (let index = 0; index < count; index += 1) {
    const at = 12 + index * 16;
    tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), view.getUint32(at + 8));
  }
  const table = (name: string): number => {
    const at = tables.get(name);
    if (at === undefined) {
      throw new Error(`The font has no ${name} table`);
    }
    return at;
  };
  const head = table("head");
  const hhea = table("hhea");
  const hmtx = table("hmtx");
  const scale = 1000 / view.getUint16(head + 18);
  const measured = view.getUint16(hhea + 34);
  const characters = readCharacterMap(view, table("cmap"));
  const signed = (at: number) => Math.round(view.getInt16(at) * scale);
  return {
    bytes,
    ascent: signed(hhea + 4),
    descent: signed(hhea + 6),
    box: [signed(head + 36), signed(head + 38), signed(head + 40), signed(head + 42)],
    glyphOf: (codePoint) => characters.get(codePoint) ?? 0,
    // The glyphs past the measured ones are as wide as the last of them
    widthOf: (glyph) => Math.round(view.getUint16(hmtx + Math.min(glyph, measured - 1) * 4) * scale),
  };
}

/** The sans serif of the page and the files, and the serif of the figures for a paper. */
export type FigureTypeface = "sans" | "serif";

/**
 * How wide a text is, from the advance widths of the font a figure is laid out with, in thousandths of the font size for
 * the characters 32 to 126. The layout needs no canvas for it. The sans serif is the font of the exported files (DejaVu
 * Sans, `figure_font.ttf`); the fonts of the page are narrower, so what fits here fits there. The serif is Times New
 * Roman, whose widths Times and Liberation Serif share.
 */
const SANS_WIDTHS = [
  318, 401, 460, 838, 636, 950, 780, 275, 390, 390, 500, 838, 318, 361, 318, 337, 636, 636, 636, 636, 636, 636, 636, 636, 636, 636, 337, 337, 838, 838, 838, 531, 1000, 684, 686, 698, 770, 632, 575, 775, 752, 295, 295,
  656, 557, 863, 748, 787, 603, 787, 695, 635, 611, 732, 684, 989, 685, 611, 685, 390, 337, 390, 838, 500, 500, 613, 635, 550, 635, 615, 352, 635, 634, 278, 278, 579, 278, 974, 634, 612, 635, 635, 411, 521, 392, 634,
  592, 818, 592, 592, 525, 636, 337, 636, 838,
];
const SERIF_WIDTHS = [
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444, 921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389,
  722, 611, 889, 722, 722, 556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500, 333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500, 500, 500, 333, 389, 278, 500,
  500, 722, 500, 500, 444, 480, 200, 480, 541,
];
const OTHER_WIDTH = 640;

export function textWidth(text: string, size: number, typeface: FigureTypeface = "sans"): number {
  const widths = typeface === "serif" ? SERIF_WIDTHS : SANS_WIDTHS;
  let width = 0;
  for (const char of text) {
    width += widths[(char.codePointAt(0) ?? 0) - 32] ?? OTHER_WIDTH;
  }
  return (width * size) / 1000;
}

/** The text in lines no wider than `maxWidth`, broken between words; a word wider than that stays whole. */
export function wrapText(text: string, maxWidth: number, size: number, typeface: FigureTypeface = "sans"): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const longer = line === "" ? word : `${line} ${word}`;
    if (line !== "" && textWidth(longer, size, typeface) > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = longer;
    }
  }
  return [...lines, line];
}

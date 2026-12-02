/**
 * How wide a text is, from the advance widths of the font the exported figures use (DejaVu Sans, `figure_font.ttf`), in
 * thousandths of the font size for the characters 32 to 126. The layout needs no canvas for it, and the fonts of the page
 * are narrower, so what fits here fits there.
 */
const WIDTHS = [
  318, 401, 460, 838, 636, 950, 780, 275, 390, 390, 500, 838, 318, 361, 318, 337, 636, 636, 636, 636, 636, 636, 636, 636, 636, 636, 337, 337, 838, 838, 838, 531, 1000, 684, 686, 698, 770, 632, 575, 775, 752, 295, 295,
  656, 557, 863, 748, 787, 603, 787, 695, 635, 611, 732, 684, 989, 685, 611, 685, 390, 337, 390, 838, 500, 500, 613, 635, 550, 635, 615, 352, 635, 634, 278, 278, 579, 278, 974, 634, 612, 635, 635, 411, 521, 392, 634,
  592, 818, 592, 592, 525, 636, 337, 636, 838,
];
const OTHER_WIDTH = 640;

export function textWidth(text: string, size: number): number {
  let width = 0;
  for (const char of text) {
    width += WIDTHS[(char.codePointAt(0) ?? 0) - 32] ?? OTHER_WIDTH;
  }
  return (width * size) / 1000;
}

/** The text in lines no wider than `maxWidth`, broken between words; a word wider than that stays whole. */
export function wrapText(text: string, maxWidth: number, size: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const longer = line === "" ? word : `${line} ${word}`;
    if (line !== "" && textWidth(longer, size) > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = longer;
    }
  }
  return [...lines, line];
}

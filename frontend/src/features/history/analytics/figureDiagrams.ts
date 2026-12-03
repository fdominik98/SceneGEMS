import { sideAxis } from "./figureAxes";
import type { Figure } from "./figureTypes";

/** A name as a part of the name of a file: lower case letters, digits and underscores. */
export function snakeCase(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * The panels of a figure as figures of their own, to be shown and saved one by one; none for a figure of one panel. They
 * keep the legend and the value scale of the figure, so they can stand beside each other.
 */
export function figureDiagrams(figure: Figure): Figure[] {
  if (figure.panels.length < 2) {
    return [];
  }
  const ids = new Set<string>();
  return figure.panels.map((panel, index) => {
    const named = [figure.id, snakeCase(panel.title ?? "")].filter((part) => part !== "").join("_");
    // Titles may differ in what the name of a file leaves out
    const id = ids.has(named) || named === figure.id ? `${named}_${index + 1}` : named;
    ids.add(id);
    return {
      ...figure,
      id,
      title: `${figure.title}, ${panel.title ?? `diagram ${index + 1}`}`,
      panels: [panel],
      scaledWith: figure.panels,
      columns: undefined,
      // Names down the left take as much room as beside another panel
      wide: figure.wide && sideAxis(panel) !== null,
    };
  });
}

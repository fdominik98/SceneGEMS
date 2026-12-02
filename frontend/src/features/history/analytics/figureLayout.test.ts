import { describe, expect, it } from "vitest";
import { hitAt, layoutFigure, markerPath, MIN_VIOLIN_VALUES, type FigureScene, type PathShape, type TextShape } from "./figureLayout";
import type { Figure, LinePanel, ViolinPanel } from "./figureTypes";
import { textWidth } from "./textMetrics";

function linePanel(overrides: Partial<LinePanel> = {}): LinePanel {
  return {
    kind: "line",
    x: { kind: "category", label: "Vessels", categories: ["2", "3", "4"] },
    y: { label: "Share", format: "percent" },
    lines: [{ series: 0, points: [{ x: 0, y: 0.5, detail: "1 of 2" }, { x: 1, y: 0.25 }, { x: 2, y: 1 }] }],
    ...overrides,
  };
}

function violinPanel(overrides: Partial<ViolinPanel> = {}): ViolinPanel {
  return { kind: "violin", x: { categories: ["2", "3"], notes: ["n = 6", null] }, y: { label: "Time (s)", format: "seconds" }, groups: [{ category: 0, series: 0, values: [1, 2, 3, 4, 5, 9] }], ...overrides };
}

function figure(panels: Figure["panels"], names: string[] = ["Runs"], overrides: Partial<Figure> = {}): Figure {
  return { id: "f", title: "A figure", note: "", series: names.map((name, slot) => ({ name, slot })), panels, ...overrides };
}

const textsOf = (scene: FigureScene) => scene.shapes.filter((shape): shape is TextShape => shape.kind === "text");
const pathsOf = (scene: FigureScene, color: string) => scene.shapes.filter((shape): shape is PathShape => shape.kind === "path" && (shape.stroke === color || shape.fill === color));
const words = (scene: FigureScene) => textsOf(scene).map((shape) => shape.text);

/** Every text with the box it covers. */
function boxes(scene: FigureScene): { text: string; left: number; right: number; y: number }[] {
  return textsOf(scene)
    .filter((shape) => !shape.rotated)
    .map((shape) => {
      const width = textWidth(shape.text, shape.size);
      const left = shape.x - (shape.anchor === "start" ? 0 : shape.anchor === "middle" ? width / 2 : width);
      return { text: shape.text, left, right: left + width, y: shape.y };
    });
}

function expectInside(scene: FigureScene): void {
  for (const box of boxes(scene)) {
    expect(box.left, box.text).toBeGreaterThanOrEqual(-0.5);
    expect(box.right, box.text).toBeLessThanOrEqual(scene.width + 0.5);
    expect(box.y, box.text).toBeLessThanOrEqual(scene.height);
  }
}

describe("a line figure", () => {
  it("draws the axes with their titles, a line and a marker per value", () => {
    const scene = layoutFigure(figure([linePanel()]), 480);
    expect(words(scene)).toEqual(expect.arrayContaining(["0%", "100%", "Share", "Vessels", "2", "3", "4"]));
    const [line, ...markers] = pathsOf(scene, "series-0");
    expect(line!.commands.map(([command]) => command)).toEqual(["M", "L", "L"]);
    expect(markers).toHaveLength(3);
    expectInside(scene);
  });

  it("leaves a gap where a value is missing, and marks a value no line reaches", () => {
    const scene = layoutFigure(figure([linePanel({ lines: [{ series: 0, points: [{ x: 0, y: 0.5 }, { x: 1, y: null }, { x: 2, y: 1 }] }] })]), 480);
    const shapes = pathsOf(scene, "series-0");
    expect(shapes[0]!.commands.map(([command]) => command)).toEqual(["M", "M"]);
    expect(shapes.slice(1)).toHaveLength(2);
    expect(scene.hits.map((hit) => hit.title)).toEqual(["2", "4"]);
  });

  it("holds a value until the next one when it is stepped, without a marker per point", () => {
    const points = Array.from({ length: 40 }, (_, x) => ({ x, y: x }));
    const scene = layoutFigure(figure([linePanel({ x: { kind: "value", label: "Time (h)", format: "hours", domain: [0, 39] }, y: { label: "Tasks", format: "number" }, lines: [{ series: 0, points }], stepped: true })]), 480);
    const drawn = pathsOf(scene, "series-0");
    expect(drawn).toHaveLength(1);
    expect(drawn[0]!.commands).toHaveLength(1 + 2 * 39);
    expect(words(scene)).toContain("Time (h)");
  });

  it("tells the values of every series at a place", () => {
    const scene = layoutFigure(figure([linePanel({ lines: [{ series: 0, points: [{ x: 0, y: 0.5, detail: "1 of 2" }] }, { series: 1, points: [{ x: 0, y: 0.25 }] }] })], ["Gazebo", "Kinematic"]), 480);
    const hit = scene.hits[0]!;
    expect(hit.title).toBe("2");
    expect(hit.rows).toEqual([
      { series: 0, label: "Gazebo", value: "50% (1 of 2)" },
      { series: 1, label: "Kinematic", value: "25%" },
    ]);
    expect(hitAt(scene, hit.anchorX, hit.anchorY)).toBe(hit);
    expect(hitAt(scene, -5, -5)).toBeNull();
  });

  it("puts long category names down the left when it is horizontal", () => {
    const categories = ["16: Give-Way Vessel Takes Early and Substantial Action", "17(a)(i): Stand-On Vessel Keeps Course and Speed"];
    const scene = layoutFigure(figure([linePanel({ horizontal: true, x: { kind: "category", categories }, lines: [{ series: 0, points: [{ x: 0, y: 0.5 }, { x: 1, y: 0.1 }] }] })]), 720);
    expect(words(scene).join(" ")).toContain("17(a)(i): Stand-On Vessel Keeps Course and Speed");
    expect(textsOf(scene).some((shape) => shape.rotated)).toBe(false);
    expectInside(scene);
  });
});

describe("a violin figure", () => {
  it("draws the density with its middle half and median, and the counts under the categories", () => {
    const scene = layoutFigure(figure([violinPanel()]), 480);
    expect(words(scene)).toContain("n = 6");
    expect(pathsOf(scene, "series-0")).toHaveLength(1);
    expect(pathsOf(scene, "text")).toHaveLength(2);
    expect(scene.hits[0]).toMatchObject({ title: "2", rows: [{ label: "Values", value: "6" }, { label: "Median", value: "3.5 s" }, { label: "Middle half", value: "2.25 s to 4.75 s" }, { label: "Range", value: "1 s to 9 s" }, { label: "Mean", value: "4 s" }] });
  });

  it("draws few values one by one", () => {
    const values = Array.from({ length: MIN_VIOLIN_VALUES - 1 }, (_, index) => index + 1);
    const scene = layoutFigure(figure([violinPanel({ groups: [{ category: 0, series: 0, values }] })]), 480);
    // Each value, and the median
    expect(pathsOf(scene, "series-0")).toHaveLength(values.length + 1);
    expect(scene.hits).toHaveLength(1);
  });

  it("marks values that are all the same without a density", () => {
    const scene = layoutFigure(figure([violinPanel({ groups: [{ category: 0, series: 0, values: [3, 3, 3, 3, 3, 3] }] })]), 480);
    expect(pathsOf(scene, "series-0")).toHaveLength(1);
    expect(scene.hits[0]!.rows[0]).toMatchObject({ value: "6" });
  });

  it("shows no value of zero on a log axis and nothing for a group without values", () => {
    const scene = layoutFigure(figure([violinPanel({ y: { label: "Time (s)", format: "seconds", log: true }, groups: [{ category: 0, series: 0, values: [0, 2, 3, 4, 5, 6] }, { category: 1, series: 0, values: [0] }] })]), 480);
    expect(scene.hits).toHaveLength(1);
    expect(scene.hits[0]!.rows[0]).toMatchObject({ value: "5" });
  });

  it("puts the series of a category beside each other", () => {
    const values = [1, 2, 3, 4, 5, 6];
    const scene = layoutFigure(figure([violinPanel({ groups: [{ category: 0, series: 0, values }, { category: 0, series: 1, values }] })], ["Gazebo", "Kinematic"]), 480);
    const [first, second] = scene.hits;
    expect(first!.x + first!.width).toBeLessThanOrEqual(second!.x + 0.01);
    expect(second!.title).toBe("2, Kinematic");
  });
});

describe("the figure as a whole", () => {
  it("has a legend for two series or more", () => {
    expect(words(layoutFigure(figure([linePanel()], ["Alone"]), 480))).not.toContain("Alone");
    expect(words(layoutFigure(figure([linePanel()], ["Gazebo", "Kinematic"]), 480))).toEqual(expect.arrayContaining(["Gazebo", "Kinematic"]));
  });

  it("wraps a legend wider than the figure", () => {
    const names = ["Design space exploration", "Scene generation", "Trajectory generation", "Simulation", "Post hoc monitoring"];
    const scene = layoutFigure(figure([linePanel()], names), 480);
    const rows = new Set(textsOf(scene).filter((shape) => names.includes(shape.text)).map((shape) => shape.y));
    expect(rows.size).toBeGreaterThan(1);
    expectInside(scene);
  });

  it("colors a series by its slot, not by its place", () => {
    const scene = layoutFigure({ ...figure([linePanel()]), series: [{ name: "Run 2", slot: 1 }] }, 480);
    expect(pathsOf(scene, "series-1").length).toBeGreaterThan(0);
    expect(pathsOf(scene, "series-0")).toHaveLength(0);
  });

  it("gives every series a marker of its own form", () => {
    const forms = [0, 1, 2, 3, 4].map((slot) => JSON.stringify(markerPath(slot, 0, 0)));
    expect(new Set(forms).size).toBe(5);
  });

  it("keeps panels with long titles and many categories beside each other inside the figure", () => {
    const titles = ["8(b): Course Held After the Manoeuvre", "16: Give-Way Vessel Takes Early and Substantial Action", "17(a)(i): Stand-On Vessel Keeps Course and Speed", "15: No Crossing Ahead"];
    const categories = ["HO", "CrG", "CrS", "OtP", "OtS", "OvP", "OvS"];
    const panels = titles.map((title) => linePanel({ title, x: { kind: "category", label: "Encounter type in the FEC", categories } }));
    const scene = layoutFigure(figure(panels, ["Gazebo", "Kinematic"], { columns: 3 }), 720);
    expectInside(scene);
    // The categories of a panel do not touch
    const row = boxes(scene).filter((box) => categories.includes(box.text));
    const firstRow = row.filter((box) => box.y === row[0]!.y).sort((a, b) => a.left - b.left);
    firstRow.slice(1).forEach((box, index) => expect(box.left).toBeGreaterThan(firstRow[index]!.right));
    // Three beside each other, the fourth below
    expect(new Set(textsOf(scene).filter((shape) => shape.rotated).map((shape) => shape.y)).size).toBe(2);
    expect(scene.hits[0]!.title).toBe(`${titles[0]}: HO`);
  });

  it("stacks panels that have no room beside each other", () => {
    const panels = [linePanel({ title: "Any vessel" }), linePanel({ title: "Own ship" })];
    const wide = layoutFigure(figure(panels, ["Runs"], { columns: 2 }), 480);
    const narrow = layoutFigure(figure(panels, ["Runs"], { columns: 2 }), 300);
    expect(narrow.height).toBeGreaterThan(wide.height);
  });

  it("shares the value scale between its panels", () => {
    const panels = [10, 100].map((y) => linePanel({ y: { label: "n", format: "number" }, lines: [{ series: 0, points: [{ x: 0, y }] }] }));
    const ticks = textsOf(layoutFigure(figure(panels, ["Runs"], { columns: 2 }), 480)).filter((shape) => shape.text === "100");
    expect(ticks).toHaveLength(2);
  });
});

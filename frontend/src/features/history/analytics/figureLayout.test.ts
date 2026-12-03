import { describe, expect, it } from "vitest";
import { boxes, extentOf, figureOf, pathsOf, textAt, textsOf, textsOutside, words } from "../../../test/fixtures/figures";
import { MIN_VIOLIN_VALUES } from "./drawViolins";
import { layoutFigure } from "./figureLayout";
import { hitAt, markerPath, type FigureScene } from "./figureScene";
import type { BarPanel, LinePanel, MapPanel, ScatterPanel, ViolinPanel } from "./figureTypes";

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

function expectInside(scene: FigureScene): void {
  expect(textsOutside(scene)).toEqual([]);
}

describe("a line figure", () => {
  it("draws the axes with their titles, a line and a marker per value", () => {
    const scene = layoutFigure(figureOf([linePanel()]), 480);
    expect(words(scene)).toEqual(expect.arrayContaining(["0%", "100%", "Share", "Vessels", "2", "3", "4"]));
    const [line, ...markers] = pathsOf(scene, "series-0");
    expect(line!.commands.map(([command]) => command)).toEqual(["M", "L", "L"]);
    expect(markers).toHaveLength(3);
    expectInside(scene);
  });

  it("leaves a gap where a value is missing, and marks a value no line reaches", () => {
    const scene = layoutFigure(figureOf([linePanel({ lines: [{ series: 0, points: [{ x: 0, y: 0.5 }, { x: 1, y: null }, { x: 2, y: 1 }] }] })]), 480);
    const shapes = pathsOf(scene, "series-0");
    expect(shapes[0]!.commands.map(([command]) => command)).toEqual(["M", "M"]);
    expect(shapes.slice(1)).toHaveLength(2);
    expect(scene.hits.map((hit) => hit.title)).toEqual(["2", "4"]);
  });

  it("holds a value until the next one when it is stepped, without a marker per point", () => {
    const points = Array.from({ length: 40 }, (_, x) => ({ x, y: x }));
    const scene = layoutFigure(figureOf([linePanel({ x: { kind: "value", label: "Time (h)", format: "hours", domain: [0, 39] }, y: { label: "Tasks", format: "number" }, lines: [{ series: 0, points }], stepped: true })]), 480);
    const drawn = pathsOf(scene, "series-0");
    expect(drawn).toHaveLength(1);
    expect(drawn[0]!.commands).toHaveLength(1 + 2 * 39);
    expect(words(scene)).toContain("Time (h)");
  });

  it("tells the values of every series at a place", () => {
    const scene = layoutFigure(figureOf([linePanel({ lines: [{ series: 0, points: [{ x: 0, y: 0.5, detail: "1 of 2" }] }, { series: 1, points: [{ x: 0, y: 0.25 }] }] })], ["Gazebo", "Kinematic"]), 480);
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
    const scene = layoutFigure(figureOf([linePanel({ horizontal: true, x: { kind: "category", categories }, lines: [{ series: 0, points: [{ x: 0, y: 0.5 }, { x: 1, y: 0.1 }] }] })]), 720);
    expect(words(scene).join(" ")).toContain("17(a)(i): Stand-On Vessel Keeps Course and Speed");
    expect(textsOf(scene).some((shape) => shape.rotated)).toBe(false);
    expectInside(scene);
  });
});

describe("a violin figure", () => {
  it("draws the density with its middle half and median, and the counts under the categories", () => {
    const scene = layoutFigure(figureOf([violinPanel()]), 480);
    expect(words(scene)).toContain("n = 6");
    expect(pathsOf(scene, "series-0")).toHaveLength(1);
    expect(pathsOf(scene, "text")).toHaveLength(2);
    expect(scene.hits[0]).toMatchObject({ title: "2", rows: [{ label: "Values", value: "6" }, { label: "Median", value: "3.5 s" }, { label: "Middle half", value: "2.25 s to 4.75 s" }, { label: "Range", value: "1 s to 9 s" }, { label: "Mean", value: "4 s" }] });
  });

  it("draws few values one by one", () => {
    const values = Array.from({ length: MIN_VIOLIN_VALUES - 1 }, (_, index) => index + 1);
    const scene = layoutFigure(figureOf([violinPanel({ groups: [{ category: 0, series: 0, values }] })]), 480);
    // Each value, and the median
    expect(pathsOf(scene, "series-0")).toHaveLength(values.length + 1);
    expect(scene.hits).toHaveLength(1);
  });

  it("marks values that are all the same without a density", () => {
    const scene = layoutFigure(figureOf([violinPanel({ groups: [{ category: 0, series: 0, values: [3, 3, 3, 3, 3, 3] }] })]), 480);
    expect(pathsOf(scene, "series-0")).toHaveLength(1);
    expect(scene.hits[0]!.rows[0]).toMatchObject({ value: "6" });
  });

  it("shows no value of zero on a log axis and nothing for a group without values", () => {
    const scene = layoutFigure(figureOf([violinPanel({ y: { label: "Time (s)", format: "seconds", log: true }, groups: [{ category: 0, series: 0, values: [0, 2, 3, 4, 5, 6] }, { category: 1, series: 0, values: [0] }] })]), 480);
    expect(scene.hits).toHaveLength(1);
    expect(scene.hits[0]!.rows[0]).toMatchObject({ value: "5" });
  });

  it("puts the series of a category beside each other", () => {
    const values = [1, 2, 3, 4, 5, 6];
    const scene = layoutFigure(figureOf([violinPanel({ groups: [{ category: 0, series: 0, values }, { category: 0, series: 1, values }] })], ["Gazebo", "Kinematic"]), 480);
    const [first, second] = scene.hits;
    expect(first!.x + first!.width).toBeLessThanOrEqual(second!.x + 0.01);
    expect(second!.title).toBe("2, Kinematic");
  });
});

describe("the figure as a whole", () => {
  it("has a legend for two series or more", () => {
    expect(words(layoutFigure(figureOf([linePanel()], ["Alone"]), 480))).not.toContain("Alone");
    expect(words(layoutFigure(figureOf([linePanel()], ["Gazebo", "Kinematic"]), 480))).toEqual(expect.arrayContaining(["Gazebo", "Kinematic"]));
  });

  it("has a legend for a state on its own", () => {
    const states = { series: [{ name: "Complete", slot: 2, state: true as const }] };
    expect(words(layoutFigure(figureOf([linePanel()], [], states), 480))).toContain("Complete");
  });

  it("wraps a legend wider than the figure", () => {
    const names = ["Design space exploration", "Scene generation", "Trajectory generation", "Simulation", "Post hoc monitoring"];
    const scene = layoutFigure(figureOf([linePanel()], names), 480);
    const rows = new Set(textsOf(scene).filter((shape) => names.includes(shape.text)).map((shape) => shape.y));
    expect(rows.size).toBeGreaterThan(1);
    expectInside(scene);
  });

  it("colors a series by its slot, not by its place", () => {
    const scene = layoutFigure(figureOf([linePanel()], [], { series: [{ name: "Run 2", slot: 1 }] }), 480);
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
    const scene = layoutFigure(figureOf(panels, ["Gazebo", "Kinematic"], { columns: 3 }), 720);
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
    const wide = layoutFigure(figureOf(panels, ["Runs"], { columns: 2 }), 480);
    const narrow = layoutFigure(figureOf(panels, ["Runs"], { columns: 2 }), 300);
    expect(narrow.height).toBeGreaterThan(wide.height);
  });

  it("breaks the title of a vertical axis longer than its plot", () => {
    const label = "Share of trajectory sets with a failure of any of their vessels";
    const scene = layoutFigure(figureOf([linePanel({ y: { label, format: "percent" } })]), 480);
    const title = textsOf(scene).filter((shape) => shape.rotated);
    expect(title).toHaveLength(2);
    expect(title.map((shape) => shape.text).join(" ")).toBe(label);
    expect(title[0]!.x).toBeLessThan(title[1]!.x);
    expectInside(scene);
  });

  it("gives every line of a name down the left its room", () => {
    const name = "16: Give-Way Vessel Takes Early and Substantial Action in Every Encounter It Has With Any Other Vessel";
    const scene = layoutFigure(figureOf([linePanel({ horizontal: true, x: { kind: "category", categories: [name, name] }, lines: [{ series: 0, points: [{ x: 0, y: 0.5 }] }] })]), 360);
    const baselines = textsOf(scene)
      .filter((shape) => shape.anchor === "end")
      .map((shape) => shape.y);
    expect(baselines.length).toBeGreaterThanOrEqual(8);
    baselines.slice(1).forEach((y, index) => expect(y - baselines[index]!).toBeGreaterThanOrEqual(11));
  });

  it("shares the value scale between its panels", () => {
    const panels = [10, 100].map((y) => linePanel({ y: { label: "n", format: "number" }, lines: [{ series: 0, points: [{ x: 0, y }] }] }));
    const ticks = textsOf(layoutFigure(figureOf(panels, ["Runs"], { columns: 2 }), 480)).filter((shape) => shape.text === "100");
    expect(ticks).toHaveLength(2);
  });

  it("has the marks of its panels in the legend: lines, blocks or dots", () => {
    const bars: BarPanel = { kind: "bar", x: { kind: "category", categories: ["a"] }, y: { label: "n", format: "number" }, bars: [{ series: 0, points: [{ x: 0, y: 1 }] }] };
    const dots: ScatterPanel = { kind: "scatter", x: { label: "x", format: "number" }, y: { label: "y", format: "number" }, points: [{ series: 0, x: 1, y: 1, name: "a" }] };
    // The second series has no marks but the one of the legend
    const second = (panel: BarPanel | ScatterPanel | LinePanel) => pathsOf(layoutFigure(figureOf([panel], ["First", "Second"]), 480), "series-1").map((shape) => extentOf(shape).right - extentOf(shape).left);
    expect(second(bars)).toEqual([12]);
    expect(second(linePanel({ stacked: true }))).toEqual([12]);
    expect(second(dots)).toHaveLength(1);
    expect(second(dots)[0]).toBeLessThan(10);
    expect(second(linePanel())[0]).toBe(20);
  });

  it("draws a series that stands for nothing in a gray", () => {
    const scene = layoutFigure(figureOf([linePanel()], [], { series: [{ name: "Waiting", slot: 0, neutral: 2 }] }), 480);
    expect(pathsOf(scene, "neutral-2").length).toBeGreaterThan(0);
    expect(pathsOf(scene, "series-0")).toHaveLength(0);
  });

  it("writes the names panels beside each other share down the left once", () => {
    const panels = ["Gazebo", "Kinematic"].map((title) => linePanel({ title, horizontal: true, x: { kind: "category", categories: ["Rule 8", "Rule 16"] }, lines: [{ series: 0, points: [{ x: 0, y: 0.5 }] }] }));
    const scene = layoutFigure(figureOf(panels, ["Runs"], { columns: 2 }), 720);
    expect(words(scene).filter((word) => word === "Rule 16")).toHaveLength(1);
    expect(words(scene).filter((word) => word === "100%")).toHaveLength(2);
    expectInside(scene);
    // Their plots are of one width and side by side
    const [first, second] = [0, 1].map((at) => scene.hits[at]!);
    expect(first!.width).toBeCloseTo(second!.width);
    expect(first!.x + first!.width).toBeLessThan(second!.x);
    expect(textAt(scene, "Kinematic").x).toBeCloseTo(second!.x);
    // One below the other, and with names of their own, each has them
    expect(words(layoutFigure(figureOf(panels, ["Runs"], { columns: 2 }), 300)).filter((word) => word === "Rule 16")).toHaveLength(2);
    const other = [panels[0]!, linePanel({ ...panels[1], x: { kind: "category", categories: ["Rule 8", "Rule 16", "Rule 17"] } })];
    expect(words(layoutFigure(figureOf(other, ["Runs"], { columns: 2 }), 720)).filter((word) => word === "Rule 16")).toHaveLength(2);
  });

  it("has no more values along the bottom of a wide plot than can be taken in", () => {
    const wide = layoutFigure(figureOf([linePanel({ horizontal: true, x: { kind: "category", categories: ["a"] }, y: { label: "n", format: "number" }, lines: [{ series: 0, points: [{ x: 0, y: 1000 }] }] })]), 1600);
    expect(words(wide).filter((word) => /^[\d,]+$/.test(word)).length).toBeLessThanOrEqual(11);
  });

  it("has a key to the color of a map with the values of its ends", () => {
    const map: MapPanel = { kind: "map", rows: { categories: ["Rule 8"] }, columns: { categories: ["2"] }, value: { label: "Share of the runs", format: "percent", domain: [0, 1] }, cells: [] };
    const scene = layoutFigure(figureOf([map]), 480);
    expect(words(scene)).toEqual(expect.arrayContaining(["Share of the runs", "0%", "100%"]));
    const strengths = pathsOf(scene, "series-0").map((shape) => shape.fillOpacity!);
    expect(strengths).toHaveLength(6);
    expect(strengths).toEqual([...strengths].sort((a, b) => a - b));
    expect(strengths.at(-1)).toBe(1);
    expect(textAt(scene, "0%").y).toBe(textAt(scene, "Share of the runs").y);
    // Below its name where there is no room beside it
    const narrow = layoutFigure(figureOf([{ ...map, value: { ...map.value, label: "Share of the judged runs of the group that failed" } }]), 260);
    expect(textAt(narrow, "0%").y).toBeGreaterThan(textsOf(narrow)[0]!.y);
    expectInside(narrow);
  });
});

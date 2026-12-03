import { describe, expect, it } from "vitest";
import { layoutFigure } from "./figureLayout";
import type { FigureScene, PathShape, TextShape } from "./figureScene";
import { PAPER_STYLE, SCREEN_STYLE } from "./figureStyle";
import type { BarPanel, Figure, LinePanel, MapPanel, ScatterPanel, ViolinPanel } from "./figureTypes";
import { paperFigure, paperScene } from "./paperFigure";
import { textWidth } from "./textMetrics";

const COUNTS = [0, 0, 0, 1, 1, 1, 2, 2, 3, 4, 6];

const violins: ViolinPanel = {
  kind: "violin",
  x: { categories: ["MooS-IvP Gazebo", "MooS-IvP Kinematic"], label: "Run" },
  y: { label: "Failed rules per run", format: "number" },
  groups: [0, 1].flatMap((category) => [0, 1].map((series) => ({ category, series, values: COUNTS }))),
};

const lines = (title: string, overrides: Partial<LinePanel> = {}): LinePanel => ({
  kind: "line",
  title,
  x: { kind: "category", label: "Vessels of the FEC", categories: ["2", "3", "4"] },
  y: { label: "Runs without a failed rule", format: "percent" },
  lines: [{ series: 0, points: [0.1, 0.5, 1].map((y, x) => ({ x, y })) }],
  ...overrides,
});

function figure(panels: Figure["panels"], overrides: Partial<Figure> = {}): Figure {
  return {
    id: "f",
    title: "Failed rules per run",
    note: "",
    series: [
      { name: "Own ship", slot: 0 },
      { name: "Target ships", slot: 1 },
    ],
    panels,
    ...overrides,
  };
}

const textsOf = (scene: FigureScene) => scene.shapes.filter((shape): shape is TextShape => shape.kind === "text");
const words = (scene: FigureScene) => textsOf(scene).map((shape) => shape.text);
const textAt = (scene: FigureScene, content: string) => textsOf(scene).find((shape) => shape.text === content)!;
const gridsOf = (scene: FigureScene) => scene.shapes.filter((shape): shape is PathShape => shape.kind === "path" && shape.stroke === "grid");

/** The box of every text in Times New Roman. */
function boxes(scene: FigureScene) {
  return textsOf(scene).map((shape) => {
    const length = textWidth(shape.text, shape.size, "serif");
    const before = shape.anchor === "start" ? 0 : shape.anchor === "middle" ? length / 2 : length;
    return shape.rotated
      ? { text: shape.text, left: shape.x - shape.size * 0.7, right: shape.x + shape.size * 0.25, top: shape.y - (length - before), bottom: shape.y + before }
      : { text: shape.text, left: shape.x - before, right: shape.x - before + length, top: shape.y - shape.size * 0.7, bottom: shape.y + shape.size * 0.25 };
  });
}

function expectInside(scene: FigureScene): void {
  for (const box of boxes(scene)) {
    expect(box.left, box.text).toBeGreaterThanOrEqual(-0.5);
    expect(box.right, box.text).toBeLessThanOrEqual(scene.width + 0.5);
    expect(box.top, box.text).toBeGreaterThanOrEqual(-0.5);
    expect(box.bottom, box.text).toBeLessThanOrEqual(scene.height + 0.5);
  }
}

/** No text is drawn over another one. */
function expectApart(scene: FigureScene): void {
  const all = boxes(scene);
  all.forEach((a, index) =>
    all.slice(index + 1).forEach((b) => {
      const over = Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
      expect(over, `${a.text} over ${b.text}`).toBe(false);
    })
  );
}

describe("a figure for a paper", () => {
  it("writes the vessels in lower case, as legend and as title of a panel, and nothing else", () => {
    const paper = paperFigure(figure([lines("Any vessel"), lines("Own ship"), lines("16: Early Action")]));
    expect(paper.series.map((series) => series.name)).toEqual(["own ship", "target ships"]);
    expect(paper.panels.map((panel) => panel.title)).toEqual(["any vessel", "own ship", "16: Early Action"]);
    expect(paperFigure(figure([violins], { series: [{ name: "MooS-IvP Gazebo", slot: 0 }] })).series[0]!.name).toBe("MooS-IvP Gazebo");
    expect(words(paperScene(figure([violins])))).toEqual(expect.arrayContaining(["own ship", "target ships", "Failed rules per run", "Run"]));
  });

  it("has larger texts than the page's, at the width of a column or of the page", () => {
    const scene = paperScene(figure([violins]));
    expect(scene.width).toBe(430);
    expect(paperScene(figure([violins], { wide: true })).width).toBe(720);
    expect(textAt(scene, "Failed rules per run").size).toBe(16);
    expect(textAt(scene, "MooS-IvP Gazebo").size).toBe(16);
    expect(textAt(scene, "6").size).toBe(14);
    expect(PAPER_STYLE.tickSize).toBeGreaterThan(SCREEN_STYLE.tickSize);
  });

  it("has the grid that was chosen for it, with every text inside and apart", () => {
    const names = ["8(b): Course Held After the Manoeuvre", "8(c): No New Situation While Manoeuvring", "16: Give-Way Vessel Takes Early and Substantial Action", "17(a)(i): Stand-On Vessel Keeps Course and Speed", "17(c): Stand-On Vessel Does Not Turn to Port"];
    const overTime = (title: string): LinePanel => lines(title, { x: { kind: "value", label: "Time since the start (h)", format: "hours", domain: [0.27, 1.265], exact: true }, y: { label: "Memory in use (GB)", format: "number", domain: [0, 31.3] }, lines: [{ series: 0, points: [{ x: 0.27, y: 2 }, { x: 1.265, y: 30 }] }] });
    for (const panel of [lines, overTime]) {
      for (const grid of [1, 2, 3, 4, 5]) {
        const scene = paperScene(figure(names.map((name) => panel(name)), { wide: true, columns: 3, grid }));
        expect(new Set(scene.plots.map(({ box }) => Math.round(box.x))).size).toBe(grid);
        expect(scene.width).toBe(grid === 1 ? 430 : Math.max(720, scene.width));
        expectInside(scene);
        expectApart(scene);
      }
    }
  });

  it("leaves little room around the plot and at the ends of its axis", () => {
    const scene = paperScene(figure([violins]));
    expectInside(scene);
    expectApart(scene);
    const [first] = gridsOf(scene);
    const [start, end] = first!.commands.map((command) => command[1] as number);
    expect(start!).toBeLessThan(40);
    expect(scene.width - end!).toBeLessThanOrEqual(4);
    const reach = scene.hits.map((hit) => [hit.x, hit.x + hit.width] as const);
    expect(reach[0]![0] - start!).toBeLessThan(20);
    expect(end! - reach.at(-1)![1]).toBeLessThan(20);
    const lowest = Math.max(...boxes(scene).map((box) => box.bottom));
    expect(scene.height - lowest).toBeLessThan(6);
  });

  it("pulls the categories of a line to the ends of the axis, where their names have room", () => {
    const wide = paperScene(figure([lines("", { x: { kind: "category", categories: ["2", "3", "4"], notes: ["n = 36", "n = 36", "n = 36"] } })]));
    expectInside(wide);
    expectApart(wide);
    const spacing = textAt(wide, "3").x - textAt(wide, "2").x;
    expect(spacing).toBeGreaterThan(430 / 3);
    const named = paperScene(figure([lines("", { x: { kind: "category", categories: ["Scene generation", "Trajectory generation", "Simulation"] } })]));
    expectInside(named);
    expectApart(named);
  });

  it("draws the values of panels beside each other once, with a plot of one width each", () => {
    const panels = [lines("Any vessel"), lines("Own ship")];
    const scene = paperScene(figure(panels, { columns: 2 }));
    expect(words(scene).filter((word) => word === "100%")).toHaveLength(1);
    expect(words(scene).filter((word) => word === "Runs without a failed rule")).toHaveLength(1);
    expect(words(layoutFigure(figure(panels, { columns: 2 }), 480)).filter((word) => word === "100%")).toHaveLength(2);
    const widths = new Set(gridsOf(scene).map((grid) => ((grid.commands[1]![1] as number) - (grid.commands[0]![1] as number)).toFixed(2)));
    expect(widths.size).toBe(1);
    expectInside(scene);
    expectApart(scene);
    // Over two rows every row has its values
    expect(words(paperScene(figure([...panels, ...panels], { columns: 2 }))).filter((word) => word === "100%")).toHaveLength(2);
  });

  it("keeps many panels with long titles and many categories inside and apart", () => {
    const titles = ["8(b): Course Held After the Manoeuvre", "16: Give-Way Vessel Takes Early and Substantial Action", "17(a)(i): Stand-On Vessel Keeps Course and Speed", "15: No Crossing Ahead"];
    const categories = ["HO", "CrG", "CrS", "OtP", "OtS", "OvP", "OvS"];
    const panels = titles.map((title) => lines(title, { x: { kind: "category", label: "Encounter type in the FEC", categories }, y: { label: "Share of trajectory sets", format: "percent" } }));
    const scene = paperScene(figure(panels, { columns: 4, wide: true }));
    expectInside(scene);
    expectApart(scene);
  });

  it("breaks the title of a vertical axis longer than its plot", () => {
    const label = "Share of trajectory sets with a failure of any of its vessels";
    const scene = paperScene(figure([lines("", { y: { label, format: "percent" } })]));
    const title = textsOf(scene).filter((shape) => shape.rotated);
    expect(title.length).toBeGreaterThan(1);
    expect(title.map((shape) => shape.text).join(" ")).toBe(label);
    expectInside(scene);
    expectApart(scene);
  });

  it("gives long names down the left and the last value along the bottom their room", () => {
    const categories = ["16: Give-Way Vessel Takes Early and Substantial Action in Every Encounter It Has", "17(a)(i): Stand-On Vessel Keeps Course and Speed", "8(c): Short"];
    const rules = lines("", { horizontal: true, x: { kind: "category", categories } });
    expectInside(paperScene(figure([rules], { wide: true })));
    expectApart(paperScene(figure([rules], { wide: true })));
    expectInside(paperScene(figure([rules])));
    const times = paperScene(figure([lines("", { x: { kind: "value", label: "Time of the scenario (s)", format: "seconds", domain: [0, 2000] }, lines: [{ series: 0, points: [{ x: 0, y: 0 }, { x: 2000, y: 1 }] }] })]));
    expect(words(times)).toContain("2,000");
    expectInside(times);
  });

  it("keeps the title of a single panel apart from the highest value under it", () => {
    for (const title of ["8(b): Course Held", "16: Give-Way Vessel Takes Early and Substantial Action in Every Encounter"]) {
      const scene = paperScene(figure([lines(title)]));
      expectInside(scene);
      expectApart(scene);
    }
  });

  it("keeps the texts of bars, dots and maps inside and apart", () => {
    const steps = ["Scene generation", "Trajectory generation", "Simulation"];
    const bars: BarPanel = {
      kind: "bar",
      x: { kind: "category", label: "Step", categories: ["All steps", ...steps], notes: ["n = 1,944", "n = 648", "n = 648", "n = 648"] },
      y: { label: "Share of the planned tasks", format: "percent" },
      bars: [0, 1].map((series) => ({ series, points: [0, 1, 2, 3].map((x) => ({ x, y: 0.5, label: "1,234" })) })),
    };
    const ended: BarPanel = { ...bars, y: { label: "Worker node time (h)", format: "hours" }, bars: [{ series: 0, points: [{ x: 0, y: 1234.5 }] }], ends: ["1,234.5 h", null, null, null] };
    const standing: BarPanel = { kind: "bar", x: { kind: "value", label: "Time since the start (h)", format: "hours", interval: 1, domain: [0, 24] }, y: { label: "Tasks", format: "number" }, bars: [{ series: 0, points: [{ x: 0, y: 100 }, { x: 23, y: 1 }] }] };
    const dots: ScatterPanel = { kind: "scatter", x: { label: "Simulated time (s)", format: "seconds", log: true }, y: { label: "Wall time (s)", format: "seconds", log: true }, points: [{ series: 0, x: 3, y: 1, name: "a" }, { series: 1, x: 2000, y: 900, name: "b" }] };
    const map: MapPanel = {
      kind: "map",
      rows: { categories: ["8(b): Course Held After the Manoeuvre", "16: Give-Way Vessel Takes Early and Substantial Action"] },
      columns: { label: "Encounter type in the FEC", categories: ["HO", "CrG", "CrS", "OtP", "OtS", "OvP", "OvS"] },
      value: { label: "Share of the judged runs", format: "percent", domain: [0, 1] },
      cells: [0, 1].flatMap((row) => Array.from({ length: 7 }, (_, column) => ({ row, column, value: column / 6 }))),
    };
    const coverage: MapPanel = {
      kind: "map",
      rows: { categories: steps },
      columns: { label: "FECs", bands: [{ label: "2 vessels", columns: 30 }, { label: "3 vessels", columns: 2 }, { label: "4 vessels", columns: 200 }] },
      value: { label: "Share of the planned tasks", format: "percent", domain: [0, 1] },
      cells: [{ row: 0, column: 0, value: 1, name: "FEC 1" }],
    };
    const areas = lines("", { stacked: true, x: { kind: "value", label: "Time (h)", format: "hours", domain: [0, 2] }, y: { label: "Tasks", format: "number" }, lines: [0, 1].map((series) => ({ series, points: [{ x: 0, y: 0 }, { x: 2, y: 700 }] })) });
    for (const panel of [bars, ended, standing, dots, map, coverage, areas]) {
      for (const wide of [false, true]) {
        const scene = paperScene(figure([panel], { wide }));
        expectInside(scene);
        expectApart(scene);
      }
    }
    for (const panel of [bars, map]) {
      const pair = paperScene(figure([{ ...panel, title: "MooS-IvP Gazebo" }, { ...panel, title: "MooS-IvP Kinematic" }], { wide: true, columns: 2 }));
      expectInside(pair);
      expectApart(pair);
    }
  });
});

import { describe, expect, it } from "vitest";
import { figureOf, textsOutside, words } from "../../../test/fixtures/figures";
import { exportScene } from "./exportFigure";
import { figureDiagrams, snakeCase } from "./figureDiagrams";
import type { LinePanel, MapPanel } from "./figureTypes";
import { paperScene } from "./paperFigure";

const panel = (title: string | undefined, y: number): LinePanel => ({
  kind: "line",
  title,
  x: { kind: "category", label: "Vessels of the FEC", categories: ["2", "3"] },
  y: { label: "Failed runs", format: "number" },
  lines: [0, 1].map((series) => ({ series, points: [{ x: 0, y }, { x: 1, y: 0 }] })),
});

const map = (title: string): MapPanel => ({
  kind: "map",
  title,
  rows: { categories: ["8(b): Course Held After the Manoeuvre"] },
  columns: { categories: ["2"] },
  value: { label: "Share", format: "percent" },
  cells: [{ row: 0, column: 0, value: 0.5 }],
});

describe("the diagrams of a figure", () => {
  const figure = figureOf([panel("8(b): Course Held", 100), panel("17(a)(i): Course and Speed", 3)], ["Gazebo", "Kinematic"], { id: "by_group", title: "Failed rules by group", wide: true, columns: 4 });
  const [first, second] = figureDiagrams(figure);

  it("are figures of one panel each, named after it", () => {
    expect(figureDiagrams(figure)).toHaveLength(2);
    expect(first).toMatchObject({ id: "by_group_8_b_course_held", title: "Failed rules by group, 8(b): Course Held", panels: [figure.panels[0]] });
    expect(second).toMatchObject({ id: "by_group_17_a_i_course_and_speed", panels: [figure.panels[1]] });
  });

  it("keep the title of their panel, the legend and the value scale of the figure", () => {
    for (const scene of [exportScene(second!), paperScene(second!)]) {
      expect(words(scene)).toEqual(expect.arrayContaining(["17(a)(i): Course and Speed", "Gazebo", "Kinematic", "100"]));
    }
    expect(words(exportScene({ ...second!, scaledWith: undefined }))).not.toContain("100");
    expect(textsOutside(exportScene(second!))).toEqual([]);
  });

  it("are as wide as a column, or as the page with names down their left", () => {
    expect([exportScene(first!).width, paperScene(first!).width]).toEqual([480, 430]);
    const [gazebo] = figureDiagrams(figureOf([map("Gazebo"), map("Kinematic")], ["Share"], { wide: true, columns: 2 }));
    expect([exportScene(gazebo!).width, paperScene(gazebo!).width]).toEqual([720, 720]);
    expect(textsOutside(exportScene(gazebo!))).toEqual([]);
  });

  it("have names of their own when their titles differ in nothing a file name has, or are missing", () => {
    const ids = figureDiagrams(figureOf([panel("Run A", 1), panel("run-a", 1), panel(undefined, 1), panel(undefined, 1)])).map((diagram) => diagram.id);
    expect(ids).toEqual(["f_run_a", "f_run_a_2", "f_3", "f_4"]);
  });

  it("are none for a figure of one panel", () => {
    expect(figureDiagrams(figureOf([panel("Alone", 1)]))).toEqual([]);
  });
});

describe("a part of the name of a file", () => {
  it("has lower case letters, digits and underscores", () => {
    expect(snakeCase("17(a)(i): Stand-On Vessel")).toBe("17_a_i_stand_on_vessel");
    expect(snakeCase("--")).toBe("");
  });
});

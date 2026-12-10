import { describe, expect, it } from "vitest";
import { inSections, OVERVIEW_SECTIONS, RULE_SECTIONS, SECTIONS, STEP_SECTIONS } from "./figureSections";
import type { Figure } from "./figureTypes";

const figure = (id: string, section?: string): Figure => ({ id, title: id, note: "", section, series: [], panels: [] });

describe("the sections of a view", () => {
  it("put the figures in the order of their sections, those of a section in their own order", () => {
    const figures = [figure("cost", SECTIONS.workerNodeTime), figure("speed", SECTIONS.vessels), figure("outcome", SECTIONS.outcome), figure("mass", SECTIONS.vessels)];
    expect(inSections(figures, STEP_SECTIONS).map((of) => of.id)).toEqual(["outcome", "speed", "mass", "cost"]);
  });

  it("put a figure of another section or of none last, in its order", () => {
    const figures = [figure("none"), figure("other", "Other"), figure("tasks", SECTIONS.tasksByState)];
    expect(inSections(figures, OVERVIEW_SECTIONS).map((of) => of.id)).toEqual(["tasks", "none", "other"]);
  });

  it("have each section in one view's order once", () => {
    for (const order of [OVERVIEW_SECTIONS, STEP_SECTIONS, RULE_SECTIONS]) {
      expect(new Set(order).size).toBe(order.length);
    }
  });
});

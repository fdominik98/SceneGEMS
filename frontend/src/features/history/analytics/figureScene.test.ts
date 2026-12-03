import { describe, expect, it } from "vitest";
import { extentOf } from "../../../test/fixtures/figures";
import { roundedBar, seriesColor, slotColor } from "./figureScene";

describe("the color of a series", () => {
  it("is that of its slot, or its gray", () => {
    expect(seriesColor({ name: "a", slot: 3 })).toBe(slotColor(3));
    expect(seriesColor({ name: "a", slot: 3, neutral: 1 })).toBe("neutral-1");
    expect(seriesColor(undefined)).toBe(slotColor(0));
  });
});

describe("a bar with a rounded end", () => {
  const box = { x: 10, y: 20, width: 40, height: 12 };
  const curves = (commands: ReturnType<typeof roundedBar>) => commands.filter(([command]) => command === "C").length;

  it("covers its box, with two round corners", () => {
    for (const end of ["top", "right"] as const) {
      const commands = roundedBar(box, end);
      expect(extentOf({ kind: "path", commands })).toEqual({ left: 10, right: 50, top: 20, bottom: 32 });
      expect(curves(commands)).toBe(2);
    }
  });

  it("is square when there is no room for them", () => {
    expect(curves(roundedBar({ ...box, width: 0.4 }, "right"))).toBe(0);
    expect(curves(roundedBar({ ...box, height: 0.4 }, "top"))).toBe(0);
  });
});

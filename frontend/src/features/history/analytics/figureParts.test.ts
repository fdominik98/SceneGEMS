import { describe, expect, it } from "vitest";
import { groupingNote, STATE_SERIES, stateBars } from "./figureParts";
import { byEncounter, byVessels } from "../../../test/fixtures/figures";

describe("what there is to say about the groups", () => {
  it("is nothing for the vessel counts", () => {
    expect(groupingNote(byVessels)).toBe("");
  });

  it("is the key to the encounter types and the FECs left out", () => {
    expect(groupingNote(byEncounter)).toBe("A FEC counts for every type it contains (HO: head-on; CrS: crossing, OS stands on). 1 FEC without known encounter types left out.");
  });
});

describe("the bars of states", () => {
  const parts = [
    { series: STATE_SERIES.complete, counts: [3, 0] },
    { series: STATE_SERIES.lost, counts: [0, 0] },
    { series: STATE_SERIES.waiting, counts: [1, 0] },
  ];

  it("leave out the states nothing is in", () => {
    expect(stateBars(parts, 2, "count").series).toEqual([STATE_SERIES.complete, STATE_SERIES.waiting]);
  });

  it("are the counts, or their shares of each row with the counts as labels", () => {
    expect(stateBars(parts, 2, "count").bars[1]).toEqual({ series: 1, points: [{ x: 0, y: 1, label: "1" }, { x: 1, y: 0, label: "0" }] });
    const shares = stateBars(parts, 2, "share");
    expect(shares.totals).toEqual([4, 0]);
    expect(shares.bars[0]!.points).toEqual([
      { x: 0, y: 0.75, detail: "3 of 4", label: "3" },
      { x: 1, y: null, detail: "0 of 0", label: "0" },
    ]);
  });
});

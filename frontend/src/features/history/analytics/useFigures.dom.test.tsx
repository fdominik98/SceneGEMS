import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { figureOf, line } from "../../../test/fixtures/figures";
import { useHistoryStore } from "../historyStore";
import { saveFigures } from "./exportFigure";
import type { LinePanel } from "./figureTypes";
import { useLaidOutFigures, useSaveFigures } from "./useFigures";

vi.mock("./exportFigure", async (importOriginal) => ({ ...(await importOriginal<typeof import("./exportFigure")>()), saveFigures: vi.fn() }));

const panel: LinePanel = { kind: "line", x: { kind: "category", categories: ["2"] }, y: { label: "Runs", format: "number" }, lines: [{ series: 0, points: [{ x: 0, y: 1 }] }] };
const several = figureOf([panel, panel, panel], ["Runs"], { id: "several", gridKey: "machine_use" });
const single = figureOf([panel], ["Runs"], { id: "single" });
const FIGURES = [several, single];

beforeEach(() => useHistoryStore.setState({ figureGrids: {} }));
afterEach(() => vi.mocked(saveFigures).mockReset());

describe("the figures with their grids", () => {
  it("are as they are until a grid is chosen, and then in it", () => {
    const { result } = renderHook(() => useLaidOutFigures(FIGURES));
    expect(result.current).toEqual(FIGURES);
    act(() => useHistoryStore.getState().setFigureGrid("machine_use", 2));
    expect(result.current.map((figure) => figure.grid)).toEqual([2, undefined]);
    expect(line(result.current[0]!)).toBe(panel);
    act(() => useHistoryStore.getState().setFigureGrid("machine_use", null));
    expect(result.current).toEqual(FIGURES);
  });
});

describe("saving figures in one archive", () => {
  it("is busy until it is done", async () => {
    let done = () => {};
    vi.mocked(saveFigures).mockReturnValueOnce(new Promise((resolve) => (done = () => resolve(undefined))));
    const { result } = renderHook(() => useSaveFigures(FIGURES, "a campaign"));
    let saving: Promise<void> = Promise.resolve();
    act(() => {
      saving = result.current.saveAll();
    });
    expect(result.current.busy).toBe(true);
    expect(saveFigures).toHaveBeenCalledWith(FIGURES, "a campaign");
    await act(async () => {
      done();
      await saving;
    });
    expect(result.current).toMatchObject({ busy: false, error: null });
  });

  it("says why they were not saved, until it is tried again", async () => {
    vi.mocked(saveFigures).mockRejectedValueOnce(new Error("no room"));
    const { result } = renderHook(() => useSaveFigures(FIGURES, "a campaign"));
    await act(() => result.current.saveAll());
    expect(result.current).toMatchObject({ busy: false, error: "The figures were not saved: no room" });
    await act(() => result.current.saveAll());
    expect(result.current.error).toBeNull();
  });
});

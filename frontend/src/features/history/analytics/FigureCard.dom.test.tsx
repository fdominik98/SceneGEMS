import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHistoryStore } from "../historyStore";
import { saveDiagrams, saveFigure } from "./exportFigure";
import { FigureCard } from "./FigureCard";
import { layoutFigure } from "./figureLayout";
import type { Figure } from "./figureTypes";

vi.mock("./exportFigure", async (importOriginal) => ({ ...(await importOriginal<typeof import("./exportFigure")>()), saveFigure: vi.fn(), saveDiagrams: vi.fn() }));

const FIGURE: Figure = {
  id: "rules",
  title: "Failed rules",
  note: "The share of the runs in which a rule failed.",
  series: [
    { name: "Gazebo", slot: 0 },
    { name: "Kinematic", slot: 1 },
  ],
  panels: [
    {
      kind: "line",
      x: { kind: "category", label: "Rule", categories: ["8(b)", "16"] },
      y: { label: "Share of runs", format: "percent" },
      lines: [
        { series: 0, points: [{ x: 0, y: 0.5, detail: "1 of 2" }, { x: 1, y: 1 }] },
        { series: 1, points: [{ x: 0, y: 0 }, { x: 1, y: 0.25 }] },
      ],
    },
  ],
};

beforeEach(() => useHistoryStore.setState({ figureGrids: {} }));
afterEach(() => [saveFigure, saveDiagrams].forEach((save) => vi.mocked(save).mockReset()));

describe("a figure of the analytics", () => {
  it("is drawn with its title and what it shows", () => {
    render(<FigureCard figure={FIGURE} />);
    expect(screen.getByRole("heading", { name: "Failed rules" })).toBeInTheDocument();
    expect(screen.getByText(FIGURE.note)).toBeInTheDocument();
    const drawing = screen.getByRole("img", { name: /Failed rules/ });
    expect(within(drawing).getByText("Share of runs")).toBeInTheDocument();
    expect(within(drawing).getByText("Kinematic")).toBeInTheDocument();
    expect(drawing.querySelectorAll("path").length).toBeGreaterThan(5);
  });

  it("tells the values of every series under the pointer until it leaves", () => {
    render(<FigureCard figure={FIGURE} />);
    const drawing = screen.getByRole("img", { name: /Failed rules/ });
    const hit = layoutFigure(FIGURE, 480).hits[0]!;
    // jsdom measures nothing: the drawing is as wide as it was laid out
    fireEvent.pointerMove(drawing, { clientX: hit.x + 3, clientY: hit.y + 3 });
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("8(b)");
    expect(tooltip).toHaveTextContent("Gazebo50% (1 of 2)");
    expect(tooltip).toHaveTextContent("Kinematic0%");
    fireEvent.pointerLeave(drawing);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("shows its numbers as a table instead", async () => {
    render(<FigureCard figure={FIGURE} />);
    await userEvent.click(screen.getByRole("button", { name: "Table" }));
    const table = screen.getByRole("table", { name: "The numbers of Failed rules" });
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Rule", "Gazebo", "Kinematic"]);
    expect(within(table).getByText("50% (1 of 2)")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Table", pressed: true }));
    expect(screen.getByRole("img")).toBeInTheDocument();
  });

  it("is saved in each format", async () => {
    render(<FigureCard figure={FIGURE} />);
    for (const format of ["SVG", "Paper SVG", "PDF", "PNG"]) {
      await userEvent.click(screen.getByRole("button", { name: `Save Failed rules as ${format}` }));
    }
    expect(vi.mocked(saveFigure).mock.calls).toEqual([
      [FIGURE, "svg"],
      [FIGURE, "paper_svg"],
      [FIGURE, "pdf"],
      [FIGURE, "png"],
    ]);
  });

  it("has no choice of diagrams or of a grid when it is one", () => {
    render(<FigureCard figure={FIGURE} />);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  describe("of several diagrams", () => {
    const BY_GROUP: Figure = { ...FIGURE, title: "Failed rules by group", wide: true, columns: 2, panels: ["8(b)", "16"].map((title) => ({ ...FIGURE.panels[0]!, title: `Rule ${title}` })) };
    const choose = async (option: string) => userEvent.selectOptions(choices(), option);
    const choices = () => screen.getByRole("combobox", { name: "Diagrams of Failed rules by group" });
    const drawn = () => within(screen.getByRole("img"));

    it("shows, lists and saves the one that is chosen", async () => {
      render(<FigureCard figure={BY_GROUP} />);
      expect(drawn().getByText("Rule 8(b)")).toBeInTheDocument();
      await choose("Rule 16");
      expect(drawn().getByText("Rule 16")).toBeInTheDocument();
      expect(drawn().queryByText("Rule 8(b)")).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Save Failed rules by group, Rule 16 as PDF" }));
      expect(vi.mocked(saveFigure).mock.calls[0]![0]).toMatchObject({ id: "rules_rule_16", panels: [BY_GROUP.panels[1]] });
      await userEvent.click(screen.getByRole("button", { name: "Table" }));
      expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(3);
      expect(screen.queryByRole("cell", { name: "Rule 8(b)" })).not.toBeInTheDocument();
    });

    it("saves each as a file, and shows them all", async () => {
      render(<FigureCard figure={BY_GROUP} />);
      await choose("Each diagram as a file");
      expect(drawn().getByText("Rule 8(b)")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Save each diagram of Failed rules by group as Paper SVG" }));
      const [figure, diagrams, format] = vi.mocked(saveDiagrams).mock.calls[0]!;
      expect([figure, diagrams.map((diagram) => diagram.id), format]).toEqual([BY_GROUP, ["rules_rule_8_b", "rules_rule_16"], "paper_svg"]);
      expect(saveFigure).not.toHaveBeenCalled();
      await choose("All diagrams in one");
      await userEvent.click(screen.getByRole("button", { name: "Save Failed rules by group as SVG" }));
      expect(vi.mocked(saveFigure).mock.calls).toEqual([[BY_GROUP, "svg"]]);
    });

    it("shows all of them when the chosen one is gone, and it again when it is back", async () => {
      const { rerender } = render(<FigureCard figure={BY_GROUP} />);
      await choose("Rule 16");
      rerender(<FigureCard figure={{ ...BY_GROUP, panels: ["8(b)", "17(b)"].map((title) => ({ ...FIGURE.panels[0]!, title: `Rule ${title}` })) }} />);
      expect(drawn().getByText("Rule 17(b)")).toBeInTheDocument();
      expect(choices()).toHaveDisplayValue("All diagrams in one");
      rerender(<FigureCard figure={BY_GROUP} />);
      expect(choices()).toHaveDisplayValue("Rule 16");
    });

    it("keeps the chosen one when the figure is of something else with the same diagrams", async () => {
      const { rerender } = render(<FigureCard figure={BY_GROUP} />);
      await choose("Rule 16");
      rerender(<FigureCard figure={{ ...BY_GROUP, id: "other", note: "Other numbers." }} />);
      expect(choices()).toHaveDisplayValue("Rule 16");
      expect(drawn().queryByText("Rule 8(b)")).not.toBeInTheDocument();
    });

    it("offers the grids they can be in, and remembers the chosen one until it is left to the figure again", async () => {
      render(<FigureCard figure={BY_GROUP} />);
      const grid = screen.getByRole("combobox", { name: "Grid of Failed rules by group" });
      expect(within(grid).getAllByRole("option").map((option) => option.textContent)).toEqual(["Automatic grid", "1 column, 2 rows", "2 columns, 1 row"]);
      expect(grid).toHaveDisplayValue("Automatic grid");
      await userEvent.selectOptions(grid, "1 column, 2 rows");
      expect(useHistoryStore.getState().figureGrids).toEqual({ rules: 1 });
      await userEvent.selectOptions(grid, "Automatic grid");
      expect(useHistoryStore.getState().figureGrids).toEqual({});
    });

    it("is drawn and saved in its grid, and has none to choose while one diagram is shown", async () => {
      const inGrid = { ...BY_GROUP, gridKey: "by_group", grid: 1 };
      const { rerender } = render(<FigureCard figure={BY_GROUP} />);
      const height = () => Number(screen.getByRole("img").getAttribute("height"));
      const beside = height();
      rerender(<FigureCard figure={inGrid} />);
      expect(height()).toBeGreaterThan(beside * 1.5);
      const grid = screen.getByRole("combobox", { name: /^Grid of/ });
      expect(grid).toHaveDisplayValue("1 column, 2 rows");
      await userEvent.selectOptions(grid, "2 columns, 1 row");
      expect(useHistoryStore.getState().figureGrids).toEqual({ by_group: 2 });
      await userEvent.click(screen.getByRole("button", { name: "Save Failed rules by group as SVG" }));
      expect(vi.mocked(saveFigure).mock.calls).toEqual([[inGrid, "svg"]]);
      await choose("Rule 16");
      expect(screen.queryByRole("combobox", { name: /^Grid of/ })).not.toBeInTheDocument();
    });
  });

  it("says why it was not saved", async () => {
    vi.mocked(saveFigure).mockRejectedValueOnce(new Error("The font of the figures did not load (404)"));
    render(<FigureCard figure={FIGURE} />);
    await userEvent.click(screen.getByRole("button", { name: "Save Failed rules as PDF" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The figure was not saved: The font of the figures did not load (404)");
  });
});

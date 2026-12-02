import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveFigure } from "./exportFigure";
import { FigureCard } from "./FigureCard";
import { layoutFigure } from "./figureLayout";
import type { Figure } from "./figureTypes";

vi.mock("./exportFigure", async (importOriginal) => ({ ...(await importOriginal<typeof import("./exportFigure")>()), saveFigure: vi.fn() }));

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

afterEach(() => vi.mocked(saveFigure).mockReset());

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
    for (const format of ["SVG", "PDF", "PNG"]) {
      await userEvent.click(screen.getByRole("button", { name: `Save Failed rules as ${format}` }));
    }
    expect(vi.mocked(saveFigure).mock.calls).toEqual([
      [FIGURE, "svg"],
      [FIGURE, "pdf"],
      [FIGURE, "png"],
    ]);
  });

  it("says why it was not saved", async () => {
    vi.mocked(saveFigure).mockRejectedValueOnce(new Error("The font of the figures did not load (404)"));
    render(<FigureCard figure={FIGURE} />);
    await userEvent.click(screen.getByRole("button", { name: "Save Failed rules as PDF" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The figure was not saved: The font of the figures did not load (404)");
  });
});

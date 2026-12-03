import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { classViewSchema } from "../../domain/cluster/schemas";
import { sampleClass } from "../../test/fixtures/clusterViews";
import { CoverageTable } from "./CoverageTable";

const fec = (overrides: Record<string, unknown>) => classViewSchema.parse(sampleClass(overrides));

function rowOf(name: string): HTMLElement {
  return screen.getByText(name).closest("tr") as HTMLElement;
}

describe("the coverage per FEC", () => {
  it("shows no budget left for an abandoned FEC, which the control node counts below zero", () => {
    render(
      <CoverageTable
        classes={[
          fec({ fec_id: "folder/spent", state: "abandoned", state_reason: "4 dropped or failed cases exceed the failure budget of 3", failure_budget: 3, failure_budget_left: -1 }),
          fec({ fec_id: "folder/none", state: "abandoned", state_reason: "1 dropped or failed cases exceed the failure budget of 0", failure_budget: 0, failure_budget_left: -1 }),
          fec({ fec_id: "folder/open", failure_budget: 5, failure_budget_left: 4 }),
        ]}
        runNames={["baseline"]}
      />
    );
    const spent = within(rowOf("spent")).getByText("0", { selector: "td.camp-num--bad" });
    expect(spent).toHaveTextContent("0 of 3");
    expect(within(rowOf("none")).getByText("0", { selector: "td.camp-num--bad" })).toHaveTextContent("0 of 0");
    expect(screen.queryByText(/-1/)).not.toBeInTheDocument();
    const open = within(rowOf("open")).getByText("4", { selector: "td" });
    expect(open).toHaveTextContent("4 of 5");
    expect(open).not.toHaveClass("camp-num--bad");
  });

  it("says why a FEC is open or abandoned, and keeps the reason of a complete one for the tooltip", () => {
    render(
      <CoverageTable
        classes={[
          fec({ fec_id: "folder/done", state: "complete", state_reason: "1 complete cases up to index 1" }),
          fec({ fec_id: "folder/spent", state: "abandoned", state_reason: "4 dropped or failed cases exceed the failure budget of 3", failure_budget: 3, failure_budget_left: -1 }),
        ]}
        runNames={[]}
      />
    );
    expect(screen.queryByText("1 complete cases up to index 1")).not.toBeInTheDocument();
    expect(within(rowOf("done")).getByText("Complete")).toHaveAttribute("title", "1 complete cases up to index 1");
    expect(within(rowOf("spent")).getByText("4 dropped or failed cases exceed the failure budget of 3")).toBeInTheDocument();
  });

  it("reads FECs without a budget of cases and shows a partial one, with no Budget left column", () => {
    // A control node with failure budgets per step replaces no case: its FECs carry no budget, and one can end partial
    const withoutBudget = (overrides: Record<string, unknown>) => {
      const raw = { ...sampleClass(overrides) } as Record<string, unknown>;
      delete raw.failure_budget;
      delete raw.failure_budget_left;
      return classViewSchema.parse(raw);
    };
    render(
      <CoverageTable
        classes={[
          withoutBudget({ fec_id: "folder/short", state: "partial", state_reason: "2 of 3 cases complete; every case ended", quota: 3, complete: 2, dropped: 1 }),
          withoutBudget({ fec_id: "folder/done", state: "complete", quota: 1, complete: 1 }),
        ]}
        runNames={[]}
      />
    );
    expect(within(rowOf("short")).getByText("Partial", { selector: ".camp-cell-class ~ td *" })).toBeInTheDocument();
    expect(within(rowOf("short")).getByText("2 of 3 cases complete; every case ended")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Partial 1" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /Budget left/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/unlimited|NaN/)).not.toBeInTheDocument();
  });

  it("offers no Partial filter while no FEC is partial", () => {
    render(<CoverageTable classes={[fec({ fec_id: "folder/open", failure_budget: 5, failure_budget_left: 4 })]} runNames={[]} />);
    expect(screen.queryByRole("button", { name: /^Partial/ })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /Budget left/ })).toBeInTheDocument();
  });

  it("shows per step what a FEC planned, completed, lost, has waiting and did not reach", () => {
    const coverage = (planned: number, complete: number, lost: number) => ({ planned, complete, lost, in_flight: 0, cancelled: 0, not_reached: planned - complete - lost });
    const raw = { ...sampleClass({ fec_id: "folder/tree", quota: undefined, replicas: 2, complete: 3, steps: { scene_generation: coverage(2, 2, 0), simulation: coverage(4, 1, 1) } }) } as Record<string, unknown>;
    delete raw.failure_budget;
    delete raw.failure_budget_left;
    const { rerender } = render(<CoverageTable classes={[classViewSchema.parse(raw)]} runNames={[]} steps={["scene_generation", "trajectory_generation", "simulation"]} />);
    const cells = within(rowOf("tree")).getAllByRole("cell").map((cell) => cell.textContent);
    // FEC, state and complete of planned, then a cell per step, which says what was lost and is in flight
    expect(cells.slice(2)).toEqual(["3 of 6", "2 of 2", "none", "1 of 42 waiting1 lost", "2 passed1 failed"]);
    expect(screen.getByRole("columnheader", { name: "Simulation" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /^(Lost|In flight)/ })).not.toBeInTheDocument();
    // Once the FEC or the entry has ended, what has not started is never reached
    rerender(<CoverageTable classes={[classViewSchema.parse({ ...raw, state: "partial" })]} runNames={[]} steps={["simulation"]} />);
    expect(rowOf("tree")).toHaveTextContent("1 lost2 not reached");
    rerender(<CoverageTable classes={[classViewSchema.parse(raw)]} runNames={[]} steps={["simulation"]} ended />);
    expect(rowOf("tree")).toHaveTextContent("1 lost2 not reached");
    expect(rowOf("tree")).not.toHaveTextContent("waiting");
  });

  it("has no step columns for a control node that reports no steps per FEC", () => {
    render(<CoverageTable classes={[fec({ fec_id: "folder/old" })]} runNames={[]} steps={["scene_generation"]} />);
    expect(screen.queryByRole("columnheader", { name: "Scene generation" })).not.toBeInTheDocument();
    expect(rowOf("old")).toHaveTextContent("3 of 10");
    // The lost tasks and those in flight have columns of their own then
    expect(screen.getByRole("columnheader", { name: /^Lost/ })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "In flight" })).toBeInTheDocument();
  });
});

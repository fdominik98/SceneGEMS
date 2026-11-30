import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { catalogStacksSchema } from "../../../domain/cluster/campaignApi";
import { sampleCatalogStacks } from "../../../test/fixtures/campaignCatalog";
import { parseReasons } from "./reasons";
import { RunsStep } from "./RunsStep";
import type { CatalogState } from "./stepTypes";
import { emptyRun, type WizardDraft } from "./wizardState";
import { StepHarness } from "./wizardTestHarness";
import { draftOf } from "./wizardTestData";

// The replicas of the simulation step beside the repeats of its runs. The stack picker has tests of its own.

const CATALOG: CatalogState = {
  classes: [],
  classesError: null,
  classesLoading: false,
  stacks: catalogStacksSchema.parse(sampleCatalogStacks),
  stacksError: null,
  stacksLoading: false,
  retry: () => undefined,
};

function setup(change: (draft: WizardDraft) => void = () => undefined, reasons = parseReasons([])) {
  const initial = draftOf((draft) => {
    draft.runs = [{ ...emptyRun("kinematic.replay", "post_hoc"), id: "r1" }];
    change(draft);
  });
  const seen: WizardDraft[] = [];
  render(<StepHarness Page={RunsStep} initial={initial} extra={{ catalog: CATALOG }} reasons={reasons} onDraft={(draft) => seen.push(draft)} />);
  const section = screen.getByRole("region", { name: "Replicas, tries and timeouts of the runs" });
  return { latest: () => seen[seen.length - 1], user: userEvent.setup(), section };
}

describe("the replicas of the Simulation page", () => {
  it("sets them for every run and shows the repeats beside them", async () => {
    const { latest, user, section } = setup((draft) => {
      draft.runs = [
        { ...emptyRun("kinematic.replay"), id: "r1" },
        { ...emptyRun("kinematic.usv_navigation"), id: "r2", repeats: 3 },
      ];
    });
    const replicas = within(section).getByRole("spinbutton", { name: "Replicas" });
    expect(replicas).toHaveValue(1);
    expect(within(section).getByRole("status", { name: "Repeats of the runs" })).toHaveTextContent("1 for run 1, 3 for run 2");
    await user.clear(replicas);
    await user.type(replicas, "4");
    expect(latest().execution.replicas).toBe(4);
    expect(within(section).getByRole("note")).toHaveTextContent(
      "Replicas run with other seeds, repeats with the same seed. Each trajectory set gets 8 simulation tasks (2 run configs x 4 replicas), 16 simulations with the repeats."
    );
  });

  it("says one number when every run repeats as often, and nothing of repeats while each runs once", () => {
    const { section } = setup((draft) => void (draft.execution.replicas = 2));
    expect(within(section).getByRole("status", { name: "Repeats of the runs" })).toHaveTextContent("1");
    expect(within(section).getByRole("note")).toHaveTextContent("Each trajectory set gets 2 simulation tasks (1 run config x 2 replicas).");
  });

  it("explains the difference in the tooltips of both", () => {
    const { section } = setup();
    expect(within(section).getByText("Replicas")).toHaveAttribute("title", expect.stringContaining("Repeats differ: they run the same seed again"));
    expect(within(section).getByText("Repeats")).toHaveAttribute("title", expect.stringContaining("Replicas differ: each of them takes another seed"));
  });

  it("shows the monitor's replicas, fixed at 1, while any run is judged", () => {
    const { section } = setup((draft) => void (draft.runs[0].monitor = "live"));
    expect(within(section).getByRole("spinbutton", { name: "Monitor replicas" })).toBeDisabled();
  });

  it("shows none while no run is judged", () => {
    const { section } = setup((draft) => void (draft.runs[0].monitor = "empty"));
    expect(within(section).queryByRole("spinbutton", { name: "Monitor replicas" })).not.toBeInTheDocument();
  });

  it("shows the control node's reason on the replicas", () => {
    setup(() => undefined, parseReasons(["execution.replicas: Value error, a step's replicas are a number of tasks from 1 to 100, not 200"]));
    expect(screen.getByText("a step's replicas are a number of tasks from 1 to 100, not 200")).toBeVisible();
  });
});

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { catalogStacksSchema } from "../../../domain/cluster/campaignApi";
import { sampleCatalogStacks } from "../../../test/fixtures/campaignCatalog";
import { parseReasons } from "./reasons";
import type { CatalogState } from "./stepTypes";
import { TrajectoriesStep } from "./TrajectoriesStep";
import { StepHarness } from "./wizardTestHarness";
import { draftOf } from "./wizardTestData";
import type { WizardDraft } from "./wizardState";

const CATALOG: CatalogState = {
  classes: [],
  classesError: null,
  classesLoading: false,
  stacks: catalogStacksSchema.parse(sampleCatalogStacks),
  stacksError: null,
  stacksLoading: false,
  retry: () => undefined,
};

function setup(reasons = parseReasons([])) {
  const seen: WizardDraft[] = [];
  render(<StepHarness Page={TrajectoriesStep} extra={{ catalog: CATALOG }} initial={draftOf()} reasons={reasons} onDraft={(draft) => seen.push(draft)} />);
  return { latest: () => seen[seen.length - 1], user: userEvent.setup() };
}

describe("the Trajectory generation page", () => {
  it("sets the monitor after trajectory generation beside the generator", async () => {
    const { latest, user } = setup();
    expect(screen.getByRole("group", { name: "Trajectory generator" })).toBeVisible();
    const monitor = screen.getByRole("group", { name: "Monitor after trajectory generation" });
    await user.click(within(monitor).getByRole("radio", { name: /Post hoc monitor/ }));
    expect(latest().trajectoryMonitor).toBe("post_hoc");
    expect(latest().sceneMonitor).toBe("empty");
  });

  it("sets the step's timeout, failure budget and, while monitored, the monitor's timeout", async () => {
    const { latest, user } = setup();
    const timeout = screen.getByRole("spinbutton", { name: "Timeout" });
    expect(timeout).toHaveValue(1800);
    await user.clear(timeout);
    await user.type(timeout, "900");
    expect(latest().trajectories.timeoutS).toBe(900);
    await user.type(screen.getByRole("spinbutton", { name: "Failure budget" }), "{Backspace}4");
    expect(latest().trajectories.failureBudget).toBe(4);
    expect(screen.getByText("up to 5 tries")).toBeVisible();
    expect(screen.queryByRole("spinbutton", { name: "Monitor timeout" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /Post hoc monitor/ }));
    expect(screen.getByRole("spinbutton", { name: "Monitor timeout" })).toHaveValue(600);
  });

  it("sets the replicas of the trajectory generation task and shows the monitor's fixed at 1", async () => {
    const { latest, user } = setup();
    const replicas = screen.getByRole("spinbutton", { name: "Replicas" });
    expect(replicas).toHaveValue(1);
    expect(screen.getByText("Replicas")).toHaveAttribute("title", expect.stringContaining("The replicas of the trajectory generation task of each scene"));
    await user.clear(replicas);
    await user.type(replicas, "3");
    expect(latest().trajectories.replicas).toBe(3);
    expect(screen.queryByRole("spinbutton", { name: "Monitor replicas" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /Post hoc monitor/ }));
    expect(screen.getByRole("spinbutton", { name: "Monitor replicas" })).toBeDisabled();
  });

  it("does not offer the search's own timeout: the step's timeout limits each try", async () => {
    const { user } = setup();
    await user.click(screen.getByRole("button", { name: /Monitor-guided planner parameters/ }));
    expect(screen.getByLabelText("maxIterations")).toBeVisible();
    expect(screen.queryByLabelText("timeout")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("timeout_s")).not.toBeInTheDocument();
  });

  it("shows the control node's reason about the monitor under it", () => {
    setup(parseReasons(["trajectories.monitor: Value error, a generation step cannot be monitored live"]));
    expect(screen.getByText("a generation step cannot be monitored live")).toBeVisible();
  });
});

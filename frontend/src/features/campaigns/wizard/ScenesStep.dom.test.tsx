import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { parseReasons } from "./reasons";
import { ScenesStep } from "./ScenesStep";
import { StepHarness } from "./wizardTestHarness";
import { draftOf } from "./wizardTestData";
import type { WizardDraft } from "./wizardState";

function setup(reasons = parseReasons([])) {
  const seen: WizardDraft[] = [];
  render(<StepHarness Page={ScenesStep} extra={{}} initial={draftOf()} reasons={reasons} onDraft={(draft) => seen.push(draft)} />);
  return { latest: () => seen[seen.length - 1], user: userEvent.setup() };
}

describe("the Scene generation page", () => {
  it("sets the monitor after scene generation", async () => {
    const { latest, user } = setup();
    const monitor = screen.getByRole("group", { name: "Monitor after scene generation" });
    expect(within(monitor).getByRole("radio", { name: /No monitor/ })).toBeChecked();
    await user.click(within(monitor).getByRole("radio", { name: /Post hoc monitor/ }));
    expect(latest().sceneMonitor).toBe("post_hoc");
  });

  it("sets the replicas of the scene generation task, from 1 to 100", async () => {
    const { latest, user } = setup();
    const replicas = screen.getByRole("spinbutton", { name: "Replicas" });
    expect(replicas).toHaveValue(1);
    expect(replicas).toHaveAttribute("min", "1");
    expect(replicas).toHaveAttribute("max", "100");
    expect(screen.getByText("Replicas")).toHaveAttribute("title", expect.stringContaining("The replicas of the scene generation task of each FEC"));
    await user.clear(replicas);
    await user.type(replicas, "12");
    expect(latest().scenes.replicas).toBe(12);
    expect(screen.queryByRole("spinbutton", { name: "Monitor replicas" })).not.toBeInTheDocument();
  });

  it("shows the monitor's replicas, fixed at 1, while the scenes are monitored", async () => {
    const { user } = setup();
    await user.click(screen.getByRole("radio", { name: /Post hoc monitor/ }));
    const monitor = screen.getByRole("spinbutton", { name: "Monitor replicas" });
    expect(monitor).toHaveValue(1);
    expect(monitor).toBeDisabled();
    expect(screen.getByText("Monitor replicas")).toHaveAttribute("title", expect.stringContaining("A monitor judges each output once"));
  });

  it("sets the step's timeout, failure budget and the low TCPA option", async () => {
    const { latest, user } = setup();
    const timeout = screen.getByRole("spinbutton", { name: "Timeout" });
    await user.clear(timeout);
    await user.type(timeout, "90");
    expect(latest().scenes.timeoutS).toBe(90);
    const budget = screen.getByRole("spinbutton", { name: "Failure budget" });
    expect(budget).toHaveValue(2);
    expect(screen.getByText("up to 3 tries")).toBeVisible();
    await user.clear(budget);
    await user.type(budget, "0");
    expect(latest().scenes.failureBudget).toBe(0);
    expect(screen.getByText("up to 1 try")).toBeVisible();
    await user.click(screen.getByRole("checkbox", { name: /Enforce low TCPA/ }));
    expect(latest().domain.enforceLowTcpa).toBe(true);
  });

  it("asks for the monitor's timeout only while the scenes are monitored", async () => {
    const { latest, user } = setup();
    expect(screen.queryByRole("spinbutton", { name: "Monitor timeout" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /Post hoc monitor/ }));
    const monitor = screen.getByRole("spinbutton", { name: "Monitor timeout" });
    expect(monitor).toHaveValue(600);
    await user.clear(monitor);
    await user.type(monitor, "45");
    expect(latest().scenes.monitorTimeoutS).toBe(45);
  });

  it("shows the control node's reasons at the fields they name", () => {
    setup(
      parseReasons([
        "scene_generation.monitor: Value error, a generation step cannot be monitored live",
        "scene_generation.timeout_s: Input should be greater than 0",
        "scene_generation.failure_budget: Value error, a step's failure budget is a number of new tries from 0 to 20, not 30",
        "scene_generation.replicas: Value error, a step's replicas are a number of tasks from 1 to 100, not 101",
      ])
    );
    expect(screen.getByText("a step's replicas are a number of tasks from 1 to 100, not 101")).toBeVisible();
    expect(screen.getByText("a generation step cannot be monitored live")).toBeVisible();
    expect(screen.getByText("Input should be greater than 0")).toBeVisible();
    expect(screen.getByText("a step's failure budget is a number of new tries from 0 to 20, not 30")).toBeVisible();
  });
});

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { FailureBudgetField, Field } from "./fields";
import { parameterTip, sentence } from "./fieldTips";
import type { FailureBudgetDraft } from "./wizardState";

// The failure budget field: a number of cases, or unlimited.

function Budget({ initial, seen }: { initial: FailureBudgetDraft; seen: FailureBudgetDraft[] }) {
  const [value, setValue] = useState<FailureBudgetDraft>(initial);
  return (
    <>
      <label htmlFor="budget">Failure budget</label>
      <FailureBudgetField
        id="budget"
        value={value}
        onChange={(next) => {
          seen.push(next);
          setValue(next);
        }}
      />
    </>
  );
}

describe("FailureBudgetField", () => {
  it("turns unlimited on and off, and brings back the number it replaced", async () => {
    const seen: FailureBudgetDraft[] = [];
    render(<Budget initial={3} seen={seen} />);
    const box = screen.getByLabelText("Failure budget");
    const unlimited = screen.getByRole("checkbox", { name: "Unlimited" });
    expect(box).toHaveValue(3);

    await userEvent.click(unlimited);
    expect(seen.at(-1)).toBe("unlimited");
    expect(box).toBeDisabled();
    expect(box).toHaveValue(null);
    expect(screen.getByText(/Never abandoned/)).toBeInTheDocument();

    await userEvent.click(unlimited);
    expect(seen.at(-1)).toBe(3);
    expect(box).toBeEnabled();
    expect(box).toHaveValue(3);
    expect(screen.queryByText(/Never abandoned/)).not.toBeInTheDocument();
  });

  it("starts from 0 when an unlimited budget loaded from a preset is turned off", async () => {
    const seen: FailureBudgetDraft[] = [];
    render(<Budget initial="unlimited" seen={seen} />);
    expect(screen.getByRole("checkbox", { name: "Unlimited" })).toBeChecked();
    await userEvent.click(screen.getByRole("checkbox", { name: "Unlimited" }));
    expect(seen).toEqual([0]);
    await userEvent.type(screen.getByLabelText("Failure budget"), "5");
    expect(seen.at(-1)).toBe(5);
  });
});

describe("the tooltips of the fields", () => {
  it("puts a text hint into the tooltip of the field's name", () => {
    render(
      <Field label="Quota" htmlFor="quota" hint="Complete cases each FEC needs.">
        <input id="quota" />
      </Field>
    );
    const name = screen.getByText("Quota");
    expect(name).toHaveClass("has-tip");
    expect(name).toHaveAttribute("title", "Complete cases each FEC needs.");
    // The label still names the input
    expect(screen.getByRole("textbox", { name: "Quota" })).toBeVisible();
  });

  it("takes the tip over the hint, also when the hint is not text", () => {
    render(
      <Field label="Stack" htmlFor="stack" hint={<strong>short</strong>} tip="What simulates the vessels.">
        <input id="stack" />
      </Field>
    );
    expect(screen.getByText("Stack")).toHaveAttribute("title", "What simulates the vessels.");
  });

  it("leaves a field without any explanation plain", () => {
    render(
      <Field label="Plain" htmlFor="plain" hint={<em>node</em>}>
        <input id="plain" />
      </Field>
    );
    expect(screen.getByText("Plain")).not.toHaveClass("has-tip");
  });

  it("explains a catalog parameter with its unit, bounds, default or what an empty box means", () => {
    expect(parameterTip({ key: "timeStep", type: "integer", description: "time step of the generated trajectories", default: 15, required: false, unit: "s", minimum: 1 })).toBe(
      "Time step of the generated trajectories. In s, at least 1. Empty keeps the default, 15 s."
    );
    expect(parameterTip({ key: "goal", type: "number_pair", description: "waypoint [x, y] in the scene's local frame", default: null, required: true, unit: "m" })).toBe(
      "Waypoint [x, y] in the scene's local frame. In m. Required."
    );
    expect(parameterTip({ key: "horizon", type: "number", description: "how far the navigator looks", default: null, required: false, exclusive_minimum: 0 }, "derived from each scene")).toBe(
      "How far the navigator looks. Above 0. Empty leaves it out: derived from each scene."
    );
  });

  it("makes a sentence of a catalog description", () => {
    expect(sentence("time step")).toBe("Time step.");
    expect(sentence("Done already.")).toBe("Done already.");
    expect(sentence("  ")).toBe("");
  });
});

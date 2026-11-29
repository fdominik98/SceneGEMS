import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { FailureBudgetField, Field, TimeoutField } from "./fields";
import { parameterTip, sentence } from "./fieldTips";

// The limits of a step: the failure budget with the tries it gives, and the timeouts.

function Budget({ initial, seen }: { initial: number | null; seen: (number | null)[] }) {
  const [value, setValue] = useState<number | null>(initial);
  return (
    <FailureBudgetField
      id="budget"
      value={value}
      tip="What the budget does."
      onChange={(next) => {
        seen.push(next);
        setValue(next);
      }}
    />
  );
}

describe("FailureBudgetField", () => {
  it("takes a number from 0 to 20 and says how many tries it gives", async () => {
    const seen: (number | null)[] = [];
    render(<Budget initial={2} seen={seen} />);
    const box = screen.getByRole("spinbutton", { name: "Failure budget" });
    expect(box).toHaveValue(2);
    expect(box).toHaveAttribute("min", "0");
    expect(box).toHaveAttribute("max", "20");
    expect(box).toHaveAccessibleDescription("up to 3 tries");
    expect(screen.getByText("Failure budget")).toHaveAttribute("title", "What the budget does.");
    expect(screen.queryByRole("checkbox", { name: "Unlimited" })).not.toBeInTheDocument();

    await userEvent.clear(box);
    expect(seen.at(-1)).toBeNull();
    expect(screen.queryByText(/up to/)).not.toBeInTheDocument();
    await userEvent.type(box, "0");
    expect(screen.getByText("up to 1 try")).toBeVisible();
    await userEvent.clear(box);
    await userEvent.type(box, "25");
    expect(seen.at(-1)).toBe(25);
    // Out of range: no tries to promise; the draft check says what is wrong
    expect(screen.queryByText(/up to 26/)).not.toBeInTheDocument();
  });
});

describe("TimeoutField", () => {
  it("is a number of seconds named Timeout, and says what an empty box means", async () => {
    const seen: (number | null)[] = [];
    render(<TimeoutField id="timeout" value={null} tip="How long a try may take." placeholder="the stack's default" onChange={(next) => seen.push(next)} />);
    const box = screen.getByRole("spinbutton", { name: "Timeout" });
    expect(box).toHaveValue(null);
    expect(box).toHaveAttribute("placeholder", "the stack's default");
    expect(screen.getByText("s")).toBeVisible();
    await userEvent.type(box, "9");
    expect(seen.at(-1)).toBe(9);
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

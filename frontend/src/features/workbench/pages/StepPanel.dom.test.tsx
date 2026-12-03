import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CheckSetting, NumberSetting, Setting, StepPanel, StepRow } from "./StepPanel";
import { describeWhere, NO_INPUT_STATUS, readyStatus } from "./stepWords";

describe("the words every step panel shares", () => {
  it("names a page without input and a page that waits for its run button the same way on every page", () => {
    expect(NO_INPUT_STATUS).toEqual({ label: "No input yet", tone: "idle" });
    expect(readyStatus("plan")).toEqual({ label: "Ready to plan", tone: "idle" });
    expect(readyStatus("generate").label).toBe("Ready to generate");
  });

  it("says where a run happens and that it is kept", () => {
    expect(describeWhere("1 slot on 1 machine, 1 free")).toBe("Runs as a job on the cluster: 1 slot on 1 machine, 1 free. Every run is kept in Campaign History.");
  });
});

describe("StepPanel", () => {
  it("shows the step, its status, where it runs and its run button", () => {
    render(
      <StepPanel page="trajectoryGeneration" title="Trajectory Generation" status={{ label: "Trajectory ready", tone: "ok" }} where="Runs as a job on the cluster." actions={<button type="button">Generate trajectories</button>}>
        <StepRow label="Input">scene</StepRow>
      </StepPanel>
    );
    const panel = screen.getByRole("region", { name: "Trajectory Generation" });
    expect(within(panel).getByText("Step 3 of 4")).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: "Trajectory Generation" })).toBeInTheDocument();
    expect(within(panel).getByRole("status")).toHaveTextContent("Trajectory ready");
    expect(within(panel).getByRole("status")).toHaveClass("step-chip--ok");
    expect(within(panel).getByText("Runs as a job on the cluster.")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Generate trajectories" })).toBeInTheDocument();
    expect(within(panel).getByRole("group", { name: "Input" })).toHaveTextContent("scene");
  });

  it("lists what is missing before it can run, with a way to fix it", async () => {
    const user = userEvent.setup();
    const connect = vi.fn();
    render(
      <StepPanel
        page="simulation"
        title="Simulation"
        status={{ label: "Not initialized", tone: "idle" }}
        actions={null}
        notices={[{ text: "Take the input trajectories." }, { text: "A real vessel needs an MQTT broker.", action: { label: "Name it", onClick: connect } }]}
      >
        {null}
      </StepPanel>
    );
    const notices = screen.getByRole("list", { name: "Before it can run" });
    expect(within(notices).getAllByRole("listitem")).toHaveLength(2);
    await user.click(within(notices).getByRole("button", { name: "Name it" }));
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("has no notice list when nothing is missing", () => {
    render(
      <StepPanel page="sceneGeneration" title="Scene Generation" status={{ label: "No input yet", tone: "idle" }} actions={null}>
        {null}
      </StepPanel>
    );
    expect(screen.queryByRole("list", { name: "Before it can run" })).not.toBeInTheDocument();
  });
});

describe("StepRow", () => {
  it("puts its buttons at the row's end", () => {
    render(
      <StepRow label="Result" aside={<button type="button">Next: Simulation</button>}>
        planned
      </StepRow>
    );
    const row = screen.getByRole("group", { name: "Result" });
    expect(within(row).getByRole("button", { name: "Next: Simulation" }).parentElement).toHaveClass("step-row-aside");
  });
});

describe("NumberSetting", () => {
  it("names its field with the unit and keeps the value within its bounds", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<NumberSetting label="Timeout" unit="s" integer min={1} max={600} value={240} onChange={onChange} />);
    const field = screen.getByRole("spinbutton", { name: "Timeout (s)" });
    expect(field).toHaveValue(240);
    await user.clear(field);
    expect(onChange).not.toHaveBeenCalled();
    await user.type(field, "9000");
    expect(onChange).toHaveBeenLastCalledWith(600);
  });
});

describe("explained settings", () => {
  it("marks the name of a number setting with a tooltip and gives its field the explanation", () => {
    render(<NumberSetting label="Timeout" unit="s" value={240} title="How long the search may run." onChange={() => undefined} />);
    const name = screen.getByText("Timeout");
    expect(name).toHaveClass("step-setting-label", "has-tip");
    expect(name.parentElement).toHaveAttribute("title", "How long the search may run.");
    expect(screen.getByRole("spinbutton", { name: "Timeout (s)" })).toHaveAttribute("aria-description", "How long the search may run.");
  });

  it("leaves a setting without an explanation unmarked", () => {
    render(<NumberSetting label="Pace" value={1} onChange={() => undefined} />);
    expect(screen.getByText("Pace")).not.toHaveClass("has-tip");
    expect(screen.getByRole("spinbutton", { name: "Pace" })).not.toHaveAttribute("aria-description");
  });

  it("explains a setting with a select, and keeps the select's own description", () => {
    const { rerender } = render(
      <Setting label="Generator" title="Which generator plans the trajectories.">
        <select aria-label="Trajectory generator">
          <option>Straight</option>
        </select>
      </Setting>
    );
    expect(screen.getByText("Generator")).toHaveClass("has-tip");
    expect(screen.getByText("Generator").parentElement).toHaveAttribute("title", "Which generator plans the trajectories.");
    expect(screen.getByRole("combobox", { name: "Trajectory generator" })).toHaveAttribute("aria-description", "Which generator plans the trajectories.");
    rerender(
      <Setting label="Generator" title="Which generator plans the trajectories.">
        <select aria-label="Trajectory generator" aria-description="Its own words.">
          <option>Straight</option>
        </select>
      </Setting>
    );
    expect(screen.getByRole("combobox", { name: "Trajectory generator" })).toHaveAttribute("aria-description", "Its own words.");
  });

  it("explains a checkbox setting and reports its state", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<CheckSetting label="Low TCPA" title="Encounters start soon." checked={false} onChange={onChange} />);
    const box = screen.getByRole("checkbox", { name: "Low TCPA" });
    expect(box).toHaveAttribute("aria-description", "Encounters start soon.");
    expect(screen.getByText("Low TCPA")).toHaveClass("has-tip");
    expect(box.closest("label")).toHaveAttribute("title", "Encounters start soon.");
    await user.click(box);
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

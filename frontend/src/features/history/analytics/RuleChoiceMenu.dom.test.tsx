import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { RuleChoiceMenu } from "./RuleChoiceMenu";

const RULE_8 = "Rule 8(b): Course Change Persistence";
const RULE_16 = "Rule 16: Early Action";
const RULE_17 = "Rule 17(c): Stand-On Vessel Does Not Turn to Port";
const RULES = [
  { name: RULE_8, failed: 0 },
  { name: RULE_16, failed: 3 },
];

describe("the choice of the rules counted", () => {
  it("says how many rules count, and how often each failed for the vessels chosen", async () => {
    const user = userEvent.setup();
    render(<RuleChoiceMenu rules={RULES} leftOut={[RULE_8]} noun="run" onChange={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Rules: 1 of 2" }));
    expect(screen.getByRole("checkbox", { name: /8\(b\)/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /16: Early Action/ })).toBeChecked();
    expect(screen.getByRole("group", { name: "Rules counted" })).toHaveTextContent("failed by other vessels only");
    expect(screen.getByRole("group", { name: "Rules counted" })).toHaveTextContent("failed in 3 runs");
  });

  it("keeps the rules left out that the step does not have", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<RuleChoiceMenu rules={RULES} leftOut={[RULE_17]} noun="run" onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Rules: all 2" }));
    await user.click(screen.getByRole("checkbox", { name: /16: Early Action/ }));
    expect(onChange).toHaveBeenLastCalledWith([RULE_17, RULE_16]);
    await user.click(screen.getByRole("button", { name: "None" }));
    expect(onChange).toHaveBeenLastCalledWith([RULE_17, RULE_8, RULE_16]);
    expect(screen.getByRole("button", { name: "All" })).toBeDisabled();
  });

  it("ticks a rule in again", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<RuleChoiceMenu rules={RULES} leftOut={[RULE_8, RULE_16]} noun="scene" onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Rules: 0 of 2" }));
    expect(screen.getByRole("button", { name: "None" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: /8\(b\)/ }));
    expect(onChange).toHaveBeenLastCalledWith([RULE_16]);
    await user.click(screen.getByRole("button", { name: "All" }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});

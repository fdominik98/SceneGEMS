import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EdgeCaseGenerationStep } from "./EdgeCaseGenerationStep";
import { InputStep } from "./InputStep";
import { parseReasons, type Reason } from "./reasons";
import { StepHarness } from "./wizardTestHarness";
import { draftOf } from "./wizardTestData";
import type { WizardDraft } from "./wizardState";

const mocks = vi.hoisted(() => ({ edgeCases: { data: undefined as unknown, isSuccess: false, isError: false, error: null as unknown } }));

vi.mock("../useCampaignData", () => ({ useEdgeCasesDefault: () => mocks.edgeCases, useOperatorClient: () => null }));
vi.mock("@uiw/react-codemirror", () => ({
  default: ({ value, onChange }: { value: string; onChange?: (value: string) => void }) => (
    <textarea aria-label="Specification text" value={value} onChange={(event) => onChange?.(event.target.value)} />
  ),
}));

function edgeCaseCampaign(change: (draft: WizardDraft) => void = () => undefined): WizardDraft {
  return draftOf((draft) => {
    draft.steps = ["edge_case_generation", "scene_generation"];
    change(draft);
  });
}

function setup(initial: WizardDraft, reasons: readonly Reason[] = parseReasons([])) {
  const seen: WizardDraft[] = [];
  render(<StepHarness Page={EdgeCaseGenerationStep} extra={{}} initial={initial} reasons={reasons} onDraft={(draft) => seen.push(draft)} />);
  return { latest: () => seen[seen.length - 1], user: userEvent.setup() };
}

describe("the Edge case generation page of the wizard", () => {
  beforeEach(() => {
    mocks.edgeCases = { data: { specification: "abstract class Vessel.\n", scope: "TS = 2, StaticObstacle = 0" }, isSuccess: true, isError: false, error: null };
  });

  it("starts from the control node's default and sets the scope, the limits and the replicas", async () => {
    const { latest, user } = setup(edgeCaseCampaign());
    await waitFor(() => expect(latest()?.edgeCaseGeneration).toMatchObject({ specification: "abstract class Vessel.\n", scopes: ["TS = 2, StaticObstacle = 0"] }));
    const scope = screen.getByRole("textbox", { name: "Scope 1" });
    await user.clear(scope);
    await user.type(scope, "TS = 3..1");
    expect(screen.getByRole("alert")).toHaveTextContent("The lower bound comes first");
    await user.clear(screen.getByRole("spinbutton", { name: "Max FECs" }));
    expect(latest().edgeCaseGeneration.maxFecs).toBeNull();
    const replicas = screen.getByRole("spinbutton", { name: "Replicas" });
    expect(replicas).toHaveValue(1);
    await user.clear(replicas);
    await user.type(replicas, "3");
    expect(latest().edgeCaseGeneration.replicas).toBe(3);
    expect(screen.queryByRole("spinbutton", { name: /Cases/ })).not.toBeInTheDocument();
  });

  it("adds scopes and removes them, one box each, keeping at least one", async () => {
    const { latest, user } = setup(edgeCaseCampaign((draft) => void (draft.edgeCaseGeneration.scopes = ["TS = 2"])));
    expect(screen.queryByRole("button", { name: "Remove scope 1" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add a scope" }));
    expect(latest().edgeCaseGeneration.scopes).toEqual(["TS = 2", ""]);
    await user.type(screen.getByRole("textbox", { name: "Scope 2" }), "TS = 3");
    await user.click(screen.getByRole("button", { name: "Add a scope" }));
    await user.type(screen.getByRole("textbox", { name: "Scope 3" }), "TS = 4");
    expect(latest().edgeCaseGeneration.scopes).toEqual(["TS = 2", "TS = 3", "TS = 4"]);
    await user.click(screen.getByRole("button", { name: "Remove scope 2" }));
    expect(latest().edgeCaseGeneration.scopes).toEqual(["TS = 2", "TS = 4"]);
    expect(screen.getByRole("textbox", { name: "Scope 2" })).toHaveValue("TS = 4");
    await user.click(screen.getByRole("button", { name: "Remove scope 1" }));
    expect(latest().edgeCaseGeneration.scopes).toEqual(["TS = 4"]);
    expect(screen.queryByRole("button", { name: /^Remove scope/ })).not.toBeInTheDocument();
  });

  it("takes at most 20 scopes", () => {
    setup(edgeCaseCampaign((draft) => void (draft.edgeCaseGeneration.scopes = Array.from({ length: 20 }, (_unused, index) => `TS = ${index + 1}`))));
    expect(screen.getByRole("button", { name: "Add a scope" })).toBeDisabled();
    expect(screen.getAllByRole("textbox", { name: /^Scope \d+$/ })).toHaveLength(20);
  });

  it("leaves a list of scopes as it is when the default is loaded", async () => {
    const { latest } = setup(edgeCaseCampaign((draft) => void (draft.edgeCaseGeneration.scopes = ["", "TS = 3"])));
    await waitFor(() => expect(latest()?.edgeCaseGeneration.specification).toBe("abstract class Vessel.\n"));
    expect(latest().edgeCaseGeneration.scopes).toEqual(["", "TS = 3"]);
  });

  it("shows two scopes that are the same at the second one's box, once", () => {
    const twice: Reason = { raw: "x", step: "edgeCaseGeneration", entry: null, field: "scopes.1", path: "scopes.1", message: "Scope 2 is the same as scope 1: the scopes have to differ.", source: "local" };
    // What a box says while it is typed in is not repeated under it
    const typed: Reason = { ...twice, field: "scopes.0", message: 'The scope ("TS") has no "=". Write Type = n or Type = a..b, separated by commas.' };
    setup(edgeCaseCampaign((draft) => void (draft.edgeCaseGeneration.scopes = ["TS", "TS = 2"])), [twice, typed]);
    const rows = screen.getAllByRole("listitem");
    expect(within(rows[1]).getByText(twice.message)).toBeVisible();
    expect(within(rows[0]).getAllByRole("alert")).toHaveLength(1);
  });

  it("shows the control node's reasons at the fields they name", () => {
    setup(
      edgeCaseCampaign((draft) => void (draft.edgeCaseGeneration.scopes = ["TS = 2", "TS = 3"])),
      parseReasons([
        "edge_case_generation.timeout_s: Input should be greater than 0",
        "edge_case_generation.scopes: Value error, scope 1 is scope 0 again: the scopes of an edge case generation must differ",
        "edge_case_generation.replicas: Value error, a step's replicas are a number of tasks from 1 to 100, not 0",
      ])
    );
    expect(screen.getByText("Input should be greater than 0")).toBeVisible();
    expect(screen.getByText("scope 1 is scope 0 again: the scopes of an edge case generation must differ")).toBeVisible();
    expect(screen.getByText("a step's replicas are a number of tasks from 1 to 100, not 0")).toBeVisible();
  });
});

describe("the Input page of a campaign that generates edge cases", () => {
  it("says that the FECs come from the edge case generation", () => {
    const catalog = { classes: [], classesError: null, classesLoading: false, stacks: undefined, stacksError: null, stacksLoading: false, retry: () => undefined };
    render(<StepHarness Page={InputStep} extra={{ catalog }} initial={edgeCaseCampaign()} reasons={parseReasons([])} onDraft={() => undefined} />);
    expect(screen.getByRole("note")).toHaveTextContent("its FECs come from the edge case generation");
  });
});

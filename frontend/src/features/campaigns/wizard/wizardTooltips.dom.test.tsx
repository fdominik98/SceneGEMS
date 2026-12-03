import { act, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { describe, expect, it, vi } from "vitest";
import { catalogStacksSchema } from "../../../domain/cluster/campaignApi";
import { sampleCatalogClasses, sampleCatalogStacks } from "../../../test/fixtures/campaignCatalog";
import { DomainStep } from "./DomainStep";
import { EdgeCaseGenerationStep } from "./EdgeCaseGenerationStep";
import { InputStep } from "./InputStep";
import { PolicyStep } from "./PolicyStep";
import { parseReasons } from "./reasons";
import { RunsStep } from "./RunsStep";
import { ScenesStep } from "./ScenesStep";
import { StepsStep } from "./StepsStep";
import type { CatalogState, StepProps } from "./stepTypes";
import { TrajectoriesStep } from "./TrajectoriesStep";
import { StepHarness, WithQueries } from "./wizardTestHarness";
import { draftOf } from "./wizardTestData";
import { emptyRun, type WizardDraft } from "./wizardState";

// Every configuration field of the wizard explains itself in the tooltip of its name, whether or not the
// wizard shows its explanations: a page that adds a field without one fails here.

vi.mock("../useCampaignData", () => ({
  useOperatorClient: () => ({ baseUrl: "http://control-node.test" }),
  useEdgeCasesDefault: () => ({ data: { specification: "abstract class Vessel.\n", scope: "TS = 2" }, isSuccess: true, isError: false, error: null }),
}));
vi.mock("../../domain/useClusterDomain", () => ({
  useClusterDomain: () => ({ data: { colregs_constants: "A: 1\n", vessel_types: "UnspecifiedVesselType:\n  min_length: 1\n", obstacle_types: "UnspecifiedObstacleType:\n  min_radius: 1\n", saved: true }, isPending: false, isError: false, error: null }),
}));
vi.mock("@uiw/react-codemirror", () => ({
  default: ({ value }: { value: string }) => <textarea aria-label="Specification text" value={value} readOnly />,
}));

const CATALOG: CatalogState = {
  classes: sampleCatalogClasses,
  classesError: null,
  classesLoading: false,
  stacks: catalogStacksSchema.parse(sampleCatalogStacks),
  stacksError: null,
  stacksLoading: false,
  retry: () => undefined,
};

const FUNCTIONAL_SCENARIO = { sha256: "a".repeat(64), size_bytes: 3, kind: "functional_scenario" };

/** What has no tooltip: a field's name, a choice's legend, an option or a checkbox outside a field. */
function unexplained(container: HTMLElement): string[] {
  const missing: string[] = [];
  const explained = (element: Element) => element.querySelector(".has-tip[title]") !== null;
  container.querySelectorAll(".wiz-label").forEach((label) => {
    if (!explained(label)) {
      missing.push(`field ${label.textContent}`);
    }
  });
  container.querySelectorAll("legend").forEach((legend) => {
    if (!explained(legend)) {
      missing.push(`choice ${legend.textContent}`);
    }
  });
  container.querySelectorAll(".wiz-option").forEach((option) => {
    if (!option.getAttribute("title")) {
      missing.push(`option ${option.textContent}`);
    }
  });
  container.querySelectorAll(".wiz-check").forEach((check) => {
    const inField = check.closest(".wiz-field");
    if (!check.getAttribute("title") && !explained(check) && !(inField && explained(inField))) {
      missing.push(`checkbox ${check.textContent}`);
    }
  });
  container.querySelectorAll(".wiz-chosen-table th").forEach((header) => {
    if (header.textContent && !explained(header) && header.textContent !== "#") {
      missing.push(`column ${header.textContent}`);
    }
  });
  return missing;
}

/** Opens every disclosure of the page, so the settings behind them are checked too. */
function openEverything(container: HTMLElement) {
  for (let round = 0; round < 5; round += 1) {
    const closed = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')];
    if (closed.length === 0) {
      return;
    }
    act(() => closed.forEach((button) => button.click()));
  }
}

function check<Extra extends object>(Page: ComponentType<StepProps & Extra>, extra: Extra, draft: WizardDraft) {
  const { container } = render(
    <WithQueries>
      <StepHarness Page={Page} extra={extra} initial={draft} reasons={parseReasons([])} />
    </WithQueries>
  );
  openEverything(container);
  expect(container.querySelectorAll(".has-tip[title]").length).toBeGreaterThan(0);
  expect(unexplained(container)).toEqual([]);
}

describe("every configuration field of the wizard has a tooltip", () => {
  it("on the Steps page", () => check(StepsStep, {}, draftOf()));

  it("on the Input page of a scene generation start, with a file and a FEC of Campaign History", () =>
    check(
      InputStep,
      { catalog: CATALOG },
      draftOf((draft) => {
        draft.input.scenarios = [
          { id: "s1", fileName: "a.problem", name: "a", ref: FUNCTIONAL_SCENARIO, uploadedAt: Date.now() },
          { id: "s2", fileName: "FEC 0 of X", name: "b", ref: { ...FUNCTIONAL_SCENARIO, sha256: "b".repeat(64) }, uploadedAt: null, source: { campaign_id: "x1", entry: "X", fec_id: "generated/00000" } },
        ];
      })
    ));

  it("on the Input page of a later start, with items", () =>
    check(
      InputStep,
      { catalog: CATALOG },
      draftOf((draft) => {
        draft.steps = ["trajectory_generation"];
        draft.input.items = [{ id: "i1", name: "first", ref: { sha256: "c".repeat(64), size_bytes: 3, kind: "scene" }, source: { file: "a.json" }, uploadedAt: Date.now() }];
      })
    ));

  it("on the Domain page, customized", () => check(DomainStep, {}, draftOf((draft) => void (draft.domain.custom = true))));

  it("on the Edge case generation page, with several scopes", () =>
    check(
      EdgeCaseGenerationStep,
      {},
      draftOf((draft) => {
        draft.steps = ["edge_case_generation", "scene_generation"];
        draft.edgeCaseGeneration.scopes = ["TS = 2", "TS = 3"];
      })
    ));

  it("on the Scene generation page, monitored", () => check(ScenesStep, {}, draftOf((draft) => void (draft.sceneMonitor = "post_hoc"))));

  it("on the Trajectory generation page, both generators", () => {
    check(TrajectoriesStep, { catalog: CATALOG }, draftOf((draft) => void (draft.trajectoryMonitor = "post_hoc")));
    check(TrajectoriesStep, { catalog: CATALOG }, draftOf((draft) => void (draft.trajectories.generator = "straight")));
  });

  it("on the Simulation page, with parameters, groups, wind and waves", () =>
    check(
      RunsStep,
      { catalog: CATALOG },
      draftOf((draft) => {
        const usvNavigation = emptyRun("kinematic.usv_navigation", "live");
        usvNavigation.groups = { usv_navigation: {} };
        const ardupilot = emptyRun("ardupilot_sim.replay", "post_hoc");
        const gazebo = emptyRun("gazebo_custom.replay", "post_hoc");
        gazebo.waves = {};
        // Repeats and a post hoc monitor show every time limit of the step
        ardupilot.repeats = 3;
        draft.runs = [usvNavigation, ardupilot, gazebo];
      })
    ));

  it("on the Policy page, with the stop conditions", () => check(PolicyStep, {}, draftOf()));
});

describe("the Replicas field of each step says what replicas do there", () => {
  const tipOf = (Page: ComponentType<StepProps>, draft: WizardDraft, name = "Replicas") => {
    const view = render(
      <WithQueries>
        <StepHarness Page={Page} extra={{}} initial={draft} reasons={parseReasons([])} />
      </WithQueries>
    );
    const tip = view.getByText(name, { selector: ".has-tip" }).getAttribute("title") ?? "";
    view.unmount();
    return tip;
  };
  const withCatalog = (Page: typeof TrajectoriesStep | typeof RunsStep) => (props: StepProps) => <Page {...props} catalog={CATALOG} />;

  it("on every page with its own words, and on the monitors", () => {
    const edgeCaseCampaign = draftOf((draft) => void (draft.steps = ["edge_case_generation"]));
    const monitored = draftOf((draft) => {
      draft.sceneMonitor = "post_hoc";
      draft.runs = [emptyRun("kinematic.replay", "live")];
    });
    expect(tipOf(EdgeCaseGenerationStep, edgeCaseCampaign)).toContain("The replicas of the edge case generation task of each scope");
    expect(tipOf(ScenesStep, monitored)).toContain("The replicas of the scene generation task of each FEC");
    expect(tipOf(withCatalog(TrajectoriesStep), draftOf())).toContain("The replicas of the trajectory generation task of each scene");
    expect(tipOf(withCatalog(RunsStep), draftOf())).toContain("The replicas of the simulation task of each run");
    expect(tipOf(ScenesStep, monitored, "Monitor replicas")).toContain("A monitor judges each output once and would give the same result again");
    expect(tipOf(withCatalog(RunsStep), monitored, "Monitor replicas")).toContain("always has one replica");
  });
});

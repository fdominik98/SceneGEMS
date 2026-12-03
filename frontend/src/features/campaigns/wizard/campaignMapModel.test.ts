import { describe, expect, it } from "vitest";
import { catalogStacksSchema, type CatalogClass } from "../../../domain/cluster/campaignApi";
import { workerNodeViewSchema } from "../../../domain/cluster/schemas";
import { sampleCatalogClasses, sampleCatalogStacks } from "../../../test/fixtures/campaignCatalog";
import { sampleWorkerNode } from "../../../test/fixtures/clusterViews";
import { needLabel, type RequiredCapability, type ResourcePlan } from "../resourcePlan";
import { buildCampaignMap, CARD_HEAD_HEIGHT, CARD_WIDTH, drawingOffset, FACT_HEIGHT, inputFecs, reviewStatusOf, STAGE_HEIGHT, type MapContext, type MapFact } from "./campaignMapModel";
import { emptyDraft, emptyRun, WIZARD_STEPS, type InputItemDraft, type WizardDraft, type WizardStepId } from "./wizardState";

const stacks = catalogStacksSchema.parse(sampleCatalogStacks);
const classes: CatalogClass[] = sampleCatalogClasses;
const NO_PROBLEMS = Object.fromEntries(WIZARD_STEPS.map((step) => [step, 0])) as Record<WizardStepId, number>;

function context(overrides: Partial<MapContext> = {}): MapContext {
  return { stacks, classes, plan: null, problems: NO_PROBLEMS, runProblems: [], review: "unchecked", ...overrides };
}

function draftOf(change: (draft: WizardDraft) => void = () => undefined): WizardDraft {
  const draft = emptyDraft();
  draft.name = "sweep";
  draft.runs = [{ ...emptyRun("kinematic.replay"), id: "r1" }];
  change(draft);
  return draft;
}

function item(id: string, source: InputItemDraft["source"]): InputItemDraft {
  return { id, name: id, ref: { sha256: "b".repeat(64), size_bytes: 10, kind: "scene" }, source, uploadedAt: null };
}

const texts = (facts: readonly MapFact[]) => facts.map((fact) => fact.text);

describe("the chain of the map", () => {
  it("draws the whole chain left to right with arrows from the input to the review", () => {
    const map = buildCampaignMap(draftOf(), context());
    expect(map.cards.map((card) => [card.id, card.kind, card.page])).toEqual([
      // The default draft does not generate edge cases: the first step of the chain is drawn as not run
      ["skipped:edge_case_generation", "skipped", "steps"],
      ["input", "input", "input"],
      ["scene_generation", "stage", "scenes"],
      ["trajectory_generation", "stage", "trajectories"],
      ["run:r1", "run", "runs"],
      ["review", "review", "review"],
    ]);
    expect(map.edges.map((edge) => edge.id)).toEqual(["input->scene_generation", "scene_generation->trajectory_generation", "trajectory_generation->run:r1", "run:r1->review"]);
    const xs = map.cards.map((card) => card.x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(map.width).toBe(Math.max(...map.cards.map((card) => card.x + card.width)));
  });

  it("puts the runs in a simulation frame, fanning out from the step before and into the review", () => {
    const map = buildCampaignMap(
      draftOf((draft) => {
        draft.runs = [
          { ...emptyRun("kinematic.replay"), id: "r1" },
          { ...emptyRun("kinematic.usv_navigation"), id: "r2" },
        ];
      }),
      context()
    );
    expect(map.edges.map((edge) => edge.id)).toEqual(expect.arrayContaining(["trajectory_generation->run:r1", "trajectory_generation->run:r2", "run:r1->review", "run:r2->review"]));
    const [frame] = map.frames;
    expect(frame.title).toBe("Simulation, 2 runs");
    const runs = map.cards.filter((card) => card.kind === "run");
    for (const run of runs) {
      expect(run.x).toBeGreaterThan(frame.x);
      expect(run.x + run.width).toBeLessThan(frame.x + frame.width);
      expect(run.y).toBeGreaterThan(frame.y);
      expect(run.y + run.height).toBeLessThanOrEqual(frame.y + frame.height);
    }
    expect(runs[1].y).toBeGreaterThan(runs[0].y + runs[0].height);
    // The frame sets the drawing's height; the other cards sit in its middle
    expect(map.height).toBe(frame.height);
    const input = map.cards.find((card) => card.id === "input");
    expect(input?.y).toBe((map.height - STAGE_HEIGHT) / 2);
  });

  it("draws the steps a later start skips before the input and the steps an early stop leaves after the review", () => {
    const later = buildCampaignMap(draftOf((draft) => void (draft.steps = ["trajectory_generation"])), context());
    expect(later.cards.map((card) => card.id)).toEqual(["skipped:edge_case_generation", "skipped:scene_generation", "input", "trajectory_generation", "review", "skipped:simulation"]);
    expect(later.edges.map((edge) => edge.id)).toEqual(["input->trajectory_generation", "trajectory_generation->review"]);
    const skipped = later.cards.filter((card) => card.kind === "skipped");
    expect(skipped.map((card) => [card.page, texts(card.facts)])).toEqual([
      ["steps", ["Not run"]],
      ["steps", ["Not run"]],
      ["steps", ["Not run"]],
    ]);
    expect(later.frames).toEqual([]);
    expect(later.height).toBe(STAGE_HEIGHT);
  });

  it("reports the problems of each page on its cards and of each run on its own card", () => {
    const problems = { ...NO_PROBLEMS, input: 2, scenes: 1, runs: 3, steps: 1, resources: 4 };
    const map = buildCampaignMap(
      draftOf((draft) => {
        draft.runs = [
          { ...emptyRun("kinematic.replay"), id: "r1" },
          { ...emptyRun(""), id: "r2" },
        ];
      }),
      context({ problems, runProblems: [0, 3] })
    );
    const count = (id: string) => map.cards.find((card) => card.id === id)?.problems;
    expect([count("input"), count("scene_generation"), count("trajectory_generation"), count("run:r1"), count("run:r2"), count("review")]).toEqual([2, 1, 0, 0, 3, 0]);
    expect(map.settings.map((setting) => [setting.id, setting.problems])).toEqual([
      ["steps", 1],
      ["domain", 0],
      ["resources", 4],
      ["policy", 0],
    ]);
  });
});

describe("what the cards say", () => {
  it("counts the catalog's FECs, or what was named while the catalog is not loaded", () => {
    const draft = draftOf((next) => {
      next.scope = [{ id: "s", classes: ["4vessel_0obstacle_scenarios/fec1"], patterns: ["2vessel_0obstacle_*"] }];
    });
    const input = (map: ReturnType<typeof buildCampaignMap>) => map.cards.find((card) => card.id === "input");
    expect(texts(input(buildCampaignMap(draft, context()))?.facts ?? [])).toEqual(["4 FECs of the catalog"]);
    expect(texts(input(buildCampaignMap(draft, context({ classes: undefined })))?.facts ?? [])).toEqual(["1 FEC, 1 pattern"]);
    expect(inputFecs(draft, classes)).toBe(4);
    expect(inputFecs(draft, undefined)).toBeNull();
  });

  it("asks for input while nothing is chosen, and counts scenario files and items by source", () => {
    const inputCard = (map: ReturnType<typeof buildCampaignMap>) => map.cards.find((card) => card.id === "input") as (typeof map.cards)[number];
    const empty = inputCard(buildCampaignMap(draftOf(), context()));
    expect(empty.facts).toEqual([{ text: "Nothing chosen yet", tone: "warn" }]);

    const withFile = draftOf((draft) => {
      draft.input.scenarios = [{ id: "f", fileName: "a.problem", name: "a", ref: { sha256: "c".repeat(64), size_bytes: 1, kind: "functional_scenario" }, uploadedAt: 0 }];
    });
    expect(texts(inputCard(buildCampaignMap(withFile, context())).facts)).toEqual(["1 functional scenario"]);
    expect(inputFecs(withFile, classes)).toBe(1);

    const scenes = draftOf((draft) => {
      draft.steps = ["trajectory_generation", "simulation"];
      draft.input.items = [item("a", { campaign_id: "c1", case_id: 1, step: "scene_generation" }), item("b", { campaign_id: "c1", case_id: 2, step: "scene_generation" }), item("c", { file: "c.json" })];
    });
    const input = buildCampaignMap(scenes, context()).cards.find((card) => card.id === "input");
    expect(texts(input?.facts ?? [])).toEqual(["3 scenes", "2 from Campaign History, 1 file"]);
  });

  it("says the monitor and the settings of each generation step", () => {
    const map = buildCampaignMap(
      draftOf((draft) => {
        draft.sceneMonitor = "post_hoc";
        draft.domain.enforceLowTcpa = true;
        draft.trajectories.parameters = { max_iterations: 100 };
      }),
      context()
    );
    const card = (of: ReturnType<typeof buildCampaignMap>, id: string) => of.cards.find((entry) => entry.id === id) as (typeof of.cards)[number];
    expect(texts(card(map, "scene_generation").facts)).toEqual(["Post hoc monitor", "At most 60 s per try", "Low TCPA enforced"]);
    expect(texts(card(map, "trajectory_generation").facts)).toEqual(["Monitor-guided planner", "1 parameter changed", "No monitor"]);

    const unknown = buildCampaignMap(draftOf((draft) => void (draft.trajectories.generator = "unheard_of")), context());
    expect(card(unknown, "trajectory_generation").facts[0]).toEqual({ text: "unheard_of", tone: "bad" });
  });

  it("names each run by its name, stack, monitor and repeats", () => {
    const map = buildCampaignMap(
      draftOf((draft) => {
        draft.runs = [
          { ...emptyRun("kinematic.usv_navigation", "live"), id: "r1", name: "controller", repeats: 3, earlyStop: true },
          { ...emptyRun("", "empty"), id: "r2" },
        ];
      }),
      context()
    );
    const runs = map.cards.filter((card) => card.kind === "run");
    expect(runs.map((card) => [card.title, ...texts(card.facts)])).toEqual([
      ["Run 1: controller", "USV Navigation on the kinematic layer", "Live monitor, 3 repeats, early stop"],
      ["Run 2", "No stack chosen", "No monitor"],
    ]);
    expect(runs[1].facts[0].tone).toBe("warn");
  });

  it("states the control node's check and the tasks planned per FEC on the review card, a line a step", () => {
    const draft = draftOf((next) => {
      next.scope = [{ id: "s", classes: ["3vessel_0obstacle_scenarios/fec1"], patterns: [] }];
      next.scenes.replicas = 2;
      next.trajectories.replicas = 3;
      next.execution.replicas = 2;
      next.runs = [
        { ...emptyRun("kinematic.replay"), id: "r1" },
        { ...emptyRun("kinematic.replay"), id: "r2", repeats: 2 },
      ];
    });
    const review = buildCampaignMap(draft, context({ review: "accepted" })).cards.find((card) => card.id === "review");
    expect(review?.facts).toEqual([
      { text: "Accepted by the control node", tone: "ok" },
      { text: "Tasks per FEC:", tone: "muted" },
      { text: "2 scene generation", tone: "muted" },
      { text: "6 trajectory generation", tone: "muted" },
      { text: "24 simulation", tone: "muted" },
    ]);
    const scenesOnly = buildCampaignMap({ ...draft, steps: ["scene_generation"] }, context({ review: "refused" })).cards.find((card) => card.id === "review");
    expect(texts(scenesOnly?.facts ?? [])).toEqual(["Refused by the control node", "Tasks per FEC:", "2 scene generation"]);
  });

  it("makes the review card as tall as its lines, and the drawing with it", () => {
    const draft = draftOf((next) => {
      next.steps = ["trajectory_generation", "simulation"];
      next.input.items = [item("a", { file: "a.json" })];
    });
    const map = buildCampaignMap(draft, context());
    const review = map.cards.find((card) => card.id === "review") as (typeof map.cards)[number];
    expect(review.height).toBe(CARD_HEAD_HEIGHT + review.facts.length * FACT_HEIGHT);
    expect(review.height).toBeGreaterThan(STAGE_HEIGHT);
    expect(map.height).toBeGreaterThanOrEqual(review.y + review.height);
    expect(review.y).toBe((map.height - review.height) / 2);
  });

  it("plans nothing on the review card while the input brings no FEC", () => {
    const review = buildCampaignMap(draftOf(), context()).cards.find((card) => card.id === "review");
    expect(texts(review?.facts ?? [])).toEqual(["Not checked on the control node"]);
    // The catalog is not read yet: the tasks per FEC need no count of FECs
    const named = draftOf((next) => void (next.scope[0].patterns = ["2vessel_*"]));
    const unread = buildCampaignMap(named, context({ classes: undefined })).cards.find((card) => card.id === "review");
    expect(texts(unread?.facts ?? [])).toEqual(["Not checked on the control node", "Tasks per FEC:", "1 scene generation", "1 trajectory generation", "1 simulation"]);
  });
});

describe("the settings of the whole campaign", () => {
  const KINEMATIC_RUNS: RequiredCapability = { jobType: "simulation", components: ["asv_system/replay", "control_layer/none", "simulation_layer/kinematic"], stage: "simulate", reason: "the runs" };
  const GAZEBO_RUNS: RequiredCapability = { jobType: "simulation", components: ["asv_system/replay", "control_layer/ardupilot", "simulation_layer/gazebo"], stage: "simulate", reason: "the runs" };
  const plan = (missing: RequiredCapability[]): ResourcePlan => ({
    required: [],
    coverage: [],
    missing,
    usable: [workerNodeViewSchema.parse(sampleWorkerNode())],
    unknownWorkerNodes: [],
  });

  it("says the name and the chain, the domain, the machines and the policy", () => {
    const map = buildCampaignMap(
      draftOf((draft) => {
        draft.steps = ["trajectory_generation", "simulation"];
        draft.domain.custom = true;
        draft.policy.seed = 7;
        draft.policy.maxTasks = 100;
      }),
      context({ plan: plan([]) })
    );
    expect(map.settings.map((setting) => [setting.page, ...texts(setting.facts)])).toEqual([
      ["steps", "sweep", "Trajectory generation to simulation"],
      ["domain", "Customized for this campaign"],
      ["resources", "Every machine, automatically", "1 machine usable"],
      ["policy", "Keep everything, base seed 7", "1 stop condition"],
    ]);
  });

  it("warns about a missing name and machines the campaign cannot start without", () => {
    const map = buildCampaignMap(
      draftOf((draft) => {
        draft.name = " ";
        draft.steps = ["scene_generation"];
      }),
      context({ plan: plan([KINEMATIC_RUNS, GAZEBO_RUNS]) })
    );
    const [steps, , resources] = map.settings;
    expect(steps.facts).toEqual([
      { text: "No name yet", tone: "warn" },
      { text: "Scene generation only", tone: "muted" },
    ]);
    const first = needLabel(KINEMATIC_RUNS); // the resources step's name of the need, with the components the runs need
    expect(first.startsWith("simulation with ")).toBe(true);
    expect(resources.facts).toEqual([{ text: `Missing: S${first.slice(1)} and 1 more`, tone: "bad" }]);
  });

  it("says the machines are not read yet without a plan", () => {
    const map = buildCampaignMap(draftOf(), context());
    // There is nothing to choose: the card says what the campaign runs on
    expect(texts(map.settings[2].facts)).toEqual(["Every machine, automatically", "Machines not read yet"]);
  });
});

describe("reviewStatusOf", () => {
  const yaml = "format: 3\n";

  it("waits for the browser's own problems, then follows the control node's answer to the current config", () => {
    expect(reviewStatusOf(2, { status: "valid", yaml }, yaml)).toBe("incomplete");
    expect(reviewStatusOf(0, { status: "idle", yaml: null }, yaml)).toBe("unchecked");
    expect(reviewStatusOf(0, { status: "checking", yaml }, yaml)).toBe("checking");
    expect(reviewStatusOf(0, { status: "valid", yaml }, yaml)).toBe("accepted");
    expect(reviewStatusOf(0, { status: "invalid", yaml }, yaml)).toBe("refused");
    expect(reviewStatusOf(0, { status: "error", yaml }, yaml)).toBe("failed");
  });

  it("treats an answer to an older config as not checked", () => {
    expect(reviewStatusOf(0, { status: "valid", yaml: "format: 2\n" }, yaml)).toBe("unchecked");
  });
});

describe("drawingOffset", () => {
  it("centers a drawing that fits", () => {
    expect(drawingOffset(1000, 600, 1, null, 16)).toBe(200);
  });

  it("starts a wider drawing at its left end while the page's cards are in view", () => {
    expect(drawingOffset(800, 1000, 0.7, null, 16)).toBe(16);
    expect(drawingOffset(800, 1000, 0.7, 400, 16)).toBe(16);
  });

  it("brings cards further right to the right edge, never past the drawing's end", () => {
    // The cards end at 1400 * 0.7 = 980 in the canvas and are moved to end at 800 - 16 = 784
    expect(drawingOffset(800, 1000, 0.7, 1400, 16)).toBeCloseTo(784 - 980);
    expect(drawingOffset(800, 1000, 0.7, 1500, 16)).toBe(800 - 16 - 1000);
  });
});

describe("card sizes", () => {
  it("keeps every card of a step as wide as the others", () => {
    const map = buildCampaignMap(draftOf(), context());
    expect(new Set(map.cards.filter((card) => card.kind !== "skipped").map((card) => card.width))).toEqual(new Set([CARD_WIDTH]));
  });
});

describe("a campaign that generates edge cases", () => {
  const generatesEdgeCases = (change: (draft: WizardDraft) => void = () => undefined) =>
    draftOf((draft) => {
      draft.steps = ["edge_case_generation", "scene_generation"];
      draft.edgeCaseGeneration.specification = "class OS.";
      draft.edgeCaseGeneration.scopes = ["TS = 2, StaticObstacle = 0"];
      draft.scenes.replicas = 2;
      change(draft);
    });

  it("draws the edge case generation first, after the input, opening its page", () => {
    const map = buildCampaignMap(generatesEdgeCases(), context());
    expect(map.cards.map((card) => [card.id, card.kind, card.page])).toEqual([
      ["input", "input", "input"],
      ["edge_case_generation", "stage", "edgeCaseGeneration"],
      ["scene_generation", "stage", "scenes"],
      ["review", "review", "review"],
      ["skipped:trajectory_generation", "skipped", "steps"],
      ["skipped:simulation", "skipped", "steps"],
    ]);
    expect(map.edges.map((edge) => edge.id)).toEqual(["input->edge_case_generation", "edge_case_generation->scene_generation", "scene_generation->review"]);
  });

  it("says the scope and the cap, that the input comes from the edge case generation and the tasks per generated FEC", () => {
    const map = buildCampaignMap(generatesEdgeCases(), context());
    const card = (id: string) => map.cards.find((entry) => entry.id === id) as (typeof map.cards)[number];
    expect(texts(card("edge_case_generation").facts)).toEqual(["Scope TS = 2, StaticObstacle = 0", "At most 1000 FECs"]);
    expect(texts(card("input").facts)).toEqual(["None: the FECs come from the edge case generation"]);
    expect(texts(card("review").facts)).toEqual(["Not checked on the control node", "Tasks per generated FEC:", "2 scene generation"]);
    expect(inputFecs(generatesEdgeCases(), classes)).toBeNull();
    const alone = buildCampaignMap(generatesEdgeCases((draft) => void (draft.steps = ["edge_case_generation"])), context());
    expect(texts(alone.cards.find((entry) => entry.id === "review")?.facts ?? [])).toEqual(["Not checked on the control node", "The FECs are counted by the edge case generation"]);
  });

  it("counts several scopes, the cap and the replicas of each", () => {
    const map = buildCampaignMap(
      generatesEdgeCases((draft) => {
        draft.edgeCaseGeneration.scopes = ["TS = 2", "TS = 3"];
        draft.edgeCaseGeneration.replicas = 3;
      }),
      context()
    );
    expect(texts(map.cards.find((entry) => entry.id === "edge_case_generation")?.facts ?? [])).toEqual(["2 scopes", "At most 1000 FECs per scope", "3 replicas per scope"]);
    const bad = buildCampaignMap(generatesEdgeCases((draft) => void (draft.edgeCaseGeneration.scopes = ["TS = 2", ""])), context());
    expect(bad.cards.find((entry) => entry.id === "edge_case_generation")?.facts[0]).toEqual({ text: "1 of 2 scopes not valid", tone: "warn" });
  });

  it("warns about a missing specification and an invalid scope, and says every FEC without a cap", () => {
    const map = buildCampaignMap(
      generatesEdgeCases((draft) => {
        draft.edgeCaseGeneration.specification = " ";
        draft.edgeCaseGeneration.scopes = ["TS = 3..1"];
        draft.edgeCaseGeneration.maxFecs = null;
      }),
      context()
    );
    const facts = map.cards.find((entry) => entry.id === "edge_case_generation")?.facts ?? [];
    expect(facts).toEqual([
      { text: "No specification yet", tone: "warn" },
      { text: "The scope is not valid", tone: "warn" },
      { text: "Every FEC", tone: "muted" },
    ]);
  });
});

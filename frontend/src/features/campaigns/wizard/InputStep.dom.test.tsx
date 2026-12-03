import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { campaignRowSchema, classViewSchema, type ClassView } from "../../../domain/cluster/schemas";
import { taskRowSchema, type TaskRow } from "../../../domain/cluster/historyApi";
import { OperatorApiError } from "../../../domain/cluster/operatorApi";
import { sampleClass } from "../../../test/fixtures/clusterViews";
import { sampleArtifactRef, sampleCampaignRow, sampleTaskRow, sampleWorkbenchRow } from "../../../test/fixtures/historyViews";
import { InputStep } from "./InputStep";
import { parseReasons } from "./reasons";
import type { CatalogState } from "./stepTypes";
import { StepHarness, WithQueries } from "./wizardTestHarness";
import { draftOf } from "./wizardTestData";
import type { WizardDraft } from "./wizardState";

const mocks = vi.hoisted(() => ({
  client: { baseUrl: "http://control-node.test", listClasses: vi.fn() },
  uploadArtifact: vi.fn(),
  listHistory: vi.fn(),
  listStepTasks: vi.fn(),
}));

vi.mock("../useCampaignData", () => ({ useOperatorClient: () => mocks.client }));
vi.mock("../../../domain/cluster/historyApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../domain/cluster/historyApi")>()),
  uploadArtifact: mocks.uploadArtifact,
  listHistory: mocks.listHistory,
  listStepTasks: mocks.listStepTasks,
}));

const catalog: CatalogState = { classes: [], classesError: null, classesLoading: false, stacks: undefined, stacksError: null, stacksLoading: false, retry: () => undefined };
const SCENE_SHA = "5".repeat(64);

function ref(overrides: Record<string, unknown> = {}) {
  return sampleArtifactRef({ sha256: SCENE_SHA, ...overrides });
}

function setup(change: (draft: WizardDraft) => void, reasons = parseReasons([])) {
  const seen: WizardDraft[] = [];
  render(
    <WithQueries>
      <StepHarness Page={InputStep} extra={{ catalog }} initial={draftOf(change)} reasons={reasons} onDraft={(draft) => seen.push(draft)} />
    </WithQueries>
  );
  return { latest: () => seen[seen.length - 1], user: userEvent.setup() };
}

function file(name: string, text: string): File {
  return new File([text], name, { type: "application/json" });
}

/** Opens the input selector for outputs of Campaign History and gives its dialog. */
async function openHistory(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Choose from Campaign History..." }));
  return screen.getByRole("dialog");
}

beforeEach(() => {
  mocks.uploadArtifact.mockReset();
  mocks.listHistory.mockReset();
  mocks.listStepTasks.mockReset();
  mocks.client.listClasses.mockReset();
});

describe("Input for a start with scene generation", () => {
  it("uploads a scenario file as a functional scenario and shows it, without a quota of its own", async () => {
    mocks.uploadArtifact.mockResolvedValue(ref({ kind: "functional_scenario", media_type: "text/plain", size_bytes: 812 }));
    const { latest, user } = setup(() => undefined);
    await user.upload(screen.getByLabelText("Add scenario files"), file("my_head_on.problem", "problem p { }"));
    await waitFor(() => expect(latest().input.scenarios).toHaveLength(1));
    expect(mocks.uploadArtifact).toHaveBeenCalledWith(mocks.client, "problem p { }", "functional_scenario", "text/plain");
    expect(latest().input.scenarios[0]).toMatchObject({ name: "my_head_on", fileName: "my_head_on.problem", ref: { sha256: SCENE_SHA, kind: "functional_scenario" } });

    const row = screen.getByRole("row", { name: "Functional scenario 1" });
    expect(within(row).getByText(/the control node deletes it in about 24 hours unless a campaign uses it/)).toBeVisible();
    expect(within(row).getByText(/file my_head_on\.problem/)).toBeVisible();
    expect(screen.queryByRole("columnheader", { name: "Quota" })).not.toBeInTheDocument();
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: "Remove functional scenario 1" }));
    expect(latest().input.scenarios).toEqual([]);
  });

  it("opens the file picker from a button, as the other pages do, and keeps the browser's own file field hidden", async () => {
    const { user } = setup(() => undefined);
    const picker = screen.getByLabelText("Add scenario files") as HTMLInputElement;
    expect(picker).not.toBeVisible();
    const opened = vi.spyOn(picker, "click");
    await user.click(screen.getByRole("button", { name: "Add scenario files..." }));
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("says that uploaded files expire after 24 hours", () => {
    setup(() => undefined);
    expect(screen.getAllByText(/kept for 24 hours/).length).toBeGreaterThan(0);
  });

  it("shows why an upload failed and lets it be dismissed", async () => {
    mocks.uploadArtifact.mockRejectedValue(new OperatorApiError("http", "the file is larger than the limit", "/cluster/artifacts", 413));
    const { latest, user } = setup(() => undefined);
    await user.upload(screen.getByLabelText("Add scenario files"), file("big.problem", "x"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("big.problem");
    expect(latest()).toBeUndefined();
    await user.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the control node's reasons on the scenario file they name", () => {
    setup(
      (draft) => {
        draft.input.scenarios = [{ id: "s1", fileName: "a.problem", name: "a", ref: { sha256: SCENE_SHA, size_bytes: 3, kind: "functional_scenario" }, uploadedAt: Date.now() }];
      },
      parseReasons(["input.functional_scenarios.0 (a): no artifact abc in the artifact store"])
    );
    expect(within(screen.getByRole("row", { name: "Functional scenario 1" })).getByRole("alert")).toHaveTextContent("no artifact abc in the artifact store");
  });

  it("keeps the catalog scope below the functional scenarios", () => {
    setup(() => undefined);
    expect(screen.getByRole("heading", { name: "Catalog FECs" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Functional scenarios" })).toBeVisible();
  });

  describe("from the FECs an edge case generation of Campaign History found", () => {
    const edgeCaseGeneration = campaignRowSchema.parse(sampleWorkbenchRow({ campaign_id: "x1", name: "Two vessels", steps: ["edge_case_generation"] }));
    const empty = campaignRowSchema.parse(sampleCampaignRow({ campaign_id: "x2", name: "Nothing found", steps: ["edge_case_generation", "scene_generation"] }));
    const scenes = campaignRowSchema.parse(sampleCampaignRow({ campaign_id: "c1", name: "Head-on scenes" }));
    // The FECs of the edge case entry: the edge case generation's own class, and the two FECs its task found
    const fecs: ClassView[] = [
      classViewSchema.parse(sampleClass({ fec_id: "edge_case_generation", state: "complete", vessel_count: 0 })),
      classViewSchema.parse(sampleClass({ fec_id: "generated/00000", state: "complete", content_hash: "a".repeat(64) })),
      classViewSchema.parse(sampleClass({ fec_id: "generated/00001", state: "complete", content_hash: "b".repeat(64), vessel_count: 3, obstacle_count: 1 })),
    ];
    const edgeCaseGenerationAlone = [classViewSchema.parse(sampleClass({ fec_id: "edge_case_generation", state: "partial", vessel_count: 0 }))];

    function edgeCaseGenerations() {
      mocks.listHistory.mockResolvedValue({ items: [edgeCaseGeneration, empty, scenes], total: 3 });
      mocks.client.listClasses.mockImplementation(async (id: string) => (id === "x1" ? { items: fecs, total: fecs.length } : { items: edgeCaseGenerationAlone, total: 1 }));
    }

    it("lists only the entries that generated, with their FECs, and adds a FEC as a functional scenario with its source", async () => {
      edgeCaseGenerations();
      const { latest, user } = setup(() => undefined);
      const dialog = await openHistory(user);
      expect(within(dialog).getByRole("heading", { name: "FECs from Campaign History" })).toBeVisible();
      expect(await within(dialog).findByText("Two vessels")).toBeVisible();
      // The entry without the edge case generation has no FECs to offer
      expect(within(dialog).queryByText("Head-on scenes")).not.toBeInTheDocument();
      // An edge case generation that found nothing is listed but cannot be chosen
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Choose Nothing found" })).toBeDisabled());
      expect(within(dialog).getByText("none yet")).toBeVisible();
      expect(await within(dialog).findByText("2 FECs")).toBeVisible();

      await user.click(within(dialog).getByRole("button", { name: "Choose Two vessels" }));
      expect(await within(dialog).findByText("2 outputs in edge case generation")).toBeVisible();
      // The FECs come from the entry's FECs, not from its edge case generation tasks: a FEC several tasks found is one FEC
      expect(mocks.client.listClasses).toHaveBeenCalledWith("x1", expect.anything());
      expect(mocks.listStepTasks).not.toHaveBeenCalled();
      const second = within(dialog).getByRole("row", { name: /FEC 1 3 1/ });
      expect(second).toBeVisible();

      await user.click(within(dialog).getByRole("button", { name: "Add FEC 0" }));
      expect(latest().input.scenarios).toHaveLength(1);
      expect(latest().input.scenarios[0]).toMatchObject({
        name: "Two vessels FEC 0",
        ref: { sha256: "a".repeat(64), kind: "functional_scenario" },
        source: { campaign_id: "x1", entry: "Two vessels", fec_id: "generated/00000" },
        uploadedAt: null,
      });
      expect(within(dialog).getByRole("button", { name: "Added FEC 0" })).toBeDisabled();
      expect(within(dialog).getByText("1 functional scenario chosen for this campaign")).toBeVisible();

      await user.click(within(dialog).getByRole("button", { name: "Add every output (2)" }));
      await waitFor(() => expect(latest().input.scenarios).toHaveLength(2));
      expect(await within(dialog).findByText("Added 1 output.")).toBeVisible();

      await user.click(within(dialog).getByRole("button", { name: "Done" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      const row = screen.getByRole("row", { name: "Functional scenario 2" });
      expect(within(row).getByText(/FEC 1 of Two vessels, bbbbbbbbbb/)).toBeVisible();
      expect(within(row).getByText("Kept by the control node with the entry it came from.")).toBeVisible();
    });

    it("removes every scenario at once; a scenario has no quota, replicas or failure budget of its own", async () => {
      const { latest, user } = setup((draft) => {
        draft.input.scenarios = [
          { id: "s1", fileName: "a.problem", name: "a", ref: { sha256: SCENE_SHA, size_bytes: 3, kind: "functional_scenario" }, uploadedAt: Date.now() },
          {
            id: "s2",
            fileName: "FEC 0 of X",
            name: "b",
            ref: { sha256: "a".repeat(64), size_bytes: 3, kind: "functional_scenario" },
            uploadedAt: null,
            source: { campaign_id: "x1", entry: "X", fec_id: "generated/00000" },
          },
        ];
      });
      expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /quota/i })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Remove all 2 scenarios" }));
      expect(latest().input.scenarios).toEqual([]);
    });
  });
});

describe("Input for a later start", () => {
  const entries = [
    campaignRowSchema.parse(sampleCampaignRow({ campaign_id: "c1", name: "Head-on scenes" })),
    campaignRowSchema.parse(sampleWorkbenchRow({ campaign_id: "w1", name: "Trajectory run", steps: ["trajectory_generation"] })),
  ];
  // Three scene tasks of class-a: replicas 1 and 2 with their scenes, replica 3 dropped
  const scenes: TaskRow[] = [
    taskRowSchema.parse(sampleTaskRow({ task_id: 5, path: "0", replica_index: 0, artifact: ref({ sha256: "1".repeat(64) }) })),
    taskRowSchema.parse(sampleTaskRow({ task_id: 6, path: "1", replica_index: 1, artifact: ref({ sha256: "2".repeat(64) }) })),
    taskRowSchema.parse(sampleTaskRow({ task_id: 7, path: "2", replica_index: 2, state: "dropped", reason: "scene is not valid", artifact: null, valid: false })),
  ];

  function history() {
    mocks.listHistory.mockResolvedValue({ items: entries, total: entries.length });
    mocks.listStepTasks.mockImplementation(async (_client, _id, filters: { offset?: number }) => ({ items: (filters.offset ?? 0) === 0 ? scenes : [], total: scenes.length }));
  }

  it("lists the entries that have scenes, then their outputs, and adds a chosen scene as an item with its source", async () => {
    history();
    const { latest, user } = setup((draft) => void (draft.steps = ["trajectory_generation"]));
    // The page keeps only the selector's button; Campaign History opens in a dialog of its own
    expect(mocks.listHistory).not.toHaveBeenCalled();
    await openHistory(user);
    expect(await screen.findByText("Head-on scenes")).toBeVisible();
    // The workbench entry ran trajectory generation only: it has no scenes
    expect(screen.queryByText("Trajectory run")).not.toBeInTheDocument();
    expect(mocks.listHistory).toHaveBeenCalledWith(mocks.client, { q: undefined, limit: 100, offset: 0 }, expect.anything());
    expect(await screen.findByText("3 scenes")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Choose Head-on scenes" }));
    expect(await screen.findByText("3 outputs in scene generation")).toBeVisible();
    expect(mocks.listStepTasks).toHaveBeenCalledWith(mocks.client, "c1", { step: "scene_generation", limit: 25, offset: 0 }, expect.anything());
    // A dropped task has no scene to start from
    expect(screen.getByRole("button", { name: "Add task 3 of class-a" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Add task 2 of class-a" }));
    expect(latest().input.items).toHaveLength(1);
    expect(latest().input.items[0]).toMatchObject({
      name: "Head-on scenes task 2",
      ref: { sha256: "2".repeat(64), kind: "scene" },
      source: { campaign_id: "c1", task_id: 6, step: "scene_generation" },
      uploadedAt: null,
    });
    expect(screen.getByRole("button", { name: "Added task 2 of class-a" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.getByRole("row", { name: "Input item 1" })).toBeVisible();
  });

  it("reads older entries of Campaign History on request", async () => {
    const older = campaignRowSchema.parse(sampleCampaignRow({ campaign_id: "c0", name: "Older scenes" }));
    mocks.listHistory.mockImplementation(async (_client, filters: { offset?: number }) => ((filters.offset ?? 0) === 0 ? { items: entries, total: 3 } : { items: [older], total: 3 }));
    mocks.listStepTasks.mockResolvedValue({ items: scenes, total: scenes.length });
    const { user } = setup((draft) => void (draft.steps = ["trajectory_generation"]));
    await openHistory(user);
    expect(await screen.findByText("Head-on scenes")).toBeVisible();
    expect(screen.queryByText("Older scenes")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show older entries" }));
    expect(await screen.findByText("Older scenes")).toBeVisible();
    expect(mocks.listHistory).toHaveBeenLastCalledWith(mocks.client, { q: undefined, limit: 100, offset: 2 }, expect.anything());
    expect(screen.queryByRole("button", { name: "Show older entries" })).not.toBeInTheDocument();
  });

  it("searches the entries by name once typing pauses, not on every key", async () => {
    history();
    const { user } = setup((draft) => void (draft.steps = ["trajectory_generation"]));
    await openHistory(user);
    await screen.findByText("Head-on scenes");
    const reads = mocks.listHistory.mock.calls.length;
    await user.type(screen.getByRole("searchbox", { name: "Find an entry by name" }), "head");
    await waitFor(() => expect(mocks.listHistory).toHaveBeenLastCalledWith(mocks.client, { q: "head", limit: 100, offset: 0 }, expect.anything()));
    // one read for the whole word, none for "h", "he" or "hea"
    expect(mocks.listHistory.mock.calls.slice(reads).map((call) => call[1].q)).toEqual(["head"]);
  });

  it("adds every usable output of the entry at once and skips the unusable one", async () => {
    history();
    const { latest, user } = setup((draft) => void (draft.steps = ["trajectory_generation"]));
    await openHistory(user);
    await user.click(await screen.findByRole("button", { name: "Choose Head-on scenes" }));
    await user.click(await screen.findByRole("button", { name: "Add every output (3)" }));
    await waitFor(() => expect(latest().input.items).toHaveLength(2));
    expect(latest().input.items.map((item) => item.name)).toEqual(["Head-on scenes task 1", "Head-on scenes task 2"]);
    expect(await screen.findByText("Added 2 outputs.")).toBeVisible();
    // Adding again finds nothing new
    await user.click(screen.getByRole("button", { name: "Add every output (3)" }));
    expect(await screen.findByText("Added 0 outputs.")).toBeVisible();
    expect(latest().input.items).toHaveLength(2);
  });

  it("offers the planned trajectories and the recorded runs of an entry to a simulation start, step by step", async () => {
    const both = campaignRowSchema.parse(sampleCampaignRow({ campaign_id: "c9", name: "Full chain", steps: ["scene_generation", "trajectory_generation", "simulation"] }));
    mocks.listHistory.mockResolvedValue({ items: [both], total: 1 });
    const trajectoryData = ref({ sha256: "3".repeat(64), kind: "trajectory_data", pointer: "/trajectories" });
    const planned = taskRowSchema.parse(sampleTaskRow({ task_id: 8, step: "trajectory_generation", parent_id: 5, path: "0/0", artifact: trajectoryData, complete: true }));
    mocks.listStepTasks.mockResolvedValue({ items: [planned], total: 1 });
    const { latest, user } = setup((draft) => void (draft.steps = ["simulation"]));
    await openHistory(user);
    expect(await screen.findByText("1 planned, 1 recorded")).toBeVisible();
    await user.click(await screen.findByRole("button", { name: "Choose Full chain" }));
    const steps = await screen.findByRole("group", { name: "Step of the entry" });
    expect(within(steps).getAllByRole("button").map((button) => button.textContent)).toEqual(["Trajectory generation", "Simulation"]);
    expect(await screen.findByText("1 output in trajectory generation")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Add task 1 / 1 of class-a" }));
    expect(latest().input.items[0]).toMatchObject({ ref: { kind: "trajectory_data", pointer: "/trajectories" }, source: { campaign_id: "c9", task_id: 8, step: "trajectory_generation" } });
    await user.click(within(steps).getByRole("button", { name: "Simulation" }));
    await waitFor(() => expect(mocks.listStepTasks).toHaveBeenLastCalledWith(mocks.client, "c9", { step: "simulation", limit: 25, offset: 0 }, expect.anything()));
  });

  it("uploads a scene file as one item that expires unless a campaign uses it", async () => {
    history();
    mocks.uploadArtifact.mockResolvedValue(ref({ kind: "scene", size_bytes: 321 }));
    const { latest, user } = setup((draft) => void (draft.steps = ["trajectory_generation"]));
    await user.upload(screen.getByLabelText("Add scene files (JSON)"), file("head_on.json", "{\"scene\": 1}"));
    await waitFor(() => expect(latest().input.items).toHaveLength(1));
    expect(mocks.uploadArtifact).toHaveBeenCalledWith(mocks.client, "{\"scene\": 1}", "scene", "application/json");
    expect(latest().input.items[0]).toMatchObject({ name: "head_on", source: { file: "head_on.json" }, ref: { kind: "scene", size_bytes: 321 } });
    expect(latest().input.items[0].uploadedAt).not.toBeNull();
    expect(screen.getByText(/the control node deletes it in about 24 hours unless a campaign uses it/)).toBeVisible();
  });

  it("uploads trajectory files for a simulation start", async () => {
    history();
    mocks.uploadArtifact.mockResolvedValue(ref({ kind: "trajectories" }));
    const { latest, user } = setup((draft) => void (draft.steps = ["simulation"]));
    await user.upload(screen.getByLabelText("Add trajectory files (JSON)"), file("plan.json", "{\"trajectories\": []}"));
    await waitFor(() => expect(latest().input.items).toHaveLength(1));
    expect(mocks.uploadArtifact).toHaveBeenCalledWith(mocks.client, "{\"trajectories\": []}", "trajectories", "application/json");
  });

  it("refuses a scene file that is not JSON before uploading it", async () => {
    history();
    const { user } = setup((draft) => void (draft.steps = ["trajectory_generation"]));
    await user.upload(screen.getByLabelText("Add scene files (JSON)"), file("bad.json", "{oops"));
    expect(await screen.findByRole("alert")).toHaveTextContent("bad.json: The file is not valid JSON.");
    expect(mocks.uploadArtifact).not.toHaveBeenCalled();
  });

  it("renames and removes items, and shows the control node's reason on the item it names", async () => {
    history();
    const { latest, user } = setup(
      (draft) => {
        draft.steps = ["trajectory_generation"];
        draft.input.items = [
          { id: "i1", name: "first", ref: { sha256: SCENE_SHA, size_bytes: 3, kind: "scene" }, source: { file: "a.json" }, uploadedAt: Date.now() },
          { id: "i2", name: "second", ref: { sha256: "6".repeat(64), size_bytes: 3, kind: "scene" }, source: { campaign_id: "c1", case_id: 2, step: "scene_generation" }, uploadedAt: null },
        ];
      },
      parseReasons(["input.items.1 (second): no artifact 666 in the artifact store"])
    );
    expect(within(screen.getByRole("row", { name: "Input item 2" })).getByRole("alert")).toHaveTextContent("no artifact 666");
    const name = screen.getByRole("textbox", { name: "Name of item 1" });
    await user.clear(name);
    await user.type(name, "renamed");
    expect(latest().input.items[0].name).toBe("renamed");
    await user.click(screen.getByRole("button", { name: "Remove item 2" }));
    expect(latest().input.items.map((item) => item.id)).toEqual(["i1"]);
    await user.click(screen.getByRole("button", { name: "Remove item 1" }));
    expect(latest().input.items).toEqual([]);
    expect(screen.getByText(/Nothing chosen yet/)).toBeVisible();
  });

  it("says when Campaign History did not load and loads again on request", async () => {
    mocks.listHistory.mockRejectedValueOnce(new OperatorApiError("http", "control node error", "/cluster/campaigns", 500)).mockResolvedValue({ items: entries, total: 2 });
    const { user } = setup((draft) => void (draft.steps = ["trajectory_generation"]));
    await openHistory(user);
    expect(await screen.findByRole("alert")).toHaveTextContent("Campaign History did not load");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Head-on scenes")).toBeVisible();
  });
});

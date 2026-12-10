import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaignDetailSchema, type CampaignConfig, type CampaignStep } from "../../../domain/cluster/schemas";
import { sampleCampaignDetail, sampleClass, sampleRunRecord, sampleVerdict } from "../../../test/fixtures/clusterViews";
import { SCENE_SHA, STATE_LOG_SHA, TRAJECTORY_DATA_SHA, sampleTaskRow } from "../../../test/fixtures/historyViews";
import { useHistoryStore } from "../historyStore";
import { Analytics } from "./Analytics";
import { DEFAULT_ANALYTICS_CHOICE } from "./analyticsChoice";
import { saveFigures } from "./exportFigure";

// The analytics against a fake operator API (fetch).

vi.mock("./exportFigure", async (importOriginal) => ({ ...(await importOriginal<typeof import("./exportFigure")>()), saveFigures: vi.fn() }));

const RULE_16 = "Rule 16: Early Action (os)";
const PROBLEM = `
  abstract class Vessel { Vessel[0..*] crossingFromPort }
  class OS extends Vessel.
  class TS extends Vessel.
  OS(os).
  TS(ts1).
  crossingFromPort(ts1, os).`;
/** The scene of the complete scene generation task: the own ship and a target ship head-on. */
const SCENE = JSON.stringify({
  best_scene: {
    _data: [
      [{ id: 0, type: "OSPassengerShip", length: 30, breadth: 10.5, draft: 1.8, mass: 346612, safety_radius: 120, _is_os: true, is_vessel: true }, { x: 0, y: 0, speed: 5, heading: Math.PI / 2 }],
      [{ id: 1, type: "UnspecifiedVesselType", length: 158, breadth: 55, draft: 9.5, mass: 51301592, safety_radius: 634, _is_os: false, is_vessel: true }, { x: 0, y: 9000, speed: 10, heading: -Math.PI / 2 }],
    ],
  },
});

const OWN = { id: 0, type: "OSPassengerShip", length: 30, breadth: 10.5, draft: 1.8, mass: 346612, safety_radius: 120, _is_os: true, is_vessel: true };
const TARGET = { id: 1, type: "UnspecifiedVesselType", length: 158, breadth: 55, draft: 9.5, mass: 51301592, safety_radius: 634, _is_os: false, is_vessel: true };
/** Three scenes a minute apart of the head-on encounter: the own ship slows and turns to starboard, the target ship comes on. */
const SCENE_LIST = [0, 1, 2].map((minute) => ({
  _data: [
    [OWN, { x: 0, y: 300 * minute, speed: 5 - minute, heading: Math.PI / 2 - (minute * Math.PI) / 12 }],
    [TARGET, { x: 0, y: 9000 - 600 * minute, speed: 10, heading: -Math.PI / 2 }],
  ],
}));
/** The plan of the complete trajectory generation task, with the monitor's frames, and the state log of the runs. */
const PLAN = JSON.stringify({ trajectories: { time_step: 60, scene_list: SCENE_LIST }, monitor_frames: [] });
const STATE_LOG = JSON.stringify({ time_step: 60, scene_list: SCENE_LIST });
const ARTIFACTS: Record<string, string> = { [SCENE_SHA]: SCENE, [TRAJECTORY_DATA_SHA]: PLAN, [STATE_LOG_SHA]: STATE_LOG };

let calls: URL[] = [];
let tasks: Record<string, Record<string, unknown>[]> = {};
let verdicts: Record<string, unknown>[] = [];
let runs: Record<string, unknown>[] = [];
/** Routes that answer 500, by the last part of their path. */
let broken = new Set<string>();

function json(body: unknown, total?: number, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: total === undefined ? {} : { "X-Total-Count": String(total) } });
}

async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(String(input));
  calls.push(url);
  const route = url.pathname.split("/").at(-1) ?? "";
  if (broken.has(route)) {
    return json({ detail: "the store is down" }, undefined, 500);
  }
  if (url.pathname.startsWith("/cluster/artifacts/")) {
    return new Response(ARTIFACTS[route] ?? PROBLEM);
  }
  const rows = route === "tasks" ? (tasks[url.searchParams.get("step") ?? ""] ?? []) : route === "verdicts" ? verdicts.filter((verdict) => verdict.step === url.searchParams.get("step")) : route === "run-records" ? runs : null;
  if (rows === null) {
    return json({ detail: "not found" }, undefined, 404);
  }
  const offset = Number(url.searchParams.get("offset"));
  return json(rows.slice(offset, offset + Number(url.searchParams.get("limit"))), rows.length);
}

const coverage = { planned: 1, complete: 1, lost: 0, in_flight: 0, cancelled: 0, not_reached: 0 };
const detail = campaignDetailSchema.parse({
  ...sampleCampaignDetail(),
  finished_at: "2026-10-26T10:00:00+00:00",
  fecs: [
    sampleClass({ fec_id: "a", vessel_count: 2, content_hash: "aaaa", steps: { scene_generation: coverage, simulation: coverage } }),
    sampleClass({ fec_id: "b", vessel_count: 3, content_hash: "bbbb", steps: { scene_generation: coverage, simulation: coverage } }),
  ],
});

/** A config of two named runs, monitored in both steps. */
const CONFIG = {
  current_version: 1,
  versions: [
    {
      version: 1,
      config_hash: "a",
      created_at: "2026-10-26T09:00:00+00:00",
      config: { scene_generation: { monitor: "post_hoc" }, execution: { runs: [{ name: "Gazebo", stack: { simulation_layer: "gazebo" }, monitor: "post_hoc" }, { name: "Kinematic", stack: { simulation_layer: "kinematic" }, monitor: "post_hoc" }] } },
    },
  ],
} as unknown as CampaignConfig;

function renderAnalytics(steps: CampaignStep[] = ["scene_generation", "simulation"]) {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <Analytics campaignId="c1" detail={detail} steps={steps} config={CONFIG} running={false} />
    </QueryClientProvider>
  );
}

const reads = (route: string) => calls.filter((url) => url.pathname.endsWith(`/${route}`));
const headings = () => screen.getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent);
const artifactsRead = () => calls.flatMap((url) => (url.pathname.startsWith("/cluster/artifacts/") ? [url.pathname.split("/").at(-1)!] : []));

beforeEach(() => {
  calls = [];
  broken = new Set();
  tasks = {
    scene_generation: [sampleTaskRow({ task_id: 1, fec_id: "a" }), sampleTaskRow({ task_id: 2, fec_id: "b", tries: 2, state: "dropped" })],
    trajectory_generation: [sampleTaskRow({ task_id: 4, fec_id: "a", step: "trajectory_generation", output_artifact: TRAJECTORY_DATA_SHA })],
    simulation: [sampleTaskRow({ task_id: 3, fec_id: "a", step: "simulation", run_index: 0, verdict: { state: "failed", failed_rules: [`os - ts1: ${RULE_16}`] } })],
  };
  verdicts = [
    { ...sampleVerdict, verdict_id: 1, fec_id: "a", step: "simulation", run_index: 0, rule_outcomes: { "os - ts1": { [RULE_16]: { failed: 70 } } } },
    { ...sampleVerdict, verdict_id: 2, fec_id: "a", step: "simulation", run_index: 1, state: "passed", rule_outcomes: { "os - ts1": { [RULE_16]: { passed: 70 } } } },
    { ...sampleVerdict, verdict_id: 3, fec_id: "a", step: "scene", state: "passed", rule_outcomes: {} },
  ];
  runs = [
    // Both runs follow one plan, so they start from one scene
    { ...sampleRunRecord, run_record_id: 1, fec_id: "a", run_index: 0, durations_s: { running_s: 700 }, artifacts: { state_log: STATE_LOG_SHA, trajectories: TRAJECTORY_DATA_SHA } },
    { ...sampleRunRecord, run_record_id: 2, fec_id: "a", run_index: 1, durations_s: { running_s: 18 }, artifacts: { state_log: STATE_LOG_SHA, trajectories: TRAJECTORY_DATA_SHA } },
  ];
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  vi.mocked(saveFigures).mockReset();
  useHistoryStore.setState({ analytics: DEFAULT_ANALYTICS_CHOICE, figureGrids: {} });
});

afterEach(() => vi.unstubAllGlobals());

describe("the analytics of a campaign", () => {
  it("have a view of the campaign, one per step after the edge case generation and one of the rules", async () => {
    renderAnalytics(["edge_case_generation", "scene_generation", "simulation"]);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Overview", "Scene generation", "Simulation", "Rules"]);
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("article", { name: "Complete tasks through the steps" })).toBeInTheDocument();
    expect(screen.getByText("3 tasks in 3 steps")).toBeInTheDocument();
    expect(reads("verdicts")).toHaveLength(0);
    expect(reads("run-records")).toHaveLength(0);
  });

  it("compare the runs of the config in the simulation, and read them then", async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Simulation" }));
    const wall = await screen.findByRole("article", { name: "Wall time per run" });
    expect(within(wall).getByText("Gazebo")).toBeInTheDocument();
    expect(within(wall).getByText("Kinematic")).toBeInTheDocument();
    expect(await screen.findByText("2 runs, vessels of 2 runs")).toBeInTheDocument();
    expect(reads("run-records")).toHaveLength(1);
  });

  it("draw the vessels of the simulated runs at their start and through time, each run apart, and read their state log once", async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Simulation" }));
    await screen.findByText("2 runs, vessels of 2 runs");
    // The two runs start from the scene of one plan
    expect(within(screen.getByRole("article", { name: "Speed" })).getByText("1 trajectory")).toBeInTheDocument();
    const motion = screen.getByRole("region", { name: "Motion through time" });
    const speed = within(motion).getByRole("article", { name: "Speed change through time" });
    // A panel per run, its name over it
    expect(within(speed).getAllByText("Gazebo")).not.toHaveLength(0);
    expect(within(speed).getAllByText("Kinematic")).not.toHaveLength(0);
    expect(within(screen.getByRole("region", { name: "Approach to the own ship" })).getByRole("article", { name: "Closest distance reached" })).toBeInTheDocument();
    expect(artifactsRead().filter((sha) => sha === STATE_LOG_SHA)).toHaveLength(1);
  });

  it("show the rules of the last monitored step, and those of another step or of other vessels on choice", async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Rules" }));
    const failed = await screen.findByRole("article", { name: "Failed rules" });
    expect(within(failed).getByText("16: Early Action")).toBeInTheDocument();
    expect(screen.getByText("2 monitored runs, 1 with a failed rule")).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Rules of" }), "target_ships");
    expect(screen.getByText("No rule failed, so there is nothing to draw.")).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Step" }), "scene_generation");
    expect(await screen.findByText("1 monitored scene, 0 with a failed rule")).toBeInTheDocument();
    expect(reads("verdicts").map((url) => url.searchParams.get("step"))).toEqual(["simulation", "scene"]);
    expect(useHistoryStore.getState().analytics).toEqual({ view: "rules", groupBy: "vessels", subject: "target_ships", scenarios: "all", ruleStep: "scene_generation", leftOutRules: [] });
  });

  it("count the valid scenarios alone on choice, for the rules of any vessel or the own ship", async () => {
    verdicts = [
      ...verdicts,
      { ...sampleVerdict, verdict_id: 4, fec_id: "b", step: "simulation", run_index: 0, rule_outcomes: { "os - ts1": { [RULE_16]: { failed: 50 } }, "ts1 - ts1": { "Rule 8(b): Course Change Persistence (ts1)": { failed: 20 } } } },
    ];
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Rules" }));
    expect(await screen.findByText("3 monitored runs, 2 with a failed rule")).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Rules of" }), "own_ship");
    await user.selectOptions(screen.getByRole("combobox", { name: "Scenarios" }), "valid");
    expect(screen.getByText("3 monitored runs, 2 valid, 1 of them with a failed rule")).toBeInTheDocument();
    expect(screen.getByText(/Only the valid runs count: those in which no target ship failed a rule/)).toBeInTheDocument();
    expect(screen.getByRole("article", { name: "Valid runs" })).toBeInTheDocument();
    expect(screen.getByRole("article", { name: "Failed rules in valid and other runs" })).toBeInTheDocument();
    expect(useHistoryStore.getState().analytics).toMatchObject({ subject: "own_ship", scenarios: "valid" });
    // The target ships' own rules never fail in a valid scenario, so the choice is not offered for them
    await user.selectOptions(screen.getByRole("combobox", { name: "Rules of" }), "target_ships");
    expect(screen.queryByRole("combobox", { name: "Scenarios" })).not.toBeInTheDocument();
    expect(screen.getByText("3 monitored runs, 1 with a failed rule")).toBeInTheDocument();
  });

  it("leave the rules out that are unticked, from every figure and count, and remember them", async () => {
    const RULE_8 = "Rule 8(b): Course Change Persistence";
    verdicts = [
      ...verdicts,
      { ...sampleVerdict, verdict_id: 4, fec_id: "b", step: "simulation", run_index: 0, rule_outcomes: { "os - os": { [`${RULE_8} (os)`]: { failed: 20 } } } },
      { ...sampleVerdict, verdict_id: 5, fec_id: "b", step: "simulation", run_index: 1, rule_outcomes: { "os - ts1": { [RULE_16]: { failed: 30 } }, "os - os": { [`${RULE_8} (os)`]: { failed: 40 } } } },
    ];
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Rules" }));
    expect(await screen.findByText("4 monitored runs, 3 with a failed rule")).toBeInTheDocument();
    const any = screen.getByRole("article", { name: "Runs with a failed rule" });
    expect(within(any).getByText("All")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Rules: all 2" }));
    const rule8 = screen.getByRole("checkbox", { name: /8\(b\): Course Change Persistence/ });
    expect(rule8).toBeChecked();
    expect(screen.getByRole("group", { name: "Rules counted" })).toHaveTextContent("failed in 2 runs");
    await user.click(rule8);
    expect(screen.getByText("4 monitored runs, 2 with a failed rule")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rules: 1 of 2" })).toBeInTheDocument();
    expect(screen.getByText(/Left out of every figure and count: 8\(b\): Course Change Persistence\./)).toBeInTheDocument();
    expect(within(screen.getByRole("article", { name: "Failed rules" })).queryByText("8(b): Course Change Persistence")).not.toBeInTheDocument();
    expect(useHistoryStore.getState().analytics.leftOutRules).toEqual([RULE_8]);
    await user.click(screen.getByRole("button", { name: "None" }));
    expect(screen.getByText("Every rule is left out: tick some under Rules.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByText("4 monitored runs, 3 with a failed rule")).toBeInTheDocument();
    expect(useHistoryStore.getState().analytics.leftOutRules).toEqual([]);
  });

  it("group the FECs by what their texts say where no monitor result tells their encounters", async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Scene generation" }));
    const success = await screen.findByRole("article", { name: "Success" });
    expect(within(success).getByText("Vessels of the FEC")).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Group FECs by" }), "encounter");
    expect(await screen.findByText(/CrS: crossing, OS stands on/)).toBeInTheDocument();
    expect(within(screen.getByRole("article", { name: "Success" })).getByText("CrS")).toBeInTheDocument();
    // The texts of the two FECs, and the scene of the complete task for the figures of its vessels
    expect(artifactsRead().sort()).toEqual(["aaaa", "bbbb", SCENE_SHA].sort());
  });

  const SCENE_FIGURES = [
    ...["outcomes", "success", "tries"].map((name) => `scene_generation_${name}`),
    ...["vessel_speed", "vessel_dimensions", "vessel_mass", "vessel_speed_against_length", "vessel_types", "target_distance", "target_closest_approach", "target_bearing_and_course"].map((name) => `scene_${name}`),
    ...["task_time", "complete_within_time"].map((name) => `scene_generation_${name}`),
  ];

  it("put the figures of every view in sections of what they show", async () => {
    const user = userEvent.setup();
    broken = new Set([SCENE_SHA]);
    renderAnalytics();
    const section = await screen.findByRole("region", { name: "Tasks by state" });
    expect(within(section).getByRole("article", { name: "Planned tasks by state" })).toBeInTheDocument();
    expect(headings()).toEqual(["Tasks by state", "FECs", "Monitor results", "Progress over time", "Time per step"]);
    await user.click(screen.getByRole("tab", { name: "Scene generation" }));
    expect(await screen.findByText("2 tasks, the vessels of 1 scene could not be read")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Outcome of the tasks" })).getByRole("article", { name: "Outcome of the tasks" })).toBeInTheDocument();
    expect(headings()).toEqual(["Outcome of the tasks", "Worker node time"]);
  });

  it("link to each section of a view, and scroll to the one chosen", async () => {
    const scrolledTo: Element[] = [];
    // jsdom does not scroll
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolledTo.push(this);
    };
    try {
      const user = userEvent.setup();
      renderAnalytics();
      await screen.findByRole("region", { name: "Tasks by state" });
      const links = within(screen.getByRole("navigation", { name: "Sections of the view" })).getAllByRole("button");
      expect(links.map((link) => link.getAttribute("aria-label"))).toEqual(["Tasks by state: 4 figures", "FECs: 2 figures", "Monitor results: 2 figures", "Progress over time: 3 figures", "Time per step: 3 figures"]);
      await user.click(screen.getByRole("button", { name: "Monitor results: 2 figures" }));
      expect(scrolledTo).toEqual([screen.getByRole("region", { name: "Monitor results" })]);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("show the vessels of the scenes of the scene generation in sections of their own, each scene read once", async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Scene generation" }));
    const vessels = await screen.findByRole("region", { name: "Vessels" });
    expect(within(vessels).getByRole("article", { name: "Speed" })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Encounter at the start" })).getByRole("article", { name: "Bearing and course of the target ships" })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Outcome of the tasks" })).getByRole("article", { name: "Outcome of the tasks" })).toBeInTheDocument();
    expect(headings()).toEqual(["Outcome of the tasks", "Vessels", "Encounter at the start", "Worker node time"]);
    expect(screen.getByText("2 tasks, vessels of 1 scene")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Overview" }));
    await user.click(screen.getByRole("tab", { name: "Scene generation" }));
    expect(await screen.findByRole("region", { name: "Vessels" })).toBeInTheDocument();
    expect(artifactsRead().filter((sha) => sha === SCENE_SHA)).toHaveLength(1);
  });

  it("draw the vessels of the planned trajectories at their start and through time, each plan read once", async () => {
    const user = userEvent.setup();
    renderAnalytics(["scene_generation", "trajectory_generation", "simulation"]);
    await user.click(screen.getByRole("tab", { name: "Trajectory generation" }));
    expect(await screen.findByText("1 task, vessels of 1 trajectory")).toBeInTheDocument();
    expect(headings()).toEqual(["Outcome of the tasks", "Vessels", "Encounter at the start", "Motion through time", "Approach to the own ship", "Worker node time"]);
    expect(within(screen.getByRole("region", { name: "Vessels" })).getByRole("article", { name: "Speed" })).toBeInTheDocument();
    const motion = screen.getByRole("region", { name: "Motion through time" });
    expect(within(motion).getByRole("article", { name: "Course change through time" })).toBeInTheDocument();
    expect(within(motion).getByRole("article", { name: "Length of the planned trajectories" })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Approach to the own ship" })).getByRole("article", { name: "Distance to the own ship through time" })).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Overview" }));
    await user.click(screen.getByRole("tab", { name: "Trajectory generation" }));
    expect(await screen.findByText("1 task, vessels of 1 trajectory")).toBeInTheDocument();
    expect(artifactsRead().filter((sha) => sha === TRAJECTORY_DATA_SHA)).toHaveLength(1);
  });

  it("save every figure of the view in one archive", async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Scene generation" }));
    await screen.findByRole("region", { name: "Encounter at the start" });
    await user.click(await screen.findByRole("button", { name: `Save all ${SCENE_FIGURES.length} figures` }));
    const [figures, name] = vi.mocked(saveFigures).mock.calls[0]!;
    expect(figures.map((figure) => figure.id)).toEqual(SCENE_FIGURES);
    expect(name).toBe("head-on sweep Scene generation");
    vi.mocked(saveFigures).mockRejectedValueOnce(new Error("no room"));
    await user.click(screen.getByRole("button", { name: `Save all ${SCENE_FIGURES.length} figures` }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The figures were not saved: no room");
  });

  it("draw and save a figure of several diagrams in the grid that was chosen for it", async () => {
    const user = userEvent.setup();
    const first = renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Rules" }));
    await user.selectOptions(await screen.findByRole("combobox", { name: "Grid of Failed rules by group, as a map" }), "1 column, 2 rows");
    expect(useHistoryStore.getState().figureGrids).toEqual({ rules_failure_map: 1 });
    first.unmount();
    renderAnalytics();
    expect(await screen.findByRole("combobox", { name: "Grid of Failed rules by group, as a map" })).toHaveDisplayValue("1 column, 2 rows");
    await user.click(screen.getByRole("button", { name: /^Save all/ }));
    const [figures] = vi.mocked(saveFigures).mock.calls[0]!;
    expect(figures.flatMap((figure) => (figure.grid === undefined ? [] : [[figure.gridKey, figure.grid]]))).toEqual([["rules_failure_map", 1]]);
  });

  it("read again what did not load", async () => {
    const user = userEvent.setup();
    broken = new Set(["tasks"]);
    renderAnalytics();
    expect(await screen.findByText(/The tasks did not load/)).toBeInTheDocument();
    broken = new Set();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("article", { name: "Complete tasks through the steps" })).toBeInTheDocument();
  });

  it("say that the monitor results did not load, and keep the choices", async () => {
    const user = userEvent.setup();
    broken = new Set(["verdicts"]);
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Rules" }));
    expect(await screen.findByText(/The monitor results did not load/)).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Rules of" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Save all/ })).not.toBeInTheDocument();
  });

  it("say when no task ended yet", async () => {
    tasks = {};
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Scene generation" }));
    expect(await screen.findByText("No scene generation task ended yet.")).toBeInTheDocument();
  });

  it("go back to the overview when the remembered view is of a step the campaign does not have", async () => {
    useHistoryStore.setState({ analytics: { ...DEFAULT_ANALYTICS_CHOICE, view: "trajectory_generation" } });
    renderAnalytics();
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(reads("tasks")).toHaveLength(2));
  });
});

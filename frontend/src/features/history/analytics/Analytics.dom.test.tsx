import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaignDetailSchema, type CampaignConfig, type CampaignStep } from "../../../domain/cluster/schemas";
import { sampleCampaignDetail, sampleClass, sampleRunRecord, sampleVerdict } from "../../../test/fixtures/clusterViews";
import { sampleTaskRow } from "../../../test/fixtures/historyViews";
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
    return new Response(PROBLEM);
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

beforeEach(() => {
  calls = [];
  broken = new Set();
  tasks = {
    scene_generation: [sampleTaskRow({ task_id: 1, fec_id: "a" }), sampleTaskRow({ task_id: 2, fec_id: "b", tries: 2, state: "dropped" })],
    simulation: [sampleTaskRow({ task_id: 3, fec_id: "a", step: "simulation", run_index: 0, verdict: { state: "failed", failed_rules: [`os - ts1: ${RULE_16}`] } })],
  };
  verdicts = [
    { ...sampleVerdict, verdict_id: 1, fec_id: "a", step: "simulation", run_index: 0, rule_outcomes: { "os - ts1": { [RULE_16]: { failed: 70 } } } },
    { ...sampleVerdict, verdict_id: 2, fec_id: "a", step: "simulation", run_index: 1, state: "passed", rule_outcomes: { "os - ts1": { [RULE_16]: { passed: 70 } } } },
    { ...sampleVerdict, verdict_id: 3, fec_id: "a", step: "scene", state: "passed", rule_outcomes: {} },
  ];
  runs = [
    { ...sampleRunRecord, run_record_id: 1, fec_id: "a", run_index: 0, durations_s: { running_s: 700 } },
    { ...sampleRunRecord, run_record_id: 2, fec_id: "a", run_index: 1, durations_s: { running_s: 18 } },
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
    expect(screen.getByText("2 runs")).toBeInTheDocument();
    expect(reads("run-records")).toHaveLength(1);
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
    expect(useHistoryStore.getState().analytics).toEqual({ view: "rules", groupBy: "vessels", subject: "target_ships", ruleStep: "scene_generation" });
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
    expect(calls.filter((url) => url.pathname.startsWith("/cluster/artifacts/")).map((url) => url.pathname.includes("aaaa") || url.pathname.includes("bbbb"))).toEqual([true, true]);
  });

  const SCENE_FIGURES = ["outcomes", "success", "task_time", "complete_within_time", "tries"].map((name) => `scene_generation_${name}`);

  it("put the figures of the overview in sections, and those of a step in none", async () => {
    const user = userEvent.setup();
    renderAnalytics();
    const section = await screen.findByRole("region", { name: "Tasks" });
    expect(within(section).getByRole("article", { name: "Planned tasks by state" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent)).toEqual(["Tasks", "FECs and monitor results", "Time and worker nodes"]);
    await user.click(screen.getByRole("tab", { name: "Scene generation" }));
    expect(await screen.findByRole("article", { name: "Outcome of the tasks" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 4 })).not.toBeInTheDocument();
  });

  it("save every figure of the view in one archive", async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole("tab", { name: "Scene generation" }));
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

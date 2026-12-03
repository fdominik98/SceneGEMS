import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../../app/uiStore";
import { useDisclosureStore } from "../../components/disclosureStore";
import { resetLiveChannels } from "../../domain/cluster/liveChannels";
import { sampleCampaignDetail, sampleClass, sampleTask, sampleTaskDetail, sampleTaskJob } from "../../test/fixtures/clusterViews";
import {
  sampleCampaignRow,
  sampleFindings,
  sampleHistoryRows,
  sampleMonitorVerdict,
  sampleRunningWorkbenchRow,
  sampleSimulationTask,
  sampleTrajectoryTask,
  sampleWorkbenchRow,
} from "../../test/fixtures/historyViews";
import { sampleCatalogStacks } from "../../test/fixtures/campaignCatalog";
import { MockWebSocket } from "../../test/mockWebSocket";
import { useWizardStore } from "../campaigns/wizard/wizardState";
import { useWorkbenchTargetStore } from "../workbench/pages/workbenchTarget";
import { DEFAULT_ANALYTICS_CHOICE } from "./analytics/analyticsChoice";
import { HistorySection } from "./HistorySection";
import { INITIAL_LIST_VIEW } from "./campaignModel";
import { useHistoryStore } from "./historyStore";
import { DEFAULT_STEP_TASK_QUERY } from "./useHistoryData";

// Campaign History against a fake operator API (fetch) and a fake live channel socket.

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
}

let calls: Call[] = [];
let deleteStatus = 204;
/** The tasks the tasks route lists for a step. */
let outputs: Record<string, unknown>[] = [];
/** The tasks the tasks route lists by state when no step is named. */
let failedTasks: Record<string, unknown>[] = [];
let droppedTasks: Record<string, unknown>[] = [];
/** What the findings route answers; null answers 404. */
let findings: Record<string, unknown> | null = null;
/** What the detail route answers differently from the sample detail. */
let detailOverride: Record<string, unknown> = {};
/** What the config route answers; null answers 404. */
let entryConfig: Record<string, unknown> | null = null;
/** Whether the control node answers its stack catalog (it answers 404 otherwise). */
let stacksServed = true;

const CLUSTER_DOMAIN = { colregs_constants: "A: 1\n", vessel_types: "Ferry: {}\n", obstacle_types: "Buoy: {}\n" };

/** The config of the campaign c1 as the control node stores it: every default filled in, the cluster's domain contents written in. */
const STORED_CAMPAIGN_CONFIG = {
  format: 3,
  name: "head-on sweep",
  description: "",
  steps: ["scene_generation", "trajectory_generation"],
  scope: [{ fecs: ["2vessel_0obstacle_scenarios/fec1"], patterns: [], quota: 5, failure_budget: 1 }],
  input: { functional_scenarios: [], items: [] },
  domain: { ...CLUSTER_DOMAIN, scene_generation_timeout_s: 90, enforce_low_tcpa: false },
  scene_generation: { monitor: "post_hoc" },
  trajectories: { generator: "straight", params: {}, timespan_s: 600.0, timeout_s: 1800.0, monitor: "post_hoc" },
  resources: { worker_nodes: [], required_labels: {}, queue_depth: { generate_scene: 16, generate_trajectories: 16, simulate: 32, monitor: 32, calibrate: 8 }, priority: 0 },
  policy: { retention: "all", keep_frames: false, seed: 7, stop: { max_cases: null, max_failed_verdicts: null, max_duration_s: null } },
};

function json(body: unknown, total?: number, status = 200): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (total !== undefined) {
    headers["X-Total-Count"] = String(total);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function detailOf(row: Record<string, unknown>): Record<string, unknown> {
  const detail = sampleCampaignDetail();
  return { ...row, totals: detail.totals, fecs: row.kind === "campaign" ? detail.fecs : [], ...detailOverride };
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  calls.push({ method, path: url.pathname, query: url.searchParams });
  const parts = url.pathname.split("/").filter(Boolean);
  if (url.pathname === "/cluster/campaigns" && method === "GET") {
    return json(sampleHistoryRows, sampleHistoryRows.length);
  }
  if (parts[0] === "cluster" && parts[1] === "campaigns" && parts.length === 3) {
    if (method === "DELETE") {
      return deleteStatus === 204 ? new Response(null, { status: 204 }) : json({ detail: "campaign wb1 is running" }, undefined, deleteStatus);
    }
    const row = sampleHistoryRows.find((entry) => entry.campaign_id === parts[2]);
    return row ? json(detailOf(row)) : json({ detail: "no such campaign" }, undefined, 404);
  }
  if (parts[3] === "tasks" && parts.length === 5) {
    return json(sampleTaskDetail({ task_id: Number(parts[4]), state: "failed", reason: "on try 2 of 2: pHelmIvP did not acknowledge the tick", jobs: [sampleTaskJob()] }));
  }
  if (parts[3] === "tasks" && url.searchParams.has("step")) {
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? outputs.length);
    return json(outputs.slice(offset, offset + limit), outputs.length);
  }
  if (parts[3] === "tasks") {
    const listed = url.searchParams.get("state") === "failed" ? failedTasks : url.searchParams.get("state") === "dropped" ? droppedTasks : [];
    return json(listed, listed.length);
  }
  if (parts[3] === "findings" && findings !== null) {
    return json(findings);
  }
  if (parts[3] === "export" && parts[4] === "size") {
    return json({ outputs: 3, artifacts: 3, stored_bytes: 2048, outputs_available: true });
  }
  if (parts[3] === "config" && entryConfig !== null) {
    return json({ current_version: 1, versions: [{ version: 1, config_hash: "a", created_at: "2026-10-28T10:00:00+00:00", config: entryConfig }] });
  }
  if (url.pathname === "/cluster/catalog/stacks" && stacksServed) {
    return json(sampleCatalogStacks);
  }
  if (url.pathname === "/cluster/domain") {
    return json({ ...CLUSTER_DOMAIN, saved: true, updated_at: null, editable: true });
  }
  if (parts[3] === "events" || url.pathname === "/cluster/worker-nodes") {
    return json([], 0);
  }
  return json({ detail: "not found" }, undefined, 404);
}

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <HistorySection />
    </QueryClientProvider>
  );
}

/** The toggle of a section of an entry's page. */
function sectionToggle(title: string): Promise<HTMLElement> {
  return screen.findByRole("button", { name: new RegExp(`^${title}`) });
}

/** Opens a section of an entry's page that is closed at first. */
async function openSection(user: UserEvent, title: string): Promise<HTMLElement> {
  const toggle = await sectionToggle(title);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  await user.click(toggle);
  return screen.getByRole("region", { name: title });
}

/** Opens the fake socket and answers the `campaigns` subscription with its empty snapshot. */
async function goLive(): Promise<MockWebSocket> {
  await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0));
  const socket = MockWebSocket.latest();
  act(() => socket.open());
  await waitFor(() => expect(socket.sentOfType("subscribe").some((message) => message.topic === "campaigns")).toBe(true));
  act(() => socket.receive({ type: "subscribed", topic: "campaigns", snapshot: {} }));
  return socket;
}

beforeEach(() => {
  calls = [];
  deleteStatus = 204;
  outputs = [sampleTrajectoryTask()];
  failedTasks = [];
  droppedTasks = [];
  findings = null;
  detailOverride = {};
  entryConfig = null;
  stacksServed = true;
  useWizardStore.getState().reset();
  MockWebSocket.reset();
  resetLiveChannels({ createSocket: MockWebSocket.factory });
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  useHistoryStore.setState({ clusterId: null, entryId: null, step: null, taskId: null, listView: INITIAL_LIST_VIEW, taskPageSize: 20, taskTableViews: {}, recentRuleFilters: [], analytics: DEFAULT_ANALYTICS_CHOICE });
  useDisclosureStore.setState({ open: {} });
  useWorkbenchTargetStore.setState({ pending: {} });
  useUiStore.getState().setSection("history");
});

afterEach(() => {
  resetLiveChannels();
  vi.unstubAllGlobals();
});

describe("Campaign History in the DOM", () => {
  it("lists entries with kind, origin, steps, made-from links and totals, and follows the campaigns topic", async () => {
    renderSection();
    const campaignRow = (await screen.findByRole("button", { name: "head-on sweep" })).closest("tr") as HTMLElement;
    expect(within(campaignRow).getByText("Campaign")).toBeInTheDocument();
    expect(within(campaignRow).getByText("from the wizard")).toBeInTheDocument();
    // The steps as the stretch of the chain they cover; the full list is the cell's tooltip
    expect(within(campaignRow).getByText("Scene generation to trajectory generation")).toHaveAttribute("title", "Scene generation, trajectory generation");
    // An entry that starts from its own input does not say so
    expect(within(campaignRow).queryByText(/its own input|made from/)).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Made from" })).not.toBeInTheDocument();
    expect(within(campaignRow).getByText("5 complete, 4 active, 1 dropped")).toBeInTheDocument();
    const workbenchRow = screen.getByRole("button", { name: "Trajectory generation" }).closest("tr") as HTMLElement;
    expect(within(workbenchRow).getByText("Workbench run")).toBeInTheDocument();
    // wb1 is made from c1, whose name is on the page
    expect(within(workbenchRow).getByRole("button", { name: "Made from head-on sweep" })).toBeInTheDocument();

    const socket = await goLive();
    expect(screen.getByText("live")).toBeInTheDocument();
    const listReads = calls.filter((call) => call.path === "/cluster/campaigns").length;
    act(() =>
      socket.receive({ type: "update", topic: "campaigns", seq: 1, data: { campaign: sampleRunningWorkbenchRow({ actual_state: "stalled", updated_at: "2030-01-01T00:00:00+00:00" }) } })
    );
    const simulationRow = screen.getByRole("button", { name: "Simulation" }).closest("tr") as HTMLElement;
    expect(within(simulationRow).getByText("Stalled")).toBeInTheDocument();
    // A row on the page changes in place; a new entry has the page read again
    expect(calls.filter((call) => call.path === "/cluster/campaigns")).toHaveLength(listReads);
    act(() => socket.receive({ type: "update", topic: "campaigns", seq: 2, data: { campaign: sampleWorkbenchRow({ campaign_id: "wb9", name: "Scene generation" }) } }));
    await waitFor(() => expect(calls.filter((call) => call.path === "/cluster/campaigns").length).toBeGreaterThan(listReads));
  });

  it("reads the page again when the campaigns topic starts over from a new snapshot", async () => {
    renderSection();
    await screen.findByRole("button", { name: "head-on sweep" });
    const socket = await goLive();
    const listReads = () => calls.filter((call) => call.path === "/cluster/campaigns").length;
    act(() => socket.receive({ type: "update", topic: "campaigns", seq: 1, data: { campaign: sampleRunningWorkbenchRow({ actual_state: "stalled" }) } }));
    await waitFor(() => expect(screen.getAllByText("Stalled").length).toBeGreaterThan(0));
    const before = listReads();
    // A gap in seq: the channel subscribes again and the snapshot drops the pushed rows
    act(() => socket.receive({ type: "update", topic: "campaigns", seq: 5, data: { campaign: sampleRunningWorkbenchRow({ actual_state: "paused" }) } }));
    act(() => socket.receive({ type: "subscribed", topic: "campaigns", snapshot: {} }));
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
  });

  it("filters by kind through the route and by step on the page", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole("button", { name: "head-on sweep" });
    await user.click(screen.getByRole("button", { name: "Workbench runs" }));
    await waitFor(() => expect(calls.some((call) => call.path === "/cluster/campaigns" && call.query.get("kind") === "workbench")).toBe(true));
    await user.click(screen.getByRole("group", { name: "Filter by kind" }).querySelector("button") as HTMLElement);
    await user.selectOptions(screen.getByLabelText("Step"), "scene_generation");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Simulation" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "head-on sweep" })).toBeInTheDocument();
  });

  it("comes back from an entry to the list with its filters", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole("button", { name: "head-on sweep" });
    await user.click(screen.getByRole("button", { name: "Workbench runs" }));
    await user.type(screen.getByRole("searchbox", { name: /name/i }), "traj");
    await waitFor(() => expect(useHistoryStore.getState().listView).toMatchObject({ kind: "workbench", q: "traj" }));
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await user.click(await screen.findByRole("button", { name: "Back to the history" }));
    expect(await screen.findByRole("searchbox", { name: /name/i })).toHaveValue("traj");
    expect(screen.getByRole("button", { name: "Workbench runs" })).toHaveAttribute("aria-pressed", "true");
  });

  it("opens an entry with a tab per executed step and opens an output on its workbench page", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    expect(await screen.findByRole("heading", { name: "Trajectory generation", level: 3 })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Trajectory generation" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    // The name of the entry it was made from is known from the list
    expect(screen.getByRole("button", { name: "Made from head-on sweep" })).toBeInTheDocument();
    // Who made the entry is a detail: it is there on request
    expect(screen.queryByText("the trajectory generation page")).not.toBeInTheDocument();
    const details = await openSection(user, "Config and entry details");
    expect(within(details).getByText("the trajectory generation page")).toBeInTheDocument();
    await user.click(await sectionToggle("Config and entry details"));
    expect(screen.queryByText("the trajectory generation page")).not.toBeInTheDocument();
    // A workbench entry has no campaign controls
    expect(screen.queryByRole("region", { name: "Campaign controls" })).not.toBeInTheDocument();

    const output = (await screen.findByText("incomplete")).closest("tr") as HTMLElement;
    expect(within(output).getByText("failed")).toBeInTheDocument();
    expect(within(output).getByText("rule_15")).toBeInTheDocument();
    await user.click(within(output).getByRole("button", { name: "Open in workbench" }));
    expect(useWorkbenchTargetStore.getState().pending.trajectoryGeneration).toEqual({ page: "trajectoryGeneration", campaignId: "wb1", taskId: 6, taskPath: "0", step: "trajectory_generation" });
    expect(useUiStore.getState().section).toBe("workbench");
  });

  it("shows the monitor result summary: passed or failed, scenario types, roles of the vessels and failed rules", async () => {
    const user = userEvent.setup();
    outputs = [sampleTrajectoryTask({ verdict: sampleMonitorVerdict() })];
    entryConfig = { trajectories: { monitor: "post_hoc" } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    expect(await screen.findByRole("columnheader", { name: "Monitor result summary" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /verdict/i })).not.toBeInTheDocument();
    const output = (await screen.findByText("incomplete")).closest("tr") as HTMLElement;
    expect(within(output).getByText("failed")).toBeInTheDocument();
    expect(within(output).getByText("2 rules failed, first at 1 min 1 s")).toBeInTheDocument();

    const crossing = within(output).getByText("os - ts1").parentElement as HTMLElement;
    expect(within(crossing).getByText("Crossing from Port")).toBeInTheDocument();
    expect(within(crossing).getByText("ts1 give-way")).toHaveAttribute("title", "ts1 is the give-way vessel");
    expect(within(crossing).getByText("os stand-on")).toBeInTheDocument();
    expect(within(crossing).getByText("Rule 16: Give-Way Vessel Takes Early and Substantial Action (ts1)")).toBeInTheDocument();

    const headOn = within(output).getByText("os - ts2").parentElement as HTMLElement;
    expect(within(headOn).getByText("Head-On")).toBeInTheDocument();
    expect(within(headOn).getByText("os give-way")).toBeInTheDocument();
    expect(within(headOn).getByText("ts2 give-way")).toBeInTheDocument();

    expect(within(output).getByText("Rule 8: Readily Apparent Course Change (os)")).toBeInTheDocument();
    expect(within(output).getByText("1 pair without an encounter")).toBeInTheDocument();
    expect(within(output).queryByText("os - ts10")).not.toBeInTheDocument();
  });

  it("cuts a long list of failed rules short, and says when the roles were not recorded", async () => {
    const user = userEvent.setup();
    const rules = ["a", "b", "c", "d", "e"].map((name) => `os - ts1: Rule ${name}`);
    outputs = [sampleTrajectoryTask({ verdict: sampleMonitorVerdict({ failed_rules: rules, encounter_roles: null }) })];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    const output = (await screen.findByText("incomplete")).closest("tr") as HTMLElement;
    expect(within(output).getByText("Rule c")).toBeInTheDocument();
    expect(within(output).queryByText("Rule d")).not.toBeInTheDocument();
    expect(within(output).getByText("and 2 more")).toHaveAttribute("title", "Rule d\nRule e");
    expect(within(output).getAllByText("roles not recorded")).toHaveLength(2);
  });

  it("leaves the monitor result summary out of a step without a monitor", async () => {
    const user = userEvent.setup();
    outputs = [sampleTrajectoryTask({ verdict: null })];
    entryConfig = { trajectories: { monitor: "empty" } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await waitFor(() => expect(calls.some((call) => call.path === "/cluster/campaigns/wb1/config")).toBe(true));
    expect(await screen.findByText("incomplete")).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Monitor result summary" })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Input from" })).toBeInTheDocument();
  });

  it("says a task of a monitored step has no monitor result summary yet", async () => {
    const user = userEvent.setup();
    outputs = [sampleTrajectoryTask({ state: "active", verdict: null })];
    entryConfig = { trajectories: { monitor: "post_hoc" } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    expect(await screen.findByText("no monitor result summary yet")).toBeInTheDocument();
  });

  it("deletes a final entry after a confirmation, and says to stop one the control node refuses", async () => {
    const user = userEvent.setup();
    renderSection();
    const running = (await screen.findByRole("button", { name: "Simulation" })).closest("tr") as HTMLElement;
    expect(within(running).getByRole("button", { name: "Delete" })).toBeDisabled();

    const finished = screen.getByRole("button", { name: "Trajectory generation" }).closest("tr") as HTMLElement;
    deleteStatus = 409;
    await user.click(within(finished).getByRole("button", { name: "Delete" }));
    expect(within(finished).getByRole("alertdialog", { name: "Delete Trajectory generation" })).toBeInTheDocument();
    await user.click(within(finished).getByRole("button", { name: "Delete the entry" }));
    expect(await within(finished).findByRole("alert")).toHaveTextContent("Stop it first");

    deleteStatus = 204;
    await user.click(within(finished).getByRole("button", { name: "Delete" }));
    await user.click(within(finished).getByRole("button", { name: "Delete the entry" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "DELETE" && call.path === "/cluster/campaigns/wb1")).toHaveLength(2));
  });

  it("leaves out the column of the input's source when no output names one", async () => {
    const user = userEvent.setup();
    outputs = [sampleTrajectoryTask({ input_source: null })];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    expect(await screen.findByText("incomplete")).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Input from" })).not.toBeInTheDocument();
    // What every output has says nothing: only the flag of what is off is shown
    expect(screen.queryByText("valid")).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Output" })).not.toBeInTheDocument();
  });

  it("lists a step's tasks with their path, seed, tries and runtime, and flags a retried one", async () => {
    const user = userEvent.setup();
    outputs = [sampleSimulationTask({ repeats: 3, tries: 2, retried: true, runtime_s: 91.5, total_runtime_s: 70, verdict: sampleMonitorVerdict() })];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Simulation" }));
    const line = (await screen.findByRole("button", { name: "Open task run 1 of input item 0" })).closest("tr") as HTMLElement;
    expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual(["FEC", "Task", "Run", "Seed", "State", "Tries", "Runtime", "Monitor result summary", "Input from", "Actions"]);
    // Without the entry's config the run is named by its number
    expect(within(line).getByText("Run 1")).toHaveAttribute("title", "Run 1 of the entry's config");
    expect(within(line).getByText("3 repeats")).toBeInTheDocument();
    expect(within(line).getByText("2 tries")).toBeInTheDocument();
    expect(within(line).getByText("1 min 32 s")).toBeInTheDocument();
    expect(within(line).getByText("2 rules failed, first at 1 min 1 s")).toBeInTheDocument();
    expect(screen.getByText(/1 to 1 of 1 task/)).toBeInTheDocument();
    await user.click(within(line).getByRole("button", { name: "Open in workbench" }));
    expect(useWorkbenchTargetStore.getState().pending.simulation).toMatchObject({ campaignId: "wb2", taskId: 7, runRecordId: 11 });
  });

  it("names the run of the entry's config a simulation task runs, and its stack", async () => {
    const user = userEvent.setup();
    entryConfig = {
      execution: {
        runs: [
          { stack: { simulation_layer: "kinematic", mode: "replay" } },
          { name: "MOOS-IvP V22", stack: { simulation_layer: "kinematic", mode: "moos_ivp" } },
        ],
      },
    };
    outputs = [sampleSimulationTask({ task_id: 7, path: "0.0", run_index: 0 }), sampleSimulationTask({ task_id: 8, path: "1.0", run_index: 1 })];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Simulation" }));
    const named = (await screen.findByRole("button", { name: "Open task run 2 of input item 0" })).closest("tr") as HTMLElement;
    expect(within(named).getByText("MOOS-IvP V22")).toHaveAttribute("title", "Run 2 of the entry's config");
    expect(within(named).getByText("kinematic, moos_ivp")).toBeInTheDocument();
    const unnamed = screen.getByRole("button", { name: "Open task run 1 of input item 0" }).closest("tr") as HTMLElement;
    expect(within(unnamed).getByText("Run 1")).toHaveAttribute("title", "Run 1 of the entry's config");
    expect(within(unnamed).getByText("kinematic, replay")).toBeInTheDocument();
  });

  it("leaves the run out of the tables of other steps", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await screen.findByText("incomplete");
    expect(screen.queryByRole("columnheader", { name: "Run" })).not.toBeInTheDocument();
  });

  it("pages through the tasks by number, rows per page and a typed page, and keeps the view when a task is opened and closed", async () => {
    const user = userEvent.setup();
    outputs = Array.from({ length: 45 }, (_, index) => sampleTrajectoryTask({ task_id: 100 + index, path: String(index) }));
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    const taskReads = () => calls.filter((call) => call.path === "/cluster/campaigns/wb1/tasks" && call.query.has("step"));
    const lastRead = () => {
      const read = taskReads().at(-1) as Call;
      return [read.query.get("limit"), read.query.get("offset")];
    };
    let pager = await screen.findByRole("navigation", { name: "Pages of the tasks" });
    expect(within(pager).getByText("1 to 20 of 45 tasks")).toBeInTheDocument();

    await user.click(within(pager).getByRole("button", { name: "Page 3" }));
    expect(await within(pager).findByText("41 to 45 of 45 tasks")).toBeInTheDocument();
    expect(lastRead()).toEqual(["20", "40"]);
    // Fewer rows per page keep the first row of the page in view
    await user.selectOptions(within(pager).getByRole("combobox", { name: "Rows per page" }), "10");
    expect(await within(pager).findByText("41 to 45 of 45 tasks")).toBeInTheDocument();
    expect(lastRead()).toEqual(["10", "40"]);
    expect(useHistoryStore.getState().taskPageSize).toBe(10);

    // A filter goes back to the first page; a typed page number goes to that page
    await user.click(screen.getByRole("checkbox", { name: /Retried/ }));
    expect(await within(pager).findByText("1 to 10 of 45 tasks")).toBeInTheDocument();
    const field = within(pager).getByRole("spinbutton", { name: "Go to page" });
    await user.clear(field);
    await user.type(field, "2{Enter}");
    expect(await within(pager).findByText("11 to 20 of 45 tasks")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Open task 12 of input item 0" }));
    await user.click(await screen.findByRole("button", { name: "Back to the entry" }));
    pager = await screen.findByRole("navigation", { name: "Pages of the tasks" });
    expect(await within(pager).findByText("11 to 20 of 45 tasks")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Retried/ })).toBeChecked();
    expect(taskReads().at(-1)?.query.get("retried")).toBe("true");
    expect(lastRead()).toEqual(["10", "10"]);
  });

  it("goes to the last page when a remembered page is past the end", async () => {
    const user = userEvent.setup();
    outputs = Array.from({ length: 25 }, (_, index) => sampleTrajectoryTask({ task_id: 100 + index, path: String(index) }));
    useHistoryStore.setState({ taskTableViews: { "wb1:trajectory_generation": { query: DEFAULT_STEP_TASK_QUERY, page: 4 } } });
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    const pager = await screen.findByRole("navigation", { name: "Pages of the tasks" });
    expect(await within(pager).findByText("21 to 25 of 25 tasks")).toBeInTheDocument();
    expect(useHistoryStore.getState().taskTableViews["wb1:trajectory_generation"].page).toBe(1);
  });

  it("leaves the tries and the runtime out for a control node that sends neither", async () => {
    const user = userEvent.setup();
    const { tries: _tries, retried: _retried, runtime_s: _runtime, total_runtime_s: _total, ...older } = sampleTrajectoryTask();
    void [_tries, _retried, _runtime, _total];
    outputs = [older];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    expect(await screen.findByText("incomplete")).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Tries" })).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Runtime" })).not.toBeInTheDocument();
  });

  it("narrows and sorts the tasks through the route, and says when no task fits", async () => {
    const user = userEvent.setup();
    entryConfig = { trajectories: { monitor: "post_hoc" } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await screen.findByText("incomplete");
    const taskReads = () => calls.filter((call) => call.path === "/cluster/campaigns/wb1/tasks" && call.query.has("step"));
    expect(taskReads()[0].query.get("sort")).toBeNull();
    await user.selectOptions(screen.getByRole("combobox", { name: "Monitor result" }), "failed");
    await user.click(screen.getByRole("checkbox", { name: /Retried/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Sort by" }), "runtime");
    outputs = [];
    await user.click(screen.getByRole("button", { name: "Ascending" }));
    await waitFor(() => {
      const last = taskReads().at(-1) as Call;
      expect([last.query.get("monitor_result"), last.query.get("retried"), last.query.get("sort"), last.query.get("order")]).toEqual(["failed", "true", "runtime", "desc"]);
    });
    expect(await screen.findByText("No task of this step fits the filters.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show all" }));
    await waitFor(() => expect(taskReads().at(-1)?.query.get("monitor_result")).toBeNull());
  });

  it("sums a step up in a line of findings, and a failed rule's chip narrows the tasks to those that failed it until it is pressed again", async () => {
    const user = userEvent.setup();
    findings = sampleFindings({ tasks: { complete: 5, dropped: 1 }, tries: { count: 8, tasks_retried: 2 }, durations_s: { median: 12, p90: 90 } });
    entryConfig = { trajectories: { monitor: "post_hoc" } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    const line = await screen.findByLabelText("Findings of the step");
    // The task counts are in the tile of the step
    expect(line).toHaveTextContent("2 tasks retried, 8 tries in all; a try runs 12 s (9 of 10 within 1 min 30 s); monitor: 3 passed, 2 failed");
    expect(line).not.toHaveTextContent("6 tasks");
    const chip = within(line).getByRole("button", { name: "rule_15 (2)" });
    expect(chip).toHaveAttribute("aria-pressed", "false");
    const taskReads = () => calls.filter((call) => call.path === "/cluster/campaigns/wb1/tasks" && call.query.has("step"));
    await user.click(chip);
    await waitFor(() => expect(JSON.parse(taskReads().at(-1)?.query.get("rule_filter") ?? "null")).toEqual({ match: "all", conditions: [{ vessel: "any", outcome: "failed", scope: "any", rules: ["rule_15"] }] }));
    expect(chip).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Rule filter (1)" })).toBeInTheDocument();
    expect(screen.getByLabelText("Rule filter")).toHaveTextContent("Rule filter: the tasks where a vessel failed rule_15.");
    expect(screen.getByRole("combobox", { name: "Monitor result" })).toHaveValue("any");
    await user.click(chip);
    await waitFor(() => expect(taskReads().at(-1)?.query.has("rule_filter")).toBe(false));
    expect(chip).toHaveAttribute("aria-pressed", "false");
  });

  it("builds the rule filter in a dialog from quick picks and conditions, and puts the rules it looks for first", async () => {
    const user = userEvent.setup();
    const giveWay = "Rule 16: Give-Way Vessel Takes Early and Substantial Action";
    findings = sampleFindings({
      failed_rules: [
        { rule: "rule_15", count: 2, first_failure_time_s: { min: 12.5, median: 20.1 } },
        { rule: `${giveWay} (ts1)`, count: 1, first_failure_time_s: { min: 61, median: 61 }, scope: "pair" },
        { rule: `${giveWay} (os)`, count: 3, first_failure_time_s: { min: 40, median: 50 }, scope: "pair" },
      ],
    });
    entryConfig = { trajectories: { monitor: "post_hoc" } };
    // The pair failed four rules: the summary shows three, and the give-way rule of ts1 is the fourth
    const failedRules = ["os - ts1: rule_15", "os - ts1: rule_3", "os - ts1: rule_4", `os - ts1: ${giveWay} (ts1)`];
    outputs = [sampleTrajectoryTask({ verdict: sampleMonitorVerdict({ failed_rules: failedRules }) })];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    const ruleItems = () => [...document.querySelectorAll(".history-monitor-pair--failed .history-monitor-rules li")].map((item) => [item.textContent, item.className]);
    expect(await screen.findByText("and 1 more")).toBeInTheDocument();
    const lastFilter = () => {
      const read = calls.filter((call) => call.path === "/cluster/campaigns/wb1/tasks" && call.query.has("step")).at(-1);
      return JSON.parse(read?.query.get("rule_filter") ?? "null");
    };

    // A quick pick fills the conditions; nothing is asked for before Apply
    await user.click(screen.getByRole("button", { name: "Rule filter" }));
    let dialog = screen.getByRole("dialog", { name: "Filter the tasks by rule outcome" });
    await user.click(within(dialog).getByRole("button", { name: "Only target ships failed" }));
    expect(within(dialog).getByRole("button", { name: "Only target ships failed" })).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByText("Shows the tasks where a target ship failed a rule and the own ship did not fail any rule.")).toBeInTheDocument();
    expect(lastFilter()).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(lastFilter()).toEqual({
        match: "all",
        conditions: [
          { vessel: "target_ship", outcome: "failed", scope: "any", rules: [] },
          { vessel: "own_ship", outcome: "not_failed", scope: "any", rules: [] },
        ],
      })
    );
    expect(screen.getByRole("button", { name: "Rule filter (2)" })).toBeInTheDocument();

    // Change it: one condition, target ships failing the give-way rule, picked once over every vessel
    await user.click(within(screen.getByLabelText("Rule filter")).getByRole("button", { name: "Change" }));
    dialog = screen.getByRole("dialog", { name: "Filter the tasks by rule outcome" });
    expect(within(dialog).getByRole("radio", { name: "every condition" })).toBeChecked();
    await user.click(within(dialog).getByRole("button", { name: "Remove condition 2" }));
    expect(within(dialog).queryByRole("radio", { name: "every condition" })).not.toBeInTheDocument();
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Rules of condition 1" }), "pick");
    expect(within(dialog).getByRole("button", { name: "Apply" })).toBeDisabled();
    const picker = within(dialog).getByRole("group", { name: "Rules of condition 1" });
    expect(within(picker).getByRole("group", { name: /Pairwise rules/ })).toHaveTextContent(`${giveWay}failed: os 3, ts1 1`);
    expect(within(picker).getByRole("group", { name: /Other rules/ })).toHaveTextContent("rule_15failed: 2");
    await user.click(within(picker).getAllByRole("checkbox")[0]);
    expect(within(dialog).getByText(`Shows the tasks where a target ship failed ${giveWay}.`)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastFilter()).toEqual({ match: "all", conditions: [{ vessel: "target_ship", outcome: "failed", scope: "any", rules: [giveWay] }] }));
    expect(ruleItems()[0]).toEqual([`${giveWay} (ts1)`, "history-monitor-rule--chosen"]);
    expect(ruleItems()[1]).toEqual(["rule_15", ""]);

    // Several conditions, one of them enough; Escape leaves the filter as it was
    await user.click(screen.getByRole("button", { name: "Rule filter (1)" }));
    dialog = screen.getByRole("dialog", { name: "Filter the tasks by rule outcome" });
    await user.click(within(dialog).getByRole("button", { name: "Add a condition" }));
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Vessel of condition 2" }), "ts1");
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Outcome of condition 2" }), "passed");
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Rules of condition 2" }), "maneuver");
    await user.click(within(dialog).getByRole("radio", { name: "one of the conditions" }));
    expect(within(dialog).getByText(`Shows the tasks where a target ship failed ${giveWay} or ts1 passed its maneuvering rules.`)).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(lastFilter().conditions).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Rule filter (1)" }));
    dialog = screen.getByRole("dialog", { name: "Filter the tasks by rule outcome" });
    await user.click(within(dialog).getByRole("button", { name: "Add a condition" }));
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Rules of condition 2" }), "pair");
    await user.click(within(dialog).getByRole("radio", { name: "one of the conditions" }));
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastFilter()).toMatchObject({ match: "any", conditions: [{ rules: [giveWay] }, { vessel: "own_ship", outcome: "failed", scope: "pair", rules: [] }] }));
    expect(screen.queryByText(/The control node did not narrow/)).not.toBeInTheDocument();

    // Removing every condition clears the filter
    await user.click(screen.getByRole("button", { name: "Rule filter (2)" }));
    dialog = screen.getByRole("dialog", { name: "Filter the tasks by rule outcome" });
    await user.click(within(dialog).getByRole("button", { name: "Remove every condition" }));
    expect(within(dialog).getByText("Shows every task.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastFilter()).toBeNull());
    expect(screen.getByRole("button", { name: "Rule filter" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Rule filter")).not.toBeInTheDocument();
  });

  it("keeps an entry's rule filter, and offers a filter used before again in the dialog", async () => {
    const user = userEvent.setup();
    findings = sampleFindings();
    entryConfig = { trajectories: { monitor: "post_hoc" } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await screen.findByText("incomplete");
    const lastFilter = () => JSON.parse(calls.filter((call) => call.path === "/cluster/campaigns/wb1/tasks" && call.query.has("step")).at(-1)?.query.get("rule_filter") ?? "null");

    await user.click(screen.getByRole("button", { name: "Rule filter" }));
    let dialog = screen.getByRole("dialog", { name: "Filter the tasks by rule outcome" });
    // Nothing applied yet: nothing to offer again
    expect(within(dialog).queryByRole("region", { name: "Used before" })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Add a condition" }));
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Outcome of condition 1" }), "passed");
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    const ownShipPassed = { match: "all", conditions: [{ vessel: "own_ship", outcome: "passed", scope: "any", rules: [] }] };
    await waitFor(() => expect(lastFilter()).toEqual(ownShipPassed));

    // Back to the list and into the entry again: the filter is still on
    await user.click(screen.getByRole("button", { name: "Back to the history" }));
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    expect(await screen.findByRole("button", { name: "Rule filter (1)" })).toBeInTheDocument();
    expect(screen.getByLabelText("Rule filter")).toHaveTextContent("the tasks where the own ship passed its rules.");

    await user.click(within(screen.getByLabelText("Rule filter")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(lastFilter()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Rule filter" }));
    dialog = screen.getByRole("dialog", { name: "Filter the tasks by rule outcome" });
    const used = within(dialog).getByRole("region", { name: "Used before" });
    await user.click(within(used).getByRole("button", { name: "the own ship passed its rules" }));
    expect(within(used).getByRole("button", { name: "the own ship passed its rules" })).toHaveAttribute("aria-pressed", "true");
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastFilter()).toEqual(ownShipPassed));
    expect(useHistoryStore.getState().recentRuleFilters).toHaveLength(1);
  });

  it("clears the rule filter with Show all, and says when the control node did not narrow by it", async () => {
    const user = userEvent.setup();
    findings = sampleFindings();
    entryConfig = { trajectories: { monitor: "post_hoc" } };
    // A control node from before the rule filter ignores it: the passed task comes back with it
    outputs = [sampleTrajectoryTask({ verdict: { state: "passed", failed_rules: [] } })];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await screen.findByText("incomplete");
    await user.click(within(screen.getByLabelText("Findings of the step")).getByRole("button", { name: "rule_15 (2)" }));
    expect(await screen.findByText(/The control node did not narrow the tasks by the rule filter/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show all" }));
    await waitFor(() => expect(screen.queryByText(/The control node did not narrow the tasks by the rule filter/)).not.toBeInTheDocument());
    expect(calls.filter((call) => call.path === "/cluster/campaigns/wb1/tasks" && call.query.has("step")).at(-1)?.query.has("rule_filter")).toBe(false);
  });

  it("offers the rule filter on a step without failed rules, with nothing to pick one by one", async () => {
    const user = userEvent.setup();
    findings = sampleFindings({ verdicts: { passed: 5, failed: 0, unmonitored: 0 }, failed_rules: [] });
    entryConfig = { trajectories: { monitor: "post_hoc" } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await screen.findByLabelText("Findings of the step");
    await user.click(screen.getByRole("button", { name: "Rule filter" }));
    const dialog = screen.getByRole("dialog", { name: "Filter the tasks by rule outcome" });
    expect(within(dialog).getByText(/No condition: every task shows/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Add a condition" }));
    expect(within(dialog).getByRole("combobox", { name: "Vessel of condition 1" })).toHaveValue("own_ship");
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Rules of condition 1" }), "pick");
    expect(within(dialog).getByText(/No rule failed in the tasks of this step/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("leaves the rule filter out of a step without a monitor", async () => {
    findings = sampleFindings({ monitored: false, verdicts: { passed: 0, failed: 0, unmonitored: 0 }, failed_rules: [] });
    entryConfig = { trajectories: { monitor: "empty" } };
    renderSection();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await screen.findByLabelText("Findings of the step");
    expect(screen.queryByRole("combobox", { name: "Monitor result" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Rule filter/ })).not.toBeInTheDocument();
  });

  it("opens a task from its step's table and comes back to the entry", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await user.click(await screen.findByRole("button", { name: "Open task 1 of input item 0" }));
    expect(useHistoryStore.getState().taskId).toBe(6);
    expect(await screen.findByRole("table", { name: "Tries of the task" })).toBeInTheDocument();
    expect(calls.some((call) => call.path === "/cluster/campaigns/wb1/tasks/6")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Back to the entry" }));
    expect(await screen.findByRole("tab", { name: "Trajectory generation" })).toBeInTheDocument();
    expect(useHistoryStore.getState().taskId).toBeNull();
  });

  it("says why tasks did not complete, the most frequent reason first, and opens a task of a reason", async () => {
    const user = userEvent.setup();
    const JOB = "69c13761-fcca-4d38-b1ff-9696bbc441f4";
    failedTasks = [
      sampleTask({ task_id: 21, state: "failed", stage: "simulate", reason: `on try 2 of 2: simulate:0:0 job ${JOB} failed: pHelmIvP did not acknowledge the tick` }),
      sampleTask({ task_id: 22, state: "failed", stage: "simulate", reason: "on try 2 of 2: simulate:0:1 job e67af559-5178-4024-ad10-eb559e9f57d5 failed: pHelmIvP did not acknowledge the tick" }),
    ];
    droppedTasks = [sampleTask({ task_id: 23, state: "dropped", stage: "generate_scene", reason: "the scene generation found no valid scene" })];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    // Read only once the section is opened
    expect(await sectionToggle("Why tasks did not complete")).toHaveTextContent("1 task dropped or failed, by reason");
    expect(calls.some((call) => call.path === "/cluster/campaigns/c1/tasks" && !call.query.has("step"))).toBe(false);
    const panel = await openSection(user, "Why tasks did not complete");
    const reasons = await within(panel).findAllByRole("listitem");
    expect(reasons).toHaveLength(2);
    expect(reasons[0]).toHaveTextContent("2 failed");
    expect(reasons[0]).toHaveTextContent("in simulation");
    expect(reasons[0]).toHaveTextContent("pHelmIvP did not acknowledge the tick");
    expect(reasons[0]).not.toHaveTextContent(JOB);
    expect(reasons[0]).not.toHaveTextContent("on try");
    expect(reasons[1]).toHaveTextContent("1 dropped");
    expect(reasons[1]).toHaveTextContent("in scene generation");
    expect(calls.filter((call) => call.path === "/cluster/campaigns/c1/tasks" && !call.query.has("step")).map((call) => call.query.get("state")).sort()).toEqual(["dropped", "failed"]);
    // A task of the reason opens with its tries and their logs
    await user.click(within(reasons[0]).getByRole("button", { name: "Open a task" }));
    expect(useHistoryStore.getState().taskId).toBe(21);
    expect(await screen.findByRole("status")).toHaveTextContent("on try 2 of 2: pHelmIvP did not acknowledge the tick");
  });

  it("counts the tasks of each step against the plan, and the FECs by how they ended", async () => {
    const user = userEvent.setup();
    const coverage = (planned: number, complete: number, lost: number, in_flight: number) => ({ planned, complete, lost, in_flight, cancelled: 0, not_reached: planned - complete - lost - in_flight });
    detailOverride = {
      totals: { fecs: 3, fecs_open: 2, fecs_complete: 0, fecs_abandoned: 0, fecs_partial: 1, replicas: 6, complete: 5, dropped: 1, in_flight: 1, verdicts: { passed: 3, failed: 1 } },
      fecs: [
        sampleClass({ fec_id: "folder/a", quota: undefined, replicas: 2, steps: { scene_generation: coverage(2, 2, 0, 0), trajectory_generation: coverage(4, 2, 1, 1) } }),
        sampleClass({ fec_id: "folder/b", quota: undefined, replicas: 2, state: "partial", steps: { scene_generation: coverage(2, 1, 0, 0), trajectory_generation: coverage(4, 0, 0, 0) } }),
        sampleClass({ fec_id: "folder/c", quota: undefined, replicas: 2, steps: { scene_generation: coverage(2, 0, 0, 0), trajectory_generation: coverage(4, 0, 0, 0) } }),
      ],
    };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    const scenes = await screen.findByLabelText("Scene generation tasks");
    expect(scenes).toHaveTextContent("3 of 6");
    expect(scenes).toHaveTextContent("2 waiting, 1 not reached");
    const trajectories = screen.getByLabelText("Trajectory generation tasks");
    expect(trajectories).toHaveTextContent("2 of 12");
    expect(trajectories).toHaveTextContent("1 queued or running, 4 waiting, 1 dropped or failed, 4 not reached");
    expect(screen.getByText("0 complete, 1 partial, 0 abandoned, 2 open")).toBeInTheDocument();
    expect(screen.getByText("3 passed, 1 failed")).toBeInTheDocument();
    // The coverage has a column per step
    const coverageTable = await openSection(user, "Coverage per FEC");
    const row = within(coverageTable).getByText("a").closest("tr") as HTMLElement;
    expect(within(row).getByText("1 lost")).toBeInTheDocument();
    expect(within(coverageTable).getByRole("columnheader", { name: "Trajectory generation" })).toBeInTheDocument();
  });

  it("shows a campaign in sections of one kind, open and closed by their rows, and keeps what was opened", async () => {
    const user = userEvent.setup();
    const { unmount } = renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    await sectionToggle("Tasks per step");
    const toggles = () => [...document.querySelectorAll(".history-section > .disclosure-heading > .disclosure-toggle")].map((toggle) => [toggle.querySelector(".disclosure-title")?.textContent, toggle.getAttribute("aria-expanded")]);
    const sections = ["Tasks per step", "Why tasks did not complete", "Analytics", "Coverage per FEC", "Machine use", "Activity log", "Config and entry details"];
    expect(toggles()).toEqual(sections.map((title, index) => [title, index === 0 ? "true" : "false"]));
    await user.click(await sectionToggle("Tasks per step"));
    await openSection(user, "Activity log");
    unmount();
    renderSection();
    await sectionToggle("Tasks per step");
    expect(toggles().filter(([, open]) => open === "true")).toEqual([["Activity log", "true"]]);
  });

  it("leaves the sections of a campaign out of a workbench run, and the reasons when every task completed", async () => {
    const user = userEvent.setup();
    detailOverride = { totals: { ...(sampleCampaignDetail().totals as Record<string, unknown>), dropped: 0 } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await sectionToggle("Tasks per step");
    for (const title of ["Analytics", "Coverage per FEC", "Why tasks did not complete"]) {
      expect(screen.queryByRole("button", { name: new RegExp(`^${title}`) })).not.toBeInTheDocument();
    }
  });

  it("leaves the edge case generation's own entry out of the coverage per FEC", async () => {
    const user = userEvent.setup();
    const coverage = { planned: 1, complete: 1, lost: 0, in_flight: 0, cancelled: 0, not_reached: 0 };
    detailOverride = {
      steps: ["edge_case_generation", "scene_generation"],
      fecs: [
        sampleClass({ fec_id: "edge_case_generation", vessel_count: 0, steps: { edge_case_generation: coverage } }),
        sampleClass({ fec_id: "generated/00000", steps: { scene_generation: coverage } }),
      ],
    };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    expect(await sectionToggle("Coverage per FEC")).toHaveTextContent("1 FEC");
    const table = await openSection(user, "Coverage per FEC");
    expect(within(table).getByText("00000")).toBeInTheDocument();
    expect(within(table).queryByText("edgeCaseGeneration")).not.toBeInTheDocument();
    expect(within(table).queryByRole("columnheader", { name: "Edge case generation" })).not.toBeInTheDocument();
  });

  it("reads the data of the analytics only once they are opened, and draws the view that is chosen", async () => {
    const user = userEvent.setup();
    outputs = [sampleTrajectoryTask({ fec_id: "class-a", verdict: null }), sampleTrajectoryTask({ task_id: 9, fec_id: "class-a", state: "dropped" })];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    await screen.findAllByText("incomplete");
    const allTasksRead = () => calls.filter((call) => call.path === "/cluster/campaigns/c1/tasks" && call.query.get("limit") === "100").map((call) => call.query.get("step"));
    expect(allTasksRead()).toEqual([]);
    const analytics = await openSection(user, "Analytics");
    expect(await within(analytics).findByRole("article", { name: "Worker node time per task" })).toBeInTheDocument();
    expect(allTasksRead().sort()).toEqual(["scene_generation", "trajectory_generation"]);
    await user.click(within(analytics).getByRole("tab", { name: "Trajectory generation" }));
    expect(within(analytics).getByRole("article", { name: "Success" })).toBeInTheDocument();
    expect(useHistoryStore.getState().analytics.view).toBe("trajectory_generation");
  });

  it("counts cases against the quota for a control node before campaign tasks", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    expect(await screen.findByText("Complete")).toBeInTheDocument();
    expect(screen.queryByLabelText("Scene generation tasks")).not.toBeInTheDocument();
  });

  it("exports an entry from its header", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await user.click(await screen.findByRole("button", { name: "Export..." }));
    const dialog = await screen.findByRole("dialog", { name: "Export Trajectory generation" });
    expect(await within(dialog).findByText("3 outputs in 3 files, 2.0 KiB as stored")).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Download" })).toHaveAttribute("href", expect.stringMatching(/\/cluster\/campaigns\/wb1\/export$/));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("offers a running campaign the controls that apply to it, and a finished one none", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    const controls = await screen.findByRole("region", { name: "Campaign controls" });
    expect(within(controls).getAllByRole("button").map((button) => button.textContent?.replace(/Holds.*|Lets.*|Ends.*/, "")).slice(0, 3)).toEqual(["Pause", "Drain", "Stop"]);
    expect(within(controls).queryByRole("button", { name: /^Start/ })).not.toBeInTheDocument();
    expect(within(controls).queryByRole("button", { name: /^Resume/ })).not.toBeInTheDocument();
  });

  it("opens the campaign controls and the coverage for a campaign", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    expect(await screen.findByRole("region", { name: "Campaign controls" })).toBeInTheDocument();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Scene generation", "Trajectory generation"]);
    await user.click(screen.getByRole("tab", { name: "Scene generation" }));
    expect(useHistoryStore.getState().step).toBe("scene_generation");
    expect(sampleCampaignRow().campaign_id).toBe("c1");
  });
});

describe("loading a campaign's config into the wizard", () => {
  const loadButton = () => screen.findByRole("button", { name: "Load the config" });

  it("puts the config into the wizard as a draft and opens the Campaigns section", async () => {
    const user = userEvent.setup();
    entryConfig = STORED_CAMPAIGN_CONFIG;
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    await waitFor(async () => expect(await loadButton()).toBeEnabled());
    await user.click(await loadButton());

    expect(useUiStore.getState().section).toBe("campaigns");
    const { draft, step, notice } = useWizardStore.getState();
    expect(step).toBe("steps");
    expect(notice).toBe('Started from the config of "head-on sweep" (version 1). Adjust it, then create the campaign.');
    expect(draft).toMatchObject({
      name: "head-on sweep",
      steps: ["scene_generation", "trajectory_generation"],
      sceneMonitor: "post_hoc",
      trajectoryMonitor: "post_hoc",
      scope: [{ classes: ["2vessel_0obstacle_scenarios/fec1"] }],
      // The stored contents are the cluster's domain configuration: the draft uses the cluster's
      domain: { custom: false },
      // A config of format 3 keeps its timeouts and gets the default budgets; the budgets of its FECs are not taken over,
      // their quota is the replicas of the scene generation task
      scenes: { replicas: 5, timeoutS: 90, failureBudget: 2, monitorTimeoutS: 600 },
      trajectories: { generator: "straight", parameters: { timespan_s: 600 }, timeoutS: 1800, failureBudget: 2 },
      policy: { seed: 7 },
    });
    // The wizard has no allocation settings: a campaign made in it uses every machine
    expect(Object.keys(draft)).not.toContain("resources");
  });

  it("says what a loaded config named about its machines, which the wizard does not take over", async () => {
    const user = userEvent.setup();
    entryConfig = { ...STORED_CAMPAIGN_CONFIG, resources: { ...STORED_CAMPAIGN_CONFIG.resources, worker_nodes: ["worker-node-2"], priority: 5 } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    await waitFor(async () => expect(await loadButton()).toBeEnabled());
    await user.click(await loadButton());
    expect(useWizardStore.getState().notice).toBe(
      'Started from the config of "head-on sweep" (version 1). It named one chosen machine, priority 5; a campaign made here uses every machine automatically. Adjust it, then create the campaign.'
    );
  });

  it("loads the version shown in the config panel", async () => {
    const user = userEvent.setup();
    entryConfig = STORED_CAMPAIGN_CONFIG;
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    await openSection(user, "Config and entry details");
    const inPanel = await screen.findByRole("button", { name: "Load version 1 into the wizard" });
    await waitFor(() => expect(inPanel).toBeEnabled());
    await user.click(inPanel);
    expect(useWizardStore.getState().draft.name).toBe("head-on sweep");
    expect(useUiStore.getState().section).toBe("campaigns");
  });

  it("asks before it replaces a draft that holds entries, and leaves it when the operator declines", async () => {
    const user = userEvent.setup();
    entryConfig = STORED_CAMPAIGN_CONFIG;
    useWizardStore.getState().update((draft) => {
      draft.name = "half done";
    });
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    await waitFor(async () => expect(await loadButton()).toBeEnabled());
    await user.click(await loadButton());
    expect(confirm).toHaveBeenCalledWith('Replace the draft in the wizard with the config of "head-on sweep"?');
    expect(useWizardStore.getState().draft.name).toBe("half done");
    expect(useUiStore.getState().section).toBe("history");

    confirm.mockReturnValue(true);
    await user.click(await loadButton());
    expect(useWizardStore.getState().draft.name).toBe("head-on sweep");
    expect(useUiStore.getState().section).toBe("campaigns");
  });

  it("waits for the control node's stacks, and says so when they cannot be read", async () => {
    const user = userEvent.setup();
    entryConfig = STORED_CAMPAIGN_CONFIG;
    stacksServed = false;
    renderSection();
    await user.click(await screen.findByRole("button", { name: "head-on sweep" }));
    const button = await loadButton();
    await waitFor(() => expect(button).toHaveAttribute("title", "The control node's stacks could not be read, so the config's runs cannot be matched."));
    expect(button).toBeDisabled();
  });

  it("is not offered for a workbench run", async () => {
    const user = userEvent.setup();
    entryConfig = { trajectories: { monitor: "empty" } };
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Trajectory generation" }));
    await screen.findByRole("heading", { name: "Trajectory generation", level: 3 });
    await waitFor(() => expect(screen.getByText(/version 1 of 1/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /into the wizard/ })).not.toBeInTheDocument();
  });
});

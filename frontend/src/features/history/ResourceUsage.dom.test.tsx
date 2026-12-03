import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveFigure, saveFigures } from "./analytics/exportFigure";
import { layoutFigure } from "./analytics/figureLayout";
import { machineFigures } from "./analytics/machineFigures";
import { machineUseSchema } from "../../domain/cluster/historyApi";
import { useHistoryStore } from "./historyStore";
import { ResourceUsage } from "./ResourceUsage";

// The machine use panel against a fake resources route.

vi.mock("./analytics/exportFigure", async (importOriginal) => ({ ...(await importOriginal<typeof import("./analytics/exportFigure")>()), saveFigure: vi.fn(), saveFigures: vi.fn() }));

let answer: { status: number; body: unknown } = { status: 200, body: null };
let reads: URL[] = [];

function sample(t: number, cpu: number | null, inUse: number | null, entryJobs: number) {
  return {
    t,
    cpu_usage: cpu,
    load: 0.5,
    memory_used_mb: 6144,
    memory_mb: 16384,
    free_disk_mb: 40960,
    slots: { simulation: 4 },
    slots_in_use: inUse === null ? null : { simulation: inUse },
    campaign_jobs: entryJobs ? { simulation: entryJobs } : {},
  };
}

const FINISHED = {
  start: "2026-12-02T10:00:00+00:00",
  end: "2026-12-02T10:00:20+00:00",
  live: false,
  bucket_s: 5,
  worker_nodes: [
    {
      worker_node_id: "a",
      name: "worker-a",
      machine: "lab-pc-1",
      cpus: 8,
      memory_mb: 16384,
      slots: { simulation: 4 },
      campaign_executions: 2,
      samples: [sample(0, null, null, 1), sample(5, 0.25, 1, 1), sample(10, 0.75, 3, 2), sample(15, 1, 4, 2), sample(20, 0.5, 2, 0)],
    },
    { worker_node_id: "b", name: "worker-b", machine: null, cpus: 4, memory_mb: 8192, slots: { simulation: 1 }, campaign_executions: 0, samples: [sample(0, null, null, 0), sample(5, 0.1, 0, 0)] },
  ],
};

function renderPanel(running = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ResourceUsage campaignId="c1" name="head-on sweep" running={running} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  answer = { status: 200, body: FINISHED };
  reads = [];
  vi.mocked(saveFigure).mockReset();
  vi.mocked(saveFigures).mockReset();
  useHistoryStore.setState({ figureGrids: {} });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      reads.push(url);
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "Content-Type": "application/json" } });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the machine use panel", () => {
  it("opens a finished run at its end with every worker node's values and a diagram each", async () => {
    renderPanel();
    const table = await screen.findByRole("table");
    expect(reads[0]?.pathname).toBe("/cluster/campaigns/c1/resources");
    expect(reads[0]?.searchParams.get("points")).toBe("300");
    expect(within(table).getByText("At 0:20 into the run")).toBeInTheDocument();
    const [header, first, second] = within(table).getAllByRole("row");
    expect(within(header!).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Worker node", "CPU", "Load", "Memory", "Disk free", "Slots in use", "This entry's jobs"]);
    // The worker node that ran the entry's jobs comes first; the other one is dimmed and says it ran none
    expect(first).toHaveTextContent("worker-alab-pc-150%0.506.0 of 16.0 GB40.0 GBSimulation 2/4none");
    expect(second).toHaveTextContent("worker-b");
    expect(second).toHaveTextContent("ran none");
    expect(second).toHaveClass("machine-use-row--idle");
    const drawing = within(within(screen.getByRole("article", { name: "CPU in use" })).getByRole("img"));
    for (const text of ["worker-a on lab-pc-1", "worker-b", "Ran none of this entry's jobs", "Time since the start (s)"]) {
      expect(drawing.getAllByText(text).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("combobox", { name: "Speed" })).toHaveValue("1");
  });

  it("moves the play head with the scrubber and shows the values there", async () => {
    renderPanel();
    const scrubber = await screen.findByRole("slider", { name: "Play head" });
    fireEvent.change(scrubber, { target: { value: "11" } });
    const table = screen.getByRole("table");
    expect(within(table).getByText("At 0:11 into the run")).toBeInTheDocument();
    const row = within(table).getAllByRole("row")[1]!;
    expect(row).toHaveTextContent("75%");
    expect(row).toHaveTextContent("Simulation 3/4");
    expect(row).toHaveTextContent("Simulation 2.0");
  });

  it("charts the slots in use or the entry's jobs of one job type", async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByRole("table");
    expect(screen.queryByRole("combobox", { name: "Job type" })).not.toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Measure" }), "slots");
    await user.selectOptions(screen.getByRole("combobox", { name: "Job type" }), "simulation");
    expect(screen.getByRole("img", { name: /^Slots in use of Simulation\./ })).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Measure" }), "entry_jobs");
    expect(screen.getByRole("img", { name: /^This entry's jobs of Simulation\./ })).toBeInTheDocument();
  });

  it("says which worker nodes have no diagram, and why", async () => {
    answer = { status: 200, body: { ...FINISHED, worker_nodes: [FINISHED.worker_nodes[0], { ...FINISHED.worker_nodes[1], samples: [sample(0, null, null, 0)] }] } };
    renderPanel();
    expect(await screen.findByText("worker-b: no CPU in use reported, as it runs an older release.")).toBeInTheDocument();
    expect(within(screen.getByRole("img")).queryByText("worker-b")).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Measure" }), "load");
    expect(screen.queryByText(/as it runs an older release/)).not.toBeInTheDocument();
    expect(within(screen.getByRole("img")).getByText("worker-b")).toBeInTheDocument();
  });

  it("saves the figure of the measure, one of its diagrams, and those of every measure", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Save CPU in use as Paper SVG" }));
    expect(vi.mocked(saveFigure).mock.calls[0]).toEqual([expect.objectContaining({ id: "machine_use_cpu" }), "paper_svg"]);
    await user.selectOptions(screen.getByRole("combobox", { name: "Diagrams of CPU in use" }), "worker-b");
    await user.click(screen.getByRole("button", { name: "Save CPU in use, worker-b as PDF" }));
    expect(vi.mocked(saveFigure).mock.calls[1]).toEqual([expect.objectContaining({ id: "machine_use_cpu_worker_b" }), "pdf"]);
    await user.click(screen.getByRole("button", { name: "Save all 6 figures" }));
    const [figures, name] = vi.mocked(saveFigures).mock.calls[0]!;
    expect(figures.map((figure) => figure.id)).toEqual(["cpu", "load", "memory", "disk", "slots", "entry_jobs"].map((measure) => `machine_use_${measure}`));
    expect(name).toBe("head-on sweep machine use");
    vi.mocked(saveFigures).mockRejectedValueOnce(new Error("no room"));
    await user.click(screen.getByRole("button", { name: "Save all 6 figures" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The figures were not saved: no room");
  });

  it("has one grid for every measure", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.selectOptions(await screen.findByRole("combobox", { name: "Grid of CPU in use" }), "1 column, 2 rows");
    await user.selectOptions(screen.getByRole("combobox", { name: "Measure" }), "memory");
    expect(screen.getByRole("combobox", { name: "Grid of Memory in use" })).toHaveDisplayValue("1 column, 2 rows");
    await user.click(screen.getByRole("button", { name: "Save all 6 figures" }));
    expect(vi.mocked(saveFigures).mock.calls[0]![0].map((figure) => figure.grid)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("moves the play head to a click in a diagram, and zooms into the time, which the files show too", async () => {
    const user = userEvent.setup();
    renderPanel();
    const drawing = await screen.findByRole("img");
    const figure = machineFigures(machineUseSchema.parse(FINISHED), null, { start: 0, end: 20 })[0]!.figure!;
    // jsdom measures nothing: the drawing is as wide as it was laid out
    const { box } = layoutFigure(figure, 480).plots[0]!;
    const middle = { clientX: box.x + box.width * 0.55, clientY: box.y + box.height / 2 };
    fireEvent.pointerDown(drawing, { button: 0, pointerId: 1, ...middle });
    fireEvent.pointerUp(drawing, { pointerId: 1, ...middle });
    expect(screen.getByText("At 0:11 into the run")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show the whole run" })).not.toBeInTheDocument();
    fireEvent.wheel(drawing, { ctrlKey: true, deltaY: -100, ...middle });
    const saved = async () => {
      await user.click(screen.getByRole("button", { name: "Save CPU in use as SVG" }));
      const panel = vi.mocked(saveFigure).mock.lastCall![0].panels[0]!;
      return panel.kind === "line" && panel.x.kind === "value" ? panel.x.domain : null;
    };
    const [start, end] = (await saved())!;
    expect(end! - start!).toBeCloseTo(16);
    await user.click(screen.getByRole("button", { name: "Show the whole run" }));
    expect(await saved()).toEqual([0, 20]);
    expect(screen.queryByRole("button", { name: "Show the whole run" })).not.toBeInTheDocument();
  });

  it("plays and pauses, and offers to follow a running entry", async () => {
    const user = userEvent.setup();
    answer = { status: 200, body: { ...FINISHED, live: true } };
    renderPanel(true);
    expect(await screen.findByText("following the run")).toBeInTheDocument();
    // A move of the play head leaves the newest samples; play replays from there
    fireEvent.change(screen.getByRole("slider", { name: "Play head" }), { target: { value: "3" } });
    expect(screen.getByText("At 0:03 into the run")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Play" }));
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Pause" }));
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Follow the run" }));
    expect(screen.getByText("following the run")).toBeInTheDocument();
    expect(screen.getByText("At 0:20 into the run")).toBeInTheDocument();
  });

  it("says when the entry has not started, and when the control node does not record machine use", async () => {
    answer = { status: 200, body: { start: null, end: null, live: false, bucket_s: null, worker_nodes: [] } };
    const { unmount } = renderPanel();
    expect(await screen.findByText("The entry has not started: there is no machine use to show yet.")).toBeInTheDocument();
    unmount();
    answer = { status: 404, body: { detail: "Not Found" } };
    renderPanel(true);
    expect(await screen.findByText("This control node does not record machine use: it runs an older release.")).toBeInTheDocument();
  });
});

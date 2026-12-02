import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceUsage } from "./ResourceUsage";

// The machine use panel against a fake resources route.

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
      <ResourceUsage campaignId="c1" running={running} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  answer = { status: 200, body: FINISHED };
  reads = [];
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
  it("opens a finished run at its end with every worker node's values and a chart each", async () => {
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
    expect(screen.getByRole("region", { name: "worker-a on lab-pc-1" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "CPU in use over time for worker-a on lab-pc-1" })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "worker-b" })).getByText("Ran none of this entry's jobs.")).toBeInTheDocument();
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
    expect(screen.getByRole("img", { name: "Slots in use of Simulation over time for worker-a on lab-pc-1" })).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Measure" }), "entry_jobs");
    expect(screen.getByRole("img", { name: "This entry's jobs of Simulation over time for worker-a on lab-pc-1" })).toBeInTheDocument();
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

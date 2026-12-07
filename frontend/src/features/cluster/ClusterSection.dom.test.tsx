import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLiveChannels } from "../../domain/cluster/liveChannels";
import { useWorkerNodesStore } from "../../domain/cluster/workerNodesStore";
import { sampleJob, sampleControlNodeStatus, sampleWorkerNode } from "../../test/fixtures/clusterViews";
import { poolSnapshot } from "../../test/fixtures/observeViews";
import { MockWebSocket } from "../../test/mockWebSocket";
import { ClusterSection } from "./ClusterSection";

// The worker node cards open the worker node's instances (pools and leased jobs) with their viewers.

function json(body: unknown, total?: number): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (total !== undefined) {
    headers["X-Total-Count"] = String(total);
  }
  return new Response(JSON.stringify(body), { status: 200, headers });
}

async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === "/cluster/status") {
    return json(sampleControlNodeStatus);
  }
  if (url.pathname === "/cluster/worker-nodes") {
    return json([sampleWorkerNode(), sampleWorkerNode({ worker_node_id: "worker-node-b2", name: "worker-b", leases: [] })], 2);
  }
  if (url.pathname === "/cluster/jobs") {
    return json(url.searchParams.get("lease_owner") === "worker-node-a1" || !url.searchParams.has("lease_owner") ? [sampleJob()] : [], 1);
  }
  return new Response(JSON.stringify({ detail: "not found" }), { status: 404 });
}

beforeEach(() => {
  MockWebSocket.reset();
  resetLiveChannels({ createSocket: MockWebSocket.factory });
  useWorkerNodesStore.setState({ operatorUrl: null, workerNodes: [], loaded: false, source: null, error: null, unreachable: false, updatedAt: null });
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});

afterEach(() => {
  resetLiveChannels();
  vi.unstubAllGlobals();
});

describe("Cluster worker node instances in the DOM", () => {
  it("opens a worker node's pools and leased jobs, views one, and closes", async () => {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ClusterSection />
      </QueryClientProvider>
    );
    const toggle = await screen.findByRole("button", { name: "Instances (1 job)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(screen.getByRole("button", { name: "Hide the instances" })).toHaveAttribute("aria-expanded", "true");

    const panel = screen.getByRole("region", { name: "Instances of worker-a" });
    const pools = within(panel).getByRole("navigation", { name: "Instances" });
    // One pool for each subsystem the worker node runs by its components, whatever its slots
    expect(within(pools).getAllByRole("button", { name: /^(Scene generation|Simulation)/ })).toHaveLength(2);
    expect(within(pools).getByRole("button", { name: /^Scene generation/ })).toHaveTextContent("4 slots");
    expect(within(pools).getByRole("button", { name: /^Simulation/ })).toHaveTextContent("8 slots");
    expect(await within(pools).findByRole("button", { name: /scene_generation job-1, attempt 1/ })).toBeInTheDocument();

    await user.click(within(pools).getByRole("button", { name: /^Scene generation/ }));
    expect(within(panel).getByRole("button", { name: "Close the view" })).toBeInTheDocument();
    // The viewer subscribes to the instance topic while it is shown
    await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0));

    await user.click(within(panel).getByRole("button", { name: "Close the instances" }));
    expect(screen.queryByRole("region", { name: "Instances of worker-a" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Instances (1 job)" })).toHaveAttribute("aria-expanded", "false");
  });

  it("shows what a pool without previews runs and what waits in it", async () => {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ClusterSection />
      </QueryClientProvider>
    );
    await user.click(await screen.findByRole("button", { name: "Instances (1 job)" }));
    const panel = screen.getByRole("region", { name: "Instances of worker-a" });
    await user.click(within(panel).getByRole("button", { name: /^Simulation/ }));

    const topic = "instance:worker-node-a1/simulation-0";
    await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0));
    const socket = MockWebSocket.latest();
    act(() => socket.open());
    await waitFor(() => expect(socket.sentOfType("subscribe").some((message) => message.topic === topic)).toBe(true));
    act(() => socket.receive({ type: "subscribed", topic, snapshot: poolSnapshot("simulation-0") }));
    const status = await within(panel).findByRole("region", { name: "Pool status" });
    expect(within(status).getByRole("status")).toHaveTextContent("No status yet.");

    const running = [{ name: "run-simulation", task_uuid: "aaaaaaaa-0000-4000-8000-000000000001" }];
    const queued = [{ name: "compare-repeats", task_uuid: "bbbbbbbb-0000-4000-8000-000000000002" }];
    act(() => socket.receive({ type: "update", topic, seq: 1, data: { kind: "pool_status", pool_size: 8, running, queued } }));
    expect(await within(status).findByText("1 of 8")).toBeInTheDocument();
    expect(within(status).getByText("busy")).toBeInTheDocument();
    const tasks = within(within(status).getByRole("list", { name: "Tasks of the pool" })).getAllByRole("listitem");
    expect(tasks.map((task) => task.textContent)).toEqual(["runningSimulation runaaaaaaaa", "queuedRepeat comparisonbbbbbbbb"]);

    act(() => socket.receive({ type: "update", topic, seq: 2, data: { kind: "pool_status", pool_size: 8, running: [], queued: [] } }));
    expect(await within(status).findByText("0 of 8")).toBeInTheDocument();
    expect(within(status).getByText("idle")).toBeInTheDocument();
    expect(within(status).queryByRole("list", { name: "Tasks of the pool" })).not.toBeInTheDocument();
  });
});

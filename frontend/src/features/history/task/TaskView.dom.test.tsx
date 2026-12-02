import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { taskDetailSchema, taskJobSchema, taskViewSchema, type TaskDetail } from "../../../domain/cluster/schemas";
import { sampleJob, sampleLogLine, sampleTask, sampleTaskDetail, sampleTaskJob, sampleTaskRunRecord, sampleTaskVerdict } from "../../../test/fixtures/clusterViews";
import { useDisclosureStore } from "../../../components/disclosureStore";
import { useWorkbenchTargetStore } from "../../workbench/pages/workbenchTarget";
import { childrenByState, tryLines } from "./taskModel";
import { TaskView } from "./TaskView";

const mocks = vi.hoisted(() => ({
  task: { data: undefined as unknown, isLoading: false, error: null as unknown, refetch: () => Promise.resolve() },
  client: { baseUrl: "http://control-node", getJob: vi.fn(), getArtifactBlob: vi.fn() },
}));

vi.mock("../useHistoryData", () => ({ useTask: () => mocks.task }));
vi.mock("../../campaigns/useCampaignData", () => ({ useOperatorClient: () => mocks.client }));

const execution = (attempt: number, overrides: Record<string, unknown> = {}) => ({
  attempt,
  worker_node_id: "worker-node-1",
  started_at: "2026-10-26T09:12:00+00:00",
  ended_at: "2026-10-26T09:12:40+00:00",
  runtime_s: 40,
  outcome: "succeeded",
  error: null,
  ...overrides,
});

/** A simulation task that timed out on its first try and passed on its second, with its parents and one repeat. */
function simulationTask(overrides: Record<string, unknown> = {}): TaskDetail {
  return taskDetailSchema.parse(
    sampleTaskDetail({
      task_id: 30,
      fec_id: "colregs/head_on",
      step: "simulation",
      parent_id: 20,
      path: "2/0/0.1",
      replica_index: 1,
      run_index: 0,
      output_artifact: null,
      parents: [sampleTask({ task_id: 10, fec_id: "colregs/head_on" }), sampleTask({ task_id: 20, fec_id: "colregs/head_on", step: "trajectory_generation", parent_id: 10, path: "2/0" })],
      jobs: [
        sampleTaskJob({
          stage: "simulate",
          run_index: 0,
          repeat_index: 0,
          idempotency_key: "campaign:c1:task:30:simulate:0:0:try:0",
          job_id: "job-a",
          outcome: "timed_out",
          outcome_reason: "no result within 600 s",
          seed: 100,
          timeout_s: 600,
          executions: [execution(1, { outcome: "timed_out", runtime_s: 600, worker_node_id: "worker-node-2" })],
        }),
        sampleTaskJob({
          stage: "simulate",
          run_index: 0,
          repeat_index: 0,
          try_index: 1,
          idempotency_key: "campaign:c1:task:30:simulate:0:0:try:1",
          job_id: "job-b",
          created_at: "2026-10-26T09:22:00+00:00",
          seed: 101,
          timeout_s: 600,
          executions: [execution(1, { outcome: "lost", runtime_s: 5, error: "the lease expired" }), execution(2)],
        }),
      ],
      run_records: [sampleTaskRunRecord({ task_id: 30, path: "2/0/0.1", run_record_id: 77 })],
      verdict: sampleTaskVerdict({ task_id: 30, path: "2/0/0.1", rule_outcomes: { "os - ts1": { "Rule 8: Passing at a Safe Distance": { failed: 61 }, "Rule 16: Give-Way": { passed: 0 } } } }),
      ...overrides,
    })
  );
}

function renderTask(onOpenTask = vi.fn(), onBack = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TaskView campaignId="c1" taskId={30} onBack={onBack} onOpenTask={onOpenTask} onOpenEntry={() => {}} />
    </QueryClientProvider>
  );
  return { onOpenTask, onBack };
}

beforeEach(() => {
  useWorkbenchTargetStore.setState({ pending: {} });
  useDisclosureStore.setState({ open: {} });
  mocks.task = { data: simulationTask(), isLoading: false, error: null, refetch: () => Promise.resolve() };
  mocks.client.getJob.mockReset();
});

describe("the tries of a task", () => {
  it("is one line per try in the order they ran, with what the engine judged and where it ran", () => {
    const lines = tryLines(simulationTask().jobs);
    expect(lines.map((line) => [line.tryNumber, line.outcome, line.tone, line.runtimeS, line.workerNode, line.seed, line.executions])).toEqual([
      [1, "timed_out", "bad", 600, "worker-node-2", 100, 1],
      [2, "succeeded", "ok", 45, "worker-node-1", 101, 2],
    ]);
    expect(lines[0].reason).toBe("no result within 600 s");
  });

  it("reads a job of a control node without executions, and one that was never submitted", () => {
    const { executions: _executions, seed: _seed, timeout_s: _timeout, ...older } = sampleTaskJob({ outcome: null });
    void _executions;
    void _seed;
    void _timeout;
    const [line] = tryLines([taskJobSchema.parse(older)]);
    expect(line).toMatchObject({ outcome: "succeeded", startedAt: "2026-10-26T09:10:02+00:00", runtimeS: null, seed: null, timeoutS: null, executions: 0 });
    expect(tryLines([taskJobSchema.parse(sampleTaskJob({ outcome: null, job: null, job_id: null, intent: true }))])[0].outcome).toBe("intended");
  });
});

describe("the children of a task", () => {
  it("come by state, what is off first, in path order", () => {
    const child = (task_id: number, path: string, state: string) => taskViewSchema.parse(sampleTask({ task_id, path, state, step: "trajectory_generation" }));
    const groups = childrenByState([child(1, "2/10", "complete"), child(2, "2/2", "complete"), child(3, "2/0", "dropped"), child(4, "2/1", "active")]);
    expect(groups.map((group) => [group.state, group.tasks.map((task) => task.task_id)])).toEqual([
      ["dropped", [3]],
      ["active", [4]],
      ["complete", [2, 1]],
    ]);
  });
});

describe("the task view", () => {
  it("names the task, lists its parents root first and opens one", async () => {
    const user = userEvent.setup();
    const { onOpenTask, onBack } = renderTask();
    expect(screen.getByRole("heading", { name: "head_on: simulation 3 / 1 / run 1, replica 2" })).toBeInTheDocument();
    const chain = screen.getByLabelText("Parents of the task");
    expect(within(chain).getAllByRole("button").map((button) => button.textContent)).toEqual(["scene generation 3", "trajectory generation 3 / 1"]);
    await user.click(within(chain).getByRole("button", { name: "trajectory generation 3 / 1" }));
    expect(onOpenTask).toHaveBeenCalledWith(20);
    await user.click(screen.getByRole("button", { name: "Back to the entry" }));
    expect(onBack).toHaveBeenCalled();
  });

  it("shows a line per try with outcome, worker node, seed and time limit, and a job's log on demand", async () => {
    const user = userEvent.setup();
    mocks.client.getJob.mockResolvedValue({ ...sampleJob(), log_lines: [{ ...sampleLogLine, text: "tick 12 not acknowledged" }] });
    renderTask();
    const rows = within(screen.getByRole("table", { name: "Tries of the task" })).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("simulation");
    expect(rows[0]).toHaveTextContent("timed out");
    expect(rows[0]).toHaveTextContent("no result within 600 s");
    expect(rows[0]).toHaveTextContent("worker-node-2");
    expect(rows[0]).toHaveTextContent("10 min");
    expect(within(rows[1]).getAllByRole("cell")[1]).toHaveAttribute("title", "Worker nodes took the job up 2 times");
    await user.click(within(rows[0]).getByRole("button", { name: "Log" }));
    expect(mocks.client.getJob).toHaveBeenCalledWith("job-a", expect.anything());
    expect(await screen.findByText(/tick 12 not acknowledged/)).toBeInTheDocument();
  });

  it("shows the monitor result with every rule's outcome, failed rules first", () => {
    renderTask();
    const card = screen.getByRole("region", { name: "Monitor result" });
    const rows = within(within(card).getByRole("table", { name: "Rule outcomes" })).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getAllByRole("cell").slice(0, 3).map((cell) => cell.textContent))).toEqual([
      ["failed", "Rule 8: Passing at a Safe Distance", "os - ts1"],
      ["passed", "Rule 16: Give-Way", "os - ts1"],
    ]);
    expect(rows[0]).toHaveTextContent("1 min 01 s");
  });

  it("lists the run's artifacts with downloads and opens the run on the simulation page", async () => {
    const user = userEvent.setup();
    renderTask();
    const outputs = screen.getByRole("region", { name: "Outputs" });
    expect(within(outputs).getByRole("button", { name: "Download state log" })).toBeInTheDocument();
    // The run opens from the header, whatever sections are open
    expect(within(outputs).queryByRole("button", { name: "Open in workbench" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open in workbench" }));
    expect(useWorkbenchTargetStore.getState().pending.simulation).toEqual({ page: "simulation", campaignId: "c1", taskId: 30, taskPath: "2/0/0.1", step: "simulation", runRecordId: 77 });
  });

  it("lists the children by state and opens one", async () => {
    const user = userEvent.setup();
    mocks.task = {
      ...mocks.task,
      data: taskDetailSchema.parse(
        sampleTaskDetail({
          children: [
            sampleTask({ task_id: 21, parent_id: 5, step: "trajectory_generation", path: "2/0" }),
            sampleTask({ task_id: 22, parent_id: 5, step: "trajectory_generation", path: "2/1", state: "dropped" }),
          ],
        })
      ),
    };
    const { onOpenTask } = renderTask();
    const children = screen.getByRole("region", { name: "Children" });
    expect(within(children).getByText("1 dropped")).toBeInTheDocument();
    expect(within(children).getByText("1 complete")).toBeInTheDocument();
    await user.click(within(children).getByRole("button", { name: "trajectory generation 3 / 2" }));
    expect(onOpenTask).toHaveBeenCalledWith(22);
    // A scene task has its scene as its output and no monitor result here
    expect(screen.getByRole("button", { name: "Download scene" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Monitor result" })).not.toBeInTheDocument();
  });

  it("has sections that open and close, its facts closed at first", async () => {
    const user = userEvent.setup();
    renderTask();
    const toggles = [...document.querySelectorAll(".history-section > .disclosure-heading > .disclosure-toggle")];
    expect(toggles.map((toggle) => [toggle.querySelector(".disclosure-title")?.textContent, toggle.getAttribute("aria-expanded")])).toEqual([
      ["Tries", "true"],
      ["Monitor result", "true"],
      ["Outputs", "true"],
      ["Task details", "false"],
    ]);
    await user.click(toggles[0]!);
    expect(screen.queryByRole("table", { name: "Tries of the task" })).not.toBeInTheDocument();
    await user.click(toggles[3]!);
    expect(screen.getByRole("region", { name: "Task details" })).toBeInTheDocument();
  });

  it("says why a task was dropped and that it has no output", () => {
    mocks.task = { ...mocks.task, data: taskDetailSchema.parse(sampleTaskDetail({ state: "dropped", reason: "on try 3 of 3: the scene is not valid", output_artifact: null })) };
    renderTask();
    expect(screen.getByRole("status")).toHaveTextContent("on try 3 of 3: the scene is not valid");
    expect(screen.getByText("The task has no scene.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open in workbench" })).toBeDisabled();
  });
});

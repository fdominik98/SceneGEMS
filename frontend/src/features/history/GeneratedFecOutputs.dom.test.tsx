import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../../app/uiStore";
import { taskRowSchema } from "../../domain/cluster/historyApi";
import { classViewSchema, type ClassView } from "../../domain/cluster/schemas";
import { sampleClass } from "../../test/fixtures/clusterViews";
import { sampleEdgeCaseGenerationTask } from "../../test/fixtures/historyViews";
import { useSceneSpecificationHandoff } from "../workbench/pages/sceneSpecificationHandoff";
import { useWorkbenchTargetStore } from "../workbench/pages/workbenchTarget";
import { GeneratedFecOutputs } from "./GeneratedFecOutputs";
import { generatedFecs, fecsFoundByTask, finderLabel } from "./historyModel";

const mocks = vi.hoisted(() => ({ tasks: { data: undefined as unknown, isLoading: false, error: null as unknown, isFetching: false, refetch: () => Promise.resolve() } }));

vi.mock("./useHistoryData", () => ({ useStepTasks: () => mocks.tasks, DEFAULT_STEP_TASK_QUERY: {} }));
vi.mock("../campaigns/useCampaignData", () => ({ useOperatorClient: () => ({ artifactUrl: (sha: string) => `http://control-node/cluster/artifacts/${sha}` }) }));

const finder = (taskId: number, replica: number, index: number) => ({ task_id: taskId, path: `0.${replica}`, scope_index: 0, replica_index: replica, index });

function generated(index: number, finders: ReturnType<typeof finder>[]): ClassView {
  return classViewSchema.parse(sampleClass({ fec_id: `generated/0000${index}`, content_hash: String(index).repeat(64), vessel_count: 2, obstacle_count: index, found_by: finders }));
}

// Two edge case generation tasks of one scope: both found FEC 0, only the second found FEC 1
const FECS = [classViewSchema.parse(sampleClass({ fec_id: "edge_case_generation", vessel_count: 0 })), generated(1, [finder(41, 1, 0)]), generated(0, [finder(4, 0, 0), finder(41, 1, 1)])];
const task = (overrides: Record<string, unknown>) => taskRowSchema.parse(sampleEdgeCaseGenerationTask(overrides));

describe("the edge case generation of an entry", () => {
  beforeEach(() => {
    useWorkbenchTargetStore.setState({ pending: {} });
    useSceneSpecificationHandoff.setState({ pending: null });
    useUiStore.setState({ section: "history", workbenchView: "simulation" });
    mocks.tasks = {
      data: { items: [task({}), task({ task_id: 41, path: "0.1", replica_index: 1, seed: 43, tries: 2, retried: true, reason: "the limit of 2 FECs is reached" })], total: 2 },
      isLoading: false,
      error: null,
      isFetching: false,
      refetch: () => Promise.resolve(),
    };
  });

  it("lists the FECs the tasks found and counts what each task found", () => {
    expect(generatedFecs(FECS).map((fec) => fec.fec_id)).toEqual(["generated/00000", "generated/00001"]);
    expect([...fecsFoundByTask(FECS)]).toEqual([
      [41, 2],
      [4, 1],
    ]);
    expect(finderLabel({ scope_index: 0, replica_index: 1 })).toBe("scope 1, replica 2");
  });

  it("lists the edge case generation tasks with scope, replica, seed, tries, the FECs found and why each stopped", async () => {
    const user = userEvent.setup();
    const onOpenTask = vi.fn();
    render(<GeneratedFecOutputs campaignId="c1" fecs={FECS} running={false} onOpenTask={onOpenTask} />);
    const rows = within(screen.getByRole("table", { name: "Edge case generation tasks" })).getAllByRole("row").slice(1);
    expect(within(rows[1]).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["1", "2", "43", "completethe limit of 2 FECs is reached", "2", "28 s", "2", "Open in workbench"]);
    expect(within(rows[0]).getByText("the scope is exhausted")).toBeInTheDocument();
    await user.click(within(rows[1]).getByRole("button", { name: "Open edge case generation task scope 1, replica 2" }));
    expect(onOpenTask).toHaveBeenCalledWith(41);
    await user.click(within(rows[1]).getByRole("button", { name: "Open in workbench" }));
    expect(useWorkbenchTargetStore.getState().pending.edgeCaseGeneration).toEqual({ page: "edgeCaseGeneration", campaignId: "c1", taskId: 41, taskPath: "0.1", step: "edge_case_generation" });
  });

  it("lists each FEC with its counts and who found it, and opens it on the edge case generation page of its first finder", async () => {
    const user = userEvent.setup();
    const onOpenTask = vi.fn();
    render(<GeneratedFecOutputs campaignId="c1" fecs={FECS} running={false} onOpenTask={onOpenTask} />);
    expect(screen.getByRole("heading", { name: "FECs found: 2" })).toBeInTheDocument();
    const first = screen.getByText("generated/00000").closest("tr") as HTMLElement;
    expect(within(first).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["generated/00000", "2", "0", "scope 1, replica 1scope 1, replica 2", "Open in workbenchTo scene generation"]);
    await user.click(within(first).getByRole("button", { name: "scope 1, replica 2" }));
    expect(onOpenTask).toHaveBeenCalledWith(41);
    await user.click(within(first).getByRole("button", { name: "Open in workbench" }));
    expect(useWorkbenchTargetStore.getState().pending.edgeCaseGeneration).toMatchObject({ campaignId: "c1", taskId: 4, taskPath: "0.0", step: "edge_case_generation", fecId: "generated/0.0/00000" });
    expect(useUiStore.getState()).toMatchObject({ section: "workbench", workbenchView: "edgeCaseGeneration" });
  });

  it("sends a FEC to the scene page's editor", async () => {
    const user = userEvent.setup();
    render(<GeneratedFecOutputs campaignId="c1" fecs={FECS} running={false} onOpenTask={() => {}} />);
    await user.click(within(screen.getByText("generated/00001").closest("tr") as HTMLElement).getByRole("button", { name: "To scene generation" }));
    expect(useSceneSpecificationHandoff.getState().pending?.label).toBe("generated/00001");
    expect(useUiStore.getState().workbenchView).toBe("sceneGeneration");
  });

  it("waits for the edge case generation tasks to end, and offers to watch a running one", () => {
    mocks.tasks = { ...mocks.tasks, data: { items: [task({ state: "active", reason: null, tries: 1, runtime_s: null })], total: 1 } };
    render(<GeneratedFecOutputs campaignId="c1" fecs={[FECS[0]]} running onOpenTask={() => {}} />);
    expect(screen.getByText("They appear here as edge case generation tasks end.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Watch live" })).toBeInTheDocument();
  });
});

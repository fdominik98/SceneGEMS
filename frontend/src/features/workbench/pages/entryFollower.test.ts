import { describe, expect, it } from "vitest";
import { OperatorApiError } from "../../../domain/cluster/operatorApi";
import { taskDetailSchema, taskViewSchema, type TaskView } from "../../../domain/cluster/schemas";
import { sampleCampaignSummary, sampleTask, sampleTaskDetail, sampleTaskJob } from "../../../test/fixtures/clusterViews";
import { createTaskWaiter, EntryEndedError, isGone, stageJob, taskEndMessage, waitForStageJob, waitForTask, type EntryClient } from "./entryFollower";

const noSleep = async () => undefined;
const SCENE = { fecId: null, step: "scene_generation" } as const;

function view(overrides: Record<string, unknown>): TaskView {
  return taskViewSchema.parse(sampleTask({ campaign_id: "wb1", ...overrides }));
}

function taskJob(stage: string, jobId: string | null, tryIndex = 0) {
  return sampleTaskJob({ stage, job_id: jobId, try_index: tryIndex, idempotency_key: `${stage}-${jobId}-${tryIndex}`, intent: jobId === null, job: null, outcome: null });
}

function client(pages: TaskView[][], options: { finalAfter?: number; details?: Record<string, unknown>[]; gone?: boolean } = {}): EntryClient {
  let listed = 0;
  let detailed = 0;
  return {
    listTasks: async () => {
      if (options.gone) {
        throw new OperatorApiError("http", "HTTP 404", "/cluster/campaigns/wb1/tasks", 404);
      }
      const items = pages[Math.min(listed, pages.length - 1)];
      listed += 1;
      return { items, total: items.length };
    },
    getCampaign: async () => ({ ...sampleCampaignSummary, actual_state: options.finalAfter !== undefined && listed > options.finalAfter ? "completed" : "running" }),
    getTask: async () => {
      const detail = (options.details ?? [])[Math.min(detailed, (options.details ?? []).length - 1)];
      detailed += 1;
      return taskDetailSchema.parse(sampleTaskDetail({ campaign_id: "wb1", ...detail }));
    },
  } as unknown as EntryClient;
}

describe("following an entry", () => {
  it("waits for the entry's first task of a step in a FEC", async () => {
    const tasks = [view({ task_id: 4, fec_id: "item/0" }), view({ task_id: 2, fec_id: "item/0" }), view({ task_id: 1, fec_id: "item/1" })];
    const found = await waitForTask(client([[], tasks]), "wb1", { fecId: "item/0", step: "scene_generation" }, { sleep: noSleep });
    expect(found.task_id).toBe(2);
  });

  it("takes the task of the page's step, not one of another step of the same FEC", async () => {
    const scene = view({ task_id: 1, fec_id: "class-a" });
    const trajectories = view({ task_id: 2, fec_id: "class-a", step: "trajectory_generation", parent_id: 1, path: "2/0", replica_index: 0 });
    expect((await waitForTask(client([[scene, trajectories]]), "wb1", { fecId: null, step: "trajectory_generation" }, { sleep: noSleep })).task_id).toBe(2);
    expect((await waitForTask(client([[scene, trajectories]]), "wb1", SCENE, { sleep: noSleep })).task_id).toBe(1);
  });

  it("rejects when the entry ends without the task, and as gone when it was deleted", async () => {
    const ended = await waitForTask(client([[]], { finalAfter: 0 }), "wb1", SCENE, { sleep: noSleep }).catch((error: unknown) => error);
    expect(ended).toBeInstanceOf(EntryEndedError);
    expect(isGone(ended)).toBe(false);
    expect(isGone(await waitForTask(client([[]], { gone: true }), "wb1", SCENE, { sleep: noSleep }).catch((error: unknown) => error))).toBe(true);
  });

  it("stops at once when aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const failure = await waitForTask(client([[]]), "wb1", SCENE, { signal: controller.signal, sleep: noSleep }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DOMException);
  });

  it("waits for the tasks of a batch with one list per poll", async () => {
    const first = [view({ task_id: 1, fec_id: "scenario/a" })];
    const waiter = createTaskWaiter(client([first, [...first, view({ task_id: 2, fec_id: "scenario/b" })]]), "wb1", "scene_generation", { sleep: noSleep });
    const [a, b] = await Promise.all([waiter.waitFor("scenario/a"), waiter.waitFor("scenario/b")]);
    expect([a.task_id, b.task_id]).toEqual([1, 2]);
  });

  it("rejects the batch rows whose tasks never came", async () => {
    const waiter = createTaskWaiter(client([[view({ task_id: 1, fec_id: "scenario/a" })]], { finalAfter: 1 }), "wb1", "scene_generation", { sleep: noSleep });
    const [a, b] = await Promise.allSettled([waiter.waitFor("scenario/a"), waiter.waitFor("scenario/b")]);
    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("rejected");
  });

  it("waits for a stage's job, or the task's end without it", async () => {
    const withJob = client([], { details: [{ jobs: [], state: "active" }, { jobs: [taskJob("generate_scene", "j1")], state: "active" }] });
    expect((await waitForStageJob(withJob, "wb1", 5, "generate_scene", { sleep: noSleep })).jobId).toBe("j1");
    const dropped = client([], { details: [{ state: "dropped", reason: "no valid scene", jobs: [] }] });
    const result = await waitForStageJob(dropped, "wb1", 5, "generate_scene", { sleep: noSleep });
    expect(result.jobId).toBeNull();
    expect(taskEndMessage(result.detail)).toBe("The entry's task ended dropped: no valid scene");
  });

  it("waits for the job of the next try after one that was followed", async () => {
    const first = { jobs: [taskJob("generate_scene", "j1")], state: "active" };
    const second = { jobs: [taskJob("generate_scene", "j1"), taskJob("generate_scene", "j2", 1)], state: "active" };
    expect((await waitForStageJob(client([], { details: [first, first, second] }), "wb1", 5, "generate_scene", { sleep: noSleep, after: "j1" })).jobId).toBe("j2");
    const ended = client([], { details: [first, { ...first, state: "dropped", reason: "no valid scene" }] });
    expect((await waitForStageJob(ended, "wb1", 5, "generate_scene", { sleep: noSleep, after: "j1" })).jobId).toBeNull();
  });

  it("takes the job of the newest try of a stage that was submitted", () => {
    const jobs = [taskJob("monitor", "a"), taskJob("monitor", "b", 1), taskJob("monitor", null, 2), taskJob("simulate", "s")];
    expect(stageJob({ jobs } as never, "monitor")?.job_id).toBe("b");
    expect(stageJob({ jobs: [] } as never, "monitor")).toBeNull();
  });
});

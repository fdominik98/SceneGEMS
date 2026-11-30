import { describe, expect, it, vi } from "vitest";
import { sampleCampaignDetail, sampleClass, sampleTask, sampleTaskDetail, sampleTaskJob, sampleTaskRunRecord, sampleTaskVerdict } from "../../test/fixtures/clusterViews";
import { sampleCampaignRow, sampleTaskRow } from "../../test/fixtures/historyViews";
import { findingsSchema, inputSourceSchema, listStepTasks, pathLabel, taskLabel, taskRowSchema } from "./historyApi";
import { createOperatorClient } from "./operatorApi";
import { campaignDetailSchema, campaignRowSchema, classViewSchema, taskDetailSchema, taskViewSchema } from "./schemas";

/** The task routes of a control node with campaign tasks: the shapes it answers and the queries the console sends. */

const BASE = "http://127.0.0.1:5174";

function clientWith(body: unknown, total?: number) {
  const spy = vi.fn(async (url: string) => (void url, new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", ...(total === undefined ? {} : { "X-Total-Count": String(total) }) } })));
  return { client: createOperatorClient(BASE, { fetch: spy as unknown as typeof fetch }), spy };
}

describe("tasks", () => {
  it("lists a campaign's tasks with the filters in the query", async () => {
    const { client, spy } = clientWith([sampleTask(), sampleTask({ task_id: 6, step: "trajectory_generation", parent_id: 5, path: "2/0", replica_index: 0 })], 9);
    const page = await client.listTasks("c1", { fec_id: "class-a", state: "active", parent_id: 0, limit: 500 });
    expect(page.total).toBe(9);
    expect(page.items.map((task) => [task.task_id, task.step, task.path, task.parent_id])).toEqual([
      [5, "scene_generation", "2", null],
      [6, "trajectory_generation", "2/0", 5],
    ]);
    const url = new URL(spy.mock.calls[0][0]);
    expect(url.pathname).toBe("/cluster/campaigns/c1/tasks");
    expect(Object.fromEntries(url.searchParams)).toEqual({ fec_id: "class-a", state: "active", parent_id: "0", limit: "500" });
  });

  it("reads a task with its parents, tries, run records, verdict and children", async () => {
    const execution = { attempt: 1, worker_node_id: "m2", started_at: "2026-10-26T09:10:02+00:00", ended_at: "2026-10-26T09:10:30+00:00", runtime_s: 28, outcome: "succeeded", error: null };
    const detail = sampleTaskDetail({
      task_id: 7,
      step: "simulation",
      parent_id: 6,
      path: "2/0/0.0",
      replica_index: 0,
      run_index: 0,
      output_artifact: null,
      parents: [sampleTask(), sampleTask({ task_id: 6, step: "trajectory_generation", parent_id: 5, path: "2/0", replica_index: 0 })],
      jobs: [sampleTaskJob({ stage: "simulate", run_index: 0, repeat_index: 0, try_index: 0, outcome: "failed", outcome_reason: "the worker node was lost" }), sampleTaskJob({ stage: "simulate", try_index: 1, executions: [execution] })],
      run_records: [sampleTaskRunRecord({ task_id: 7 })],
      verdict: sampleTaskVerdict({ task_id: 7 }),
    });
    const { client, spy } = clientWith(detail);
    const task = await client.getTask("c1", 7);
    expect(new URL(spy.mock.calls[0][0]).pathname).toBe("/cluster/campaigns/c1/tasks/7");
    expect(task.parents.map((parent) => parent.path)).toEqual(["2", "2/0"]);
    expect(task.jobs.map((job) => [job.try_index, job.outcome, job.executions?.length])).toEqual([
      [0, "failed", 0],
      [1, "succeeded", 1],
    ]);
    expect(task.jobs[1].executions?.[0]).toMatchObject({ worker_node_id: "m2", runtime_s: 28 });
    expect(task.run_records[0]).toMatchObject({ task_id: 7, path: "2/0/0.0" });
    expect(task.verdict?.task_id).toBe(7);
    expect(task.children).toEqual([]);
  });

  it("reads a try of a control node without tries and runtimes in its task API", () => {
    const { seed: _seed, timeout_s: _timeout, executions: _executions, ...older } = sampleTaskJob();
    void _seed;
    void _timeout;
    void _executions;
    const parsed = taskDetailSchema.parse(sampleTaskDetail({ jobs: [older] }));
    expect(parsed.jobs[0].executions).toBeUndefined();
  });

  it("refuses a task that names no step or path", () => {
    const { step: _step, ...withoutStep } = sampleTask();
    void _step;
    expect(taskViewSchema.safeParse(withoutStep).success).toBe(false);
    const { path: _path, ...withoutPath } = sampleTask();
    void _path;
    expect(taskViewSchema.safeParse(withoutPath).success).toBe(false);
  });
});

describe("the tasks of a step", () => {
  it("lists them with the step, the filters and the sort in the query", async () => {
    const { client, spy } = clientWith([sampleTaskRow()], 40);
    const page = await listStepTasks(client, "c1", {
      step: "scene_generation",
      state: ["dropped", "failed"],
      monitor_result: ["failed", "none"],
      retried: true,
      sensitive: false,
      run_index: 1,
      sort: "runtime",
      order: "desc",
      limit: 25,
      offset: 50,
    });
    expect(page.total).toBe(40);
    const url = new URL(spy.mock.calls[0][0]);
    expect(url.pathname).toBe("/cluster/campaigns/c1/tasks");
    expect(url.searchParams.get("step")).toBe("scene_generation");
    expect(url.searchParams.getAll("state")).toEqual(["dropped", "failed"]);
    expect(url.searchParams.getAll("monitor_result")).toEqual(["failed", "none"]);
    expect([url.searchParams.get("retried"), url.searchParams.get("sensitive"), url.searchParams.get("run_index")]).toEqual(["true", "false", "1"]);
    expect([url.searchParams.get("sort"), url.searchParams.get("order"), url.searchParams.get("limit"), url.searchParams.get("offset")]).toEqual(["runtime", "desc", "25", "50"]);
  });

  it("carries a row's output, verdict, tries and runtimes", () => {
    const verdict = { state: "failed", failed_rules: ["os - ts1: rule_14"], first_failure_time_s: 12, encounters: null, encounter_roles: null, monitor: "post_hoc", sensitive: true, early_stop_time_s: null, margin: 0.4 };
    const row = taskRowSchema.parse(sampleTaskRow({ verdict, tries: 3, retried: true, try_seed: 2097194, runtime_s: 91.5, total_runtime_s: 70 }));
    expect([row.tries, row.retried, row.try_seed, row.timeout_s, row.runtime_s, row.total_runtime_s]).toEqual([3, true, 2097194, 60, 91.5, 70]);
    expect(row.verdict).toMatchObject({ state: "failed", monitor: "post_hoc", sensitive: true, margin: 0.4 });
    expect(row.artifact?.kind).toBe("scene");
  });

  it("reads a row of a control node without tries and runtimes", () => {
    const { tries: _tries, retried: _retried, try_seed: _seed, timeout_s: _timeout, started_at: _started, runtime_s: _runtime, total_runtime_s: _total, ...older } = sampleTaskRow();
    void [_tries, _retried, _seed, _timeout, _started, _runtime, _total];
    const row = taskRowSchema.parse(older);
    expect([row.tries, row.retried, row.runtime_s]).toEqual([undefined, undefined, undefined]);
  });

  it("names a task by its path, each number counted from 1", () => {
    expect(pathLabel("0", "scene_generation")).toBe("1");
    expect(pathLabel("2/1", "trajectory_generation")).toBe("3 / 2");
    expect(pathLabel("2/1/0.0", "simulation")).toBe("3 / 2 / run 1");
    expect(pathLabel("2/1/1.3", "simulation")).toBe("3 / 2 / run 2, replica 4");
    expect(pathLabel("1.0", "simulation")).toBe("run 2");
    expect(pathLabel("0.1", "design_space_exploration")).toBe("scope 1, replica 2");
    expect(taskLabel({ fec_id: "class-a", path: "2/1", step: "trajectory_generation" })).toBe("class-a, 3 / 2");
  });

  it("takes an input source that names a task, a case of an older config, or a file", () => {
    expect(inputSourceSchema.parse({ campaign_id: "c1", task_id: 4, step: "scene_generation" }).task_id).toBe(4);
    expect(inputSourceSchema.parse({ campaign_id: "c1", case_id: 4, step: "scene_generation" }).case_id).toBe(4);
    expect(inputSourceSchema.parse({ file: "a.json" }).file).toBe("a.json");
    expect(inputSourceSchema.parse({})).toEqual({});
  });
});

describe("FECs, totals and findings of a control node with campaign tasks", () => {
  const coverage = { planned: 4, complete: 2, lost: 1, in_flight: 1, cancelled: 0, not_reached: 0 };
  const { quota: _quota, failure_budget: _budget, failure_budget_left: _left, ...withoutQuota } = sampleClass();
  void [_quota, _budget, _left];
  const fec = {
    ...withoutQuota,
    fec_id: "explored/00003",
    replicas: 2,
    tasks: { scene_generation: { complete: 2 }, trajectory_generation: { complete: 2, dropped: 1, active: 1 } },
    steps: { scene_generation: { ...coverage, planned: 2, lost: 0, in_flight: 0 }, trajectory_generation: coverage },
    found_by: [{ task_id: 9, path: "0.1", scope_index: 0, replica_index: 1, index: 2 }],
  };

  it("reads a FEC's replicas, its tasks per step against the plan and its finders", () => {
    const parsed = classViewSchema.parse(fec);
    expect(parsed.quota).toBeUndefined();
    expect([parsed.replicas, parsed.steps?.trajectory_generation.planned, parsed.tasks?.trajectory_generation.dropped]).toEqual([2, 4, 1]);
    expect(parsed.found_by).toEqual([{ task_id: 9, path: "0.1", scope_index: 0, replica_index: 1, index: 2 }]);
    expect(classViewSchema.parse({ ...fec, fec_id: "class-a", found_by: null }).found_by).toBeNull();
  });

  it("still reads a FEC of a control node before campaign tasks", () => {
    const parsed = classViewSchema.parse(sampleClass());
    expect([parsed.quota, parsed.replicas, parsed.steps, parsed.found_by]).toEqual([10, undefined, undefined, undefined]);
  });

  it("reads the detail's totals with replicas in place of the quota", () => {
    const detail = sampleCampaignDetail();
    const { quota: _total, ...totals } = detail.totals as Record<string, unknown>;
    void _total;
    const parsed = campaignDetailSchema.parse({ ...detail, totals: { ...totals, replicas: 6 }, fecs: [fec] });
    expect([parsed.totals.replicas, parsed.totals.quota]).toEqual([6, undefined]);
    expect(campaignDetailSchema.parse(detail).totals.quota).toBeDefined();
  });

  it("reads a list row's tasks by step and state", () => {
    const row = campaignRowSchema.parse(sampleCampaignRow({ totals: { tasks: { scene_generation: { complete: 2, active: 1 } }, verdicts: {} } }));
    expect(row.totals?.tasks).toEqual({ scene_generation: { complete: 2, active: 1 } });
    expect(row.totals?.cases).toBeUndefined();
  });

  it("reads a step's findings with its tasks and tries", () => {
    const findings = findingsSchema.parse({
      step: "scene_generation",
      monitored: false,
      tasks: { complete: 2, dropped: 1 },
      outputs: { count: 3, valid: 2, complete: 2 },
      verdicts: { passed: 0, failed: 0, unmonitored: 0 },
      failed_rules: [],
      encounter_types: {},
      fecs: [{ fec_id: "class-a", tasks: 3, passed: 0, failed: 0 }],
      durations_s: { median: 4, p90: 9 },
      tries: { count: 5, tasks_retried: 1 },
    });
    expect([findings.tasks, findings.cases, findings.tries, findings.fecs[0].tasks]).toEqual([{ complete: 2, dropped: 1 }, undefined, { count: 5, tasks_retried: 1 }, 3]);
  });
});

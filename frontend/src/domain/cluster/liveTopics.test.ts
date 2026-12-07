import { describe, expect, it } from "vitest";
import { sampleCampaignDetail, sampleClass, sampleCampaignSummary, sampleEvent, sampleJob, sampleLogLine, sampleWorkerNode } from "../../test/fixtures/clusterViews";
import { sampleCampaignRow, sampleWorkbenchRow } from "../../test/fixtures/historyViews";
import {
  campaignReducer,
  campaignsReducer,
  instanceReducer,
  JOB_LOG_LINES_KEPT,
  jobReducer,
  workerNodesReducer,
  rawTopicReducer,
} from "./liveTopics";

describe("live topic reducers", () => {
  it("campaigns: the snapshot resets, rows replace by id, deletions drop the row and are remembered", () => {
    let state = campaignsReducer.snapshot({});
    expect(state).toEqual({ rows: {}, deleted: [], last: null, epoch: {} });
    const epoch = state.epoch;
    state = campaignsReducer.update(state, { campaign: sampleCampaignRow() }, 1);
    state = campaignsReducer.update(state, { campaign: sampleWorkbenchRow() }, 2);
    state = campaignsReducer.update(state, { campaign: sampleCampaignRow({ actual_state: "paused" }) }, 3);
    expect(Object.keys(state.rows)).toEqual(["wb1", "c1"]);
    expect(state.rows.c1.actual_state).toBe("paused");
    state = campaignsReducer.update(state, { deleted: "wb1" }, 4);
    expect(Object.keys(state.rows)).toEqual(["c1"]);
    expect(state.deleted).toEqual(["wb1"]);
    expect(state.last).toEqual({ deleted: "wb1" });
    // updates keep the snapshot's epoch, a new snapshot has its own
    expect(state.epoch).toBe(epoch);
    expect(campaignsReducer.snapshot({}).rows).toEqual({});
    expect(campaignsReducer.snapshot({}).epoch).not.toBe(epoch);
    expect(() => campaignsReducer.update(state, { campaign: { campaign_id: "x" } }, 5)).toThrow();
  });

  it("nodes: snapshot sorted by name, changed worker nodes replaced or added, removed worker nodes dropped", () => {
    let workerNodes = workerNodesReducer.snapshot([sampleWorkerNode({ worker_node_id: "b", name: "worker-b" }), sampleWorkerNode({ worker_node_id: "a", name: "worker-a" })]);
    expect(workerNodes.map((workerNode) => workerNode.worker_node_id)).toEqual(["a", "b"]);
    workerNodes = workerNodesReducer.update(workerNodes, { worker_node: sampleWorkerNode({ worker_node_id: "b", name: "worker-b", status: "draining" }) }, 1);
    expect(workerNodes.find((workerNode) => workerNode.worker_node_id === "b")?.status).toBe("draining");
    workerNodes = workerNodesReducer.update(workerNodes, { worker_node: sampleWorkerNode({ worker_node_id: "c", name: "aaa" }) }, 2);
    expect(workerNodes.map((workerNode) => workerNode.worker_node_id)).toEqual(["c", "a", "b"]);
    workerNodes = workerNodesReducer.update(workerNodes, { removed: "a" }, 3);
    expect(workerNodes.map((workerNode) => workerNode.worker_node_id)).toEqual(["c", "b"]);
    expect(() => workerNodesReducer.update(workerNodes, { worker_node: { worker_node_id: "x" } }, 4)).toThrow();
  });

  it("campaign: events appended once, summary merged, classes replaced with totals recomputed", () => {
    let state = campaignReducer.snapshot(sampleCampaignDetail());
    state = campaignReducer.update(state, { event: sampleEvent }, 1);
    state = campaignReducer.update(state, { event: sampleEvent }, 2);
    expect(state.events).toHaveLength(1);
    expect(state.lastEventId).toBeNull();

    const withHistory = campaignReducer.snapshot({ ...sampleCampaignDetail(), last_event_id: 7 });
    expect(withHistory.lastEventId).toBe(7);
    expect(campaignReducer.update(withHistory, { event: sampleEvent }, 1).events).toEqual([]);
    expect(campaignReducer.update(withHistory, { event: { ...sampleEvent, event_id: 8 } }, 1).events).toHaveLength(1);

    state = campaignReducer.update(state, { campaign: { ...sampleCampaignSummary, actual_state: "paused", desired_state: "paused" } }, 3);
    expect(state.detail.actual_state).toBe("paused");
    expect(state.detail.fecs).toHaveLength(1);

    state = campaignReducer.update(
      state,
      {
        fecs: [
          sampleClass({ complete: 10, in_flight: 0, state: "complete", verdicts: { "0": { passed: 9, failed: 1 } } }),
          sampleClass({ fec_id: "class-b", quota: 5, complete: 0, dropped: 0, in_flight: 1, verdicts: {} }),
        ],
      },
      4
    );
    expect(state.detail.fecs.map((entry) => entry.fec_id)).toEqual(["class-a", "class-b"]);
    expect(state.detail.totals).toEqual({
      fecs: 2,
      fecs_open: 1,
      fecs_complete: 1,
      fecs_abandoned: 0,
      fecs_partial: 0,
      quota: 15,
      replicas: 0,
      complete: 10,
      dropped: 1,
      in_flight: 1,
      verdicts: { passed: 9, failed: 1 },
    });
  });

  it("job: status from the snapshot's progress, then status, log and job updates", () => {
    let state = jobReducer.snapshot({ ...sampleJob(), logs: [sampleLogLine] });
    expect(state.firstLog).toBe(0);
    expect(state.status).toEqual({ progress: 0.5, message: "sampling", at: "2026-10-26T09:59:00+00:00" });
    expect(state.logs).toHaveLength(1);

    state = jobReducer.update(state, { status: { progress: 0.75, message: "almost", at: "2026-10-26T09:59:30+00:00" } }, 1);
    expect(state.status?.progress).toBe(0.75);

    const many = Array.from({ length: JOB_LOG_LINES_KEPT + 5 }, (_, index) => ({ ...sampleLogLine, text: `line ${index}` }));
    state = jobReducer.update(state, { logs: many }, 2);
    expect(state.logs).toHaveLength(JOB_LOG_LINES_KEPT);
    expect(state.logs.at(-1)?.text).toBe(`line ${JOB_LOG_LINES_KEPT + 4}`);
    // the snapshot's line and the first 5 pushed ones dropped off: the first kept line is number 6
    expect(state.firstLog).toBe(6);
    expect(state.logs[0].text).toBe("line 5");

    state = jobReducer.update(state, { job: sampleJob({ state: "succeeded", finished_at: "2026-10-26T10:00:00+00:00" }) }, 3);
    expect(state.job.state).toBe("succeeded");
    expect(state.logs).toHaveLength(JOB_LOG_LINES_KEPT);

    expect(jobReducer.snapshot(sampleJob({ progress: null })).logs).toEqual([]);
  });

  it("instance: previews, frames and status", () => {
    let state = instanceReducer.snapshot({ worker_node_id: "n", instance: "job-j-1", kind: "simulation", state: "running" });
    state = instanceReducer.update(state, { kind: "simulation_frames", job_id: "j", frames: [{ t: 0 }, { t: 1 }] }, 1);
    state = instanceReducer.update(state, { kind: "simulation_frames", job_id: "j", frames: [{ t: 2 }] }, 2);
    expect(state.frames).toEqual([{ t: 0 }, { t: 1 }, { t: 2 }]);
    expect(state.frameCount).toBe(3);

    state = instanceReducer.update(state, { kind: "scene_sample", request_id: "r", valid: true, evaluation_data: { a: 1 } }, 3);
    expect(state.sceneSample?.valid).toBe(true);
    state = instanceReducer.update(state, { kind: "trajectory_preview", request_id: "r", trajectories: [] }, 4);
    expect(state.trajectoryPreview?.request_id).toBe("r");
    state = instanceReducer.update(state, { kind: "status", state: "finished", message: "done", progress: 1 }, 5);
    expect([state.state, state.message, state.progress]).toEqual(["finished", "done", 1]);
    expect(instanceReducer.snapshot({ worker_node_id: "n", instance: "job-j-2", kind: "simulation", state: "running", job_id: "j", attempt: 2 }).info.attempt).toBe(2);
    expect(() => instanceReducer.update(state, { kind: "weather" }, 6)).toThrow();
  });

  it("instance: a pool keeps the latest account of its tasks beside its previews", () => {
    let state = instanceReducer.snapshot({ worker_node_id: "n", instance: "simulation-0", kind: "simulation", state: "online" });
    expect(state.poolStatus).toBeNull();
    state = instanceReducer.update(state, { kind: "pool_status", pool_size: 2, running: [{ name: "run-simulation", task_uuid: "t1" }], queued: [] }, 1);
    state = instanceReducer.update(state, { kind: "scene_sample", request_id: "r", valid: true, evaluation_data: {} }, 2);
    expect(state.poolStatus).toEqual({ kind: "pool_status", pool_size: 2, running: [{ name: "run-simulation", task_uuid: "t1" }], queued: [] });
    state = instanceReducer.update(state, { kind: "pool_status", pool_size: 2, running: [], queued: [{ name: "compare-repeats", task_uuid: "t2" }] }, 3);
    expect(state.poolStatus?.running).toEqual([]);
    expect(state.poolStatus?.queued).toEqual([{ name: "compare-repeats", task_uuid: "t2" }]);
    expect(state.sceneSample?.request_id).toBe("r");
    expect(() => instanceReducer.update(state, { kind: "pool_status", running: [], queued: [] }, 4)).toThrow();
  });

  it("raw: keeps the snapshot and the latest updates", () => {
    let state = rawTopicReducer.snapshot({ a: 1 });
    state = rawTopicReducer.update(state, "x", 1);
    expect(state).toEqual({ snapshot: { a: 1 }, updates: [{ seq: 1, data: "x" }] });
  });
});

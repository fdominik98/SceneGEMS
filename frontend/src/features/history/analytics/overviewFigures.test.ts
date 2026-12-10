import { describe, expect, it } from "vitest";
import { machineUseSchema, type TaskRow } from "../../../domain/cluster/historyApi";
import { classViewSchema, type CampaignStep } from "../../../domain/cluster/schemas";
import { sampleClass } from "../../../test/fixtures/clusterViews";
import { groupFecs } from "./analyticsModel";
import { mergedStretches, overviewFigures } from "./overviewFigures";
import { bar, byVessels, coverage, drawable, fecs, find, labels, line, map, task, violin, ys } from "../../../test/fixtures/figures";

const STEPS: CampaignStep[] = ["edge_case_generation", "scene_generation", "trajectory_generation", "simulation"];
const START = Date.parse("2026-10-26T09:00:00+00:00");

describe("the overview", () => {
  const tasks = new Map<CampaignStep, TaskRow[]>([
    ["edge_case_generation", []],
    ["scene_generation", [task({ fec_id: "a", finished_at: "2026-10-26T09:30:00+00:00", total_runtime_s: 30 }), task({ fec_id: "a", finished_at: "2026-10-26T10:00:00+00:00", total_runtime_s: 50 }), task({ fec_id: "b", state: "dropped", total_runtime_s: 70 })]],
  ]);
  const input = { fecs, steps: STEPS.slice(0, 2), tasks, grouping: byVessels, startMs: START, endMs: START + 2 * 3_600_000, ended: true, runNames: [], machineUse: null };

  it("shows the complete of the planned tasks through the steps for each group", () => {
    const figure = find(overviewFigures({ ...input, steps: STEPS }), "complete_tasks_by_step");
    expect(line(figure).x).toMatchObject({ categories: ["Scene generation", "Trajectory generation", "Simulation"] });
    expect(figure.series.map((series) => series.name)).toEqual(["2 vessels", "3 vessels"]);
    expect(ys(figure, 0)).toEqual([1, 0.5, 0.5]);
    expect(ys(figure, 1)).toEqual([0, 0, 0]);
    expect(line(figure).lines[0]!.points[1]!.detail).toBe("1 of 2");
  });

  it("shows the time of the complete tasks of each step", () => {
    expect(violin(find(overviewFigures(input), "task_time_by_step")).groups.map((group) => group.values)).toEqual([[], [30, 50]]);
  });

  it("counts the complete tasks over the time since the start", () => {
    const figure = find(overviewFigures(input), "complete_tasks_over_time");
    const points = line(figure).lines[1]!.points;
    expect(points[0]).toEqual({ x: 0, y: 0 });
    expect(points.at(-1)).toEqual({ x: 2, y: 2 });
    expect(points.find((point) => point.x >= 0.5)!.y).toBe(1);
    expect(points.find((point) => point.x >= 1)!.y).toBe(2);
  });

  it("adds the running jobs and the CPU of the worker nodes when their use is known", () => {
    const sample = (t: number, cpu: number | null, jobs: number) => ({ t, cpu_usage: cpu, load: 0, memory_used_mb: 1, memory_mb: 2, free_disk_mb: 3, slots: {}, slots_in_use: null, campaign_jobs: { simulation: jobs } });
    const machineUse = machineUseSchema.parse({
      start: null,
      end: null,
      live: false,
      bucket_s: 60,
      worker_nodes: [
        { worker_node_id: "w1", name: "worker-node-1", machine: null, cpus: 8, memory_mb: 2, slots: {}, campaign_executions: 3, samples: [sample(0, 0.5, 2), sample(3600, null, 1)] },
        { worker_node_id: "w2", name: "worker-node-2", machine: null, cpus: 8, memory_mb: 2, slots: {}, campaign_executions: 5, samples: [sample(3600, 0.25, 3)] },
      ],
    });
    const figures = overviewFigures({ ...input, machineUse });
    expect(ys(find(figures, "running_jobs_over_time"), 0)).toEqual([2, 4]);
    const cpu = find(figures, "cpu_over_time");
    expect(cpu.series.map((series) => series.name)).toEqual(["worker-node-1", "worker-node-2"]);
    expect(ys(cpu, 0)).toEqual([0.5, null]);
    expect(ys(cpu, 1)).toEqual([null, 0.25]);
    expect(bar(find(figures, "jobs_by_worker_node"))).toMatchObject({ x: { categories: ["worker-node-1", "worker-node-2"] }, ends: ["3", "5"] });
  });

  it("leaves out a figure without any data", () => {
    const none = overviewFigures({ ...input, fecs: [], grouping: groupFecs([], new Map(), "vessels"), tasks: new Map() });
    expect(none.map((figure) => figure.id)).not.toContain("task_time_by_step");
    expect(none.map((figure) => figure.id)).not.toContain("complete_tasks_by_step");
  });

  it("tells how many of the planned tasks completed, overall and in each step, and where the others are", () => {
    const figure = find(overviewFigures({ ...input, steps: STEPS }), "tasks_by_state");
    expect(bar(figure).x).toMatchObject({ categories: ["All steps", "Scene generation", "Trajectory generation", "Simulation"], notes: ["n = 12", "n = 4", "n = 4", "n = 4"] });
    // A state without any task has no place in the legend
    expect(labels(figure)).toEqual({ Complete: ["4", "2", "1", "1"], "Dropped or failed": ["8", "2", "3", "3"] });
    expect(bar(figure).bars[0]!.points[0]).toMatchObject({ y: 4 / 12, detail: "4 of 12" });
  });

  it("tells waiting tasks from those that are never reached, as the tiles do", () => {
    const open = [classViewSchema.parse(sampleClass({ fec_id: "a", state: "open", steps: { scene_generation: { planned: 2, complete: 1, lost: 0, in_flight: 0, cancelled: 0, not_reached: 1 } } }))];
    const running = { ...input, fecs: open, grouping: groupFecs(open, new Map(), "vessels") };
    expect(labels(find(overviewFigures({ ...running, ended: false }), "tasks_by_state"))).toEqual({ Complete: ["1"], Waiting: ["1"] });
    expect(labels(find(overviewFigures({ ...running, ended: true }), "tasks_by_state"))).toEqual({ Complete: ["1"], "Not reached": ["1"] });
  });

  it("tells the same by group of FECs", () => {
    const figure = find(overviewFigures({ ...input, steps: STEPS }), "tasks_by_state_and_group");
    expect(bar(figure).x).toMatchObject({ categories: ["2 vessels", "3 vessels"], notes: ["n = 6", "n = 6"] });
    expect(labels(figure)).toEqual({ Complete: ["4", "0"], "Dropped or failed": ["2", "6"] });
  });

  it("stacks the tasks over time by what had become of them", () => {
    const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
    const list = [
      task({ state: "complete", created_at: at(0), finished_at: at(30) }),
      task({ state: "dropped", created_at: at(0), finished_at: at(60) }),
      task({ state: "cancelled", created_at: at(60), finished_at: at(90) }),
      task({ state: "active", created_at: at(90), finished_at: null }),
    ];
    const figure = find(overviewFigures({ ...input, tasks: new Map([["scene_generation", list]]) }), "tasks_over_time");
    expect(line(figure)).toMatchObject({ stacked: true, stepped: true });
    expect(figure.series.map((series) => series.name)).toEqual(["Complete", "Dropped or failed", "Cancelled", "Queued or running"]);
    const when = (minutes: number) => figure.series.map((_, index) => line(figure).lines[index]!.points.filter((point) => point.x <= minutes / 60 + 1e-6).at(-1)!.y);
    expect(when(0)).toEqual([0, 0, 0, 2]);
    expect(when(30)).toEqual([1, 0, 0, 1]);
    expect(when(60)).toEqual([1, 1, 0, 1]);
    expect(when(120)).toEqual([1, 1, 1, 1]);
  });

  it("counts the complete tasks of each interval, in no more intervals than can be told apart", () => {
    const figure = find(overviewFigures(input), "complete_tasks_per_interval");
    expect(figure.title).toBe("Tasks completed per 5 min");
    expect(bar(figure).x).toMatchObject({ kind: "value", interval: 5 / 60, domain: [0, 2] });
    const scenes = bar(figure).bars[1]!.points;
    expect(scenes).toHaveLength(24);
    expect(scenes.flatMap((point, index) => (point.y! > 0 ? [[index, point.y]] : []))).toEqual([
      [6, 1],
      [12, 1],
    ]);
    const days = find(overviewFigures({ ...input, endMs: START + 72 * 3_600_000 }), "complete_tasks_per_interval");
    expect(days.title).toBe("Tasks completed per 3 h");
    // A task that ended with the campaign is in the last interval
    const last = find(overviewFigures({ ...input, endMs: START + 3_600_000 }), "complete_tasks_per_interval");
    expect(bar(last).bars[1]!.points.at(-1)!.y).toBe(1);
  });

  it("counts why tasks did not complete, the most frequent first", () => {
    const lost = [
      ...Array.from({ length: 3 }, (_, index) => task({ state: "dropped", stage: "generate_scene", reason: `on try ${index + 1} of 3: no valid scene` })),
      ...Array.from({ length: 10 }, (_, index) => task({ state: "failed", stage: "simulate", reason: `broken ${String.fromCharCode(97 + index)}` })),
    ];
    const figure = find(overviewFigures({ ...input, tasks: new Map([["scene_generation", lost]]) }), "reasons_of_lost_tasks");
    expect(figure.series.map((series) => series.name)).toEqual(["Dropped", "Failed"]);
    expect(bar(figure).x).toMatchObject({ kind: "category", categories: expect.arrayContaining(["No valid scene", "Broken a", "3 other reasons"]) as string[] });
    expect(bar(figure).ends).toEqual(["3", "1", "1", "1", "1", "1", "1", "1", "3"]);
    expect(bar(figure).x).toMatchObject({ notes: expect.arrayContaining(["in scene generation", "in simulation", null]) as string[] });
    const long = find(overviewFigures({ ...input, tasks: new Map([["scene_generation", [task({ state: "dropped", reason: "x".repeat(400) })]]]) }), "reasons_of_lost_tasks");
    expect((bar(long).x as { categories: string[] }).categories[0]!.length).toBeLessThanOrEqual(140);
    expect(overviewFigures({ ...input, tasks: new Map() }).map((entry) => entry.id)).not.toContain("reasons_of_lost_tasks");
  });

  it("maps the complete tasks of every FEC, in groups and the most complete first", () => {
    const more = [classViewSchema.parse(sampleClass({ fec_id: "c", vessel_count: 2, steps: { scene_generation: coverage(2, 2), trajectory_generation: coverage(4, 1) } })), ...fecs];
    const figure = find(overviewFigures({ ...input, steps: STEPS, fecs: more, grouping: groupFecs(more, new Map(), "vessels") }), "fec_coverage_map");
    expect(map(figure).rows.categories).toEqual(["Scene generation", "Trajectory generation", "Simulation"]);
    expect(map(figure).columns).toMatchObject({ bands: [{ label: "2 vessels", columns: 2 }, { label: "3 vessels", columns: 1 }] });
    const trajectories = map(figure).cells.filter((cell) => cell.row === 1);
    expect(trajectories.map((cell) => [cell.column, cell.name, cell.value])).toEqual([
      [0, "a", 0.5],
      [1, "c", 0.25],
      [2, "b", 0],
    ]);
    // Nothing is planned for it there
    expect(map(figure).cells.find((cell) => cell.row === 2 && cell.name === "c")!.value).toBeNull();
  });

  it("shows how the FECs of each group ended", () => {
    const figure = find(overviewFigures(input), "fecs_by_state");
    expect(bar(figure).x).toMatchObject({ categories: ["2 vessels", "3 vessels"], notes: ["n = 1", "n = 1"] });
    expect(labels(figure)).toEqual({ Partial: ["1", "0"], Abandoned: ["0", "1"] });
  });

  it("shows what the monitor found in each step, the runs of the simulation apart", () => {
    const verdict = (state: string) => ({ state, failed_rules: [] });
    const judged = new Map<CampaignStep, TaskRow[]>([
      ["scene_generation", [task({ verdict: verdict("passed") }), task({ verdict: verdict("unmonitored") }), task({ verdict: null })]],
      ["trajectory_generation", []],
      ["simulation", [task({ step: "simulation", run_index: 0, verdict: verdict("failed") }), task({ step: "simulation", run_index: 1, verdict: verdict("passed") })]],
    ]);
    const figure = find(overviewFigures({ ...input, steps: STEPS, tasks: judged, runNames: ["Gazebo", "Kinematic"] }), "monitor_results_by_step");
    expect(bar(figure).x).toMatchObject({ categories: ["Scene generation", "Simulation, Gazebo", "Simulation, Kinematic"], notes: ["n = 2", "n = 1", "n = 1"] });
    expect(labels(figure)).toEqual({ "No failed rule": ["1", "0", "1"], "Some rule failed": ["0", "1", "0"], "Not monitored": ["1", "0", "0"] });
  });

  it("tells the valid scenarios apart from the others: in a valid one a failed rule is the own ship's", () => {
    const verdict = (state: string, failed_rules: string[] = []) => ({ state, failed_rules });
    const ownShip = "os - ts1: Rule 16: Early Action (os)";
    const judged = new Map<CampaignStep, TaskRow[]>([
      [
        "scene_generation",
        [
          task({ verdict: verdict("passed") }),
          task({ verdict: verdict("failed", [ownShip, "os - ts1: Rule 14(a): Port to Port"]) }),
          task({ verdict: verdict("failed", [ownShip, "ts1 - ts1: Rule 8(b): Course Change Persistence (ts1)"]) }),
          task({ verdict: verdict("failed", ["os - ts1: Rule 15: No Crossing Ahead (ts1)"]) }),
          task({ verdict: verdict("unmonitored") }),
        ],
      ],
    ]);
    const figure = find(overviewFigures({ ...input, tasks: judged }), "valid_scenarios_by_step");
    expect(bar(figure).x).toMatchObject({ categories: ["Scene generation"], notes: ["n = 5"] });
    expect(labels(figure)).toEqual({ "Valid, no failed rule": ["1"], "Valid, own ship failed a rule": ["1"], "Not valid: a target ship failed a rule": ["2"], "Not monitored": ["1"] });
    expect(bar(figure).bars[1]!.points[0]).toMatchObject({ y: 0.2, detail: "1 of 5" });
  });

  describe("the wall time of the run by step", () => {
    const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
    const wall = new Map<CampaignStep, TaskRow[]>([
      [
        "scene_generation",
        [
          task({ started_at: at(10), finished_at: at(30) }),
          task({ started_at: at(20), finished_at: at(40) }),
          task({ started_at: at(60), finished_at: at(70) }),
          // Never started a job
          task({ state: "dropped", started_at: null, finished_at: at(5) }),
        ],
      ],
      ["trajectory_generation", [task({ step: "trajectory_generation", started_at: at(35), finished_at: at(100) })]],
    ]);
    const minutesOf = (figure: ReturnType<typeof find>) => bar(figure).bars.map((of) => of.points.map((point) => Math.round(point.y! * 60)));

    it("runs from the start of the campaign to the end of each step's last task, apart while some task of it ran", () => {
      const figure = find(overviewFigures({ ...input, steps: STEPS.slice(1, 3), tasks: wall }), "wall_time_by_step");
      expect(figure.series.map((series) => series.name)).toEqual(["Before its first task", "Some task running", "No task running"]);
      expect(bar(figure).x).toMatchObject({ categories: ["Whole run", "Scene generation", "Trajectory generation"], notes: ["0.17 h to 2 h", "0.17 h to 1.17 h", "0.58 h to 1.67 h"] });
      // Before, running and not running, by row: the whole run lasts until the campaign ended
      expect(minutesOf(figure)).toEqual([
        [10, 10, 35],
        [90, 40, 65],
        [20, 20, 0],
      ]);
      expect(bar(figure).ends).toEqual(["1.5 h", "0.67 h", "1.08 h"]);
      expect(bar(figure).y).toMatchObject({ label: "Wall time since the start (h)", domain: [0, 2] });
      expect(bar(figure).bars[1]!.points[0]!.detail).toBe("75% of the run");
    });

    it("lets a task that has not ended run until now, and takes minutes for a short run", () => {
      const running = new Map<CampaignStep, TaskRow[]>([["scene_generation", [task({ state: "active", started_at: at(10), finished_at: null })]]]);
      const figure = find(overviewFigures({ ...input, tasks: running, endMs: START + 50 * 60_000 }), "wall_time_by_step");
      expect(bar(figure).y).toMatchObject({ label: "Wall time since the start (min)", format: "minutes", domain: [0, 50] });
      expect(bar(figure).ends).toEqual(["40 min", "40 min"]);
    });

    it("is left out while no task started a job", () => {
      const none = new Map<CampaignStep, TaskRow[]>([["scene_generation", [task({ started_at: null })]]]);
      expect(overviewFigures({ ...input, tasks: none }).map((figure) => figure.id)).not.toContain("wall_time_by_step");
    });

    it("merges the stretches of tasks that overlap or meet", () => {
      expect(
        mergedStretches([
          [3, 4],
          [0, 2],
          [1, 3],
          [5, 5],
          [6, 7],
        ])
      ).toEqual([
        [0, 4],
        [6, 7],
      ]);
      expect(mergedStretches([])).toEqual([]);
    });
  });

  it("adds up the worker node time of each step, that of lost tasks apart", () => {
    const figure = find(overviewFigures({ ...input, tasks: new Map([["scene_generation", [task({ total_runtime_s: 3600 }), task({ total_runtime_s: 1800 }), task({ state: "dropped", total_runtime_s: 900 })]]]) }), "worker_node_time_by_step");
    expect(figure.series.map((series) => series.name)).toEqual(["On complete tasks", "On dropped or failed tasks"]);
    expect(bar(figure).bars.map((of) => of.points.map((point) => point.y))).toEqual([
      [0, 1.5],
      [0, 0.25],
    ]);
    expect(bar(figure).ends).toEqual(["0 h", "1.75 h"]);
  });

  it("is in sections of what the figures tell, each figure of a section after the other, and every figure can be drawn", () => {
    // A judged task brings the monitor results in
    const judged = new Map(tasks).set("trajectory_generation", [task({ step: "trajectory_generation", verdict: { state: "passed", failed_rules: [] } })]);
    const figures = overviewFigures({ ...input, steps: STEPS, tasks: judged });
    const sections = figures.map((figure) => figure.section);
    expect([...new Set(sections)]).toEqual(["Tasks by state", "FECs", "Monitor results", "Progress over time", "Time per step"]);
    expect(sections.filter((section, at) => section !== sections[at - 1])).toHaveLength(5);
    expect(figures.filter((figure) => figure.section === "Progress over time").map((figure) => figure.id)).toEqual(["tasks_over_time", "complete_tasks_over_time", "complete_tasks_per_interval"]);
    expect(drawable(figures)).toBe(true);
  });
});

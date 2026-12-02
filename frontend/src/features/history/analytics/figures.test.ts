import { describe, expect, it } from "vitest";
import { machineUseSchema, taskRowSchema, type TaskRow } from "../../../domain/cluster/historyApi";
import { classViewSchema, type CampaignStep } from "../../../domain/cluster/schemas";
import { sampleClass } from "../../../test/fixtures/clusterViews";
import { sampleTaskRow } from "../../../test/fixtures/historyViews";
import { groupFecs, type EncounterCode, type RuleResult } from "./analyticsModel";
import { layoutFigure } from "./figureLayout";
import { generationFigures, groupingNote, overviewFigures, ruleFigures, shortRuleName, simulationFigures } from "./figures";
import type { Figure, LinePanel, ViolinPanel } from "./figureTypes";

const STEPS: CampaignStep[] = ["design_space_exploration", "scene_generation", "trajectory_generation", "simulation"];
const START = Date.parse("2026-10-26T09:00:00+00:00");

function coverage(planned: number, complete: number) {
  return { planned, complete, lost: planned - complete, in_flight: 0, cancelled: 0, not_reached: 0 };
}

const fecs = [
  classViewSchema.parse(sampleClass({ fec_id: "a", vessel_count: 2, steps: { scene_generation: coverage(2, 2), trajectory_generation: coverage(2, 1), simulation: coverage(2, 1) } })),
  classViewSchema.parse(sampleClass({ fec_id: "b", vessel_count: 3, steps: { scene_generation: coverage(2, 0), trajectory_generation: coverage(2, 0), simulation: coverage(2, 0) } })),
];
const encounters = new Map<string, EncounterCode[]>([["a", ["HO", "CrS"]]]);
const byVessels = groupFecs(fecs, encounters, "vessels");
const byEncounter = groupFecs(fecs, encounters, "encounter");

let nextId = 1;
const task = (overrides: Record<string, unknown>): TaskRow => taskRowSchema.parse(sampleTaskRow({ task_id: (nextId += 1), ...overrides }));

const find = (figures: readonly Figure[], id: string): Figure => figures.find((figure) => figure.id === id)!;
const line = (figure: Figure, panel = 0) => figure.panels[panel] as LinePanel;
const violin = (figure: Figure) => figure.panels[0] as ViolinPanel;
const ys = (figure: Figure, series: number, panel = 0) => line(figure, panel).lines[series]!.points.map((point) => point.y);

describe("the overview", () => {
  const tasks = new Map<CampaignStep, TaskRow[]>([
    ["design_space_exploration", []],
    ["scene_generation", [task({ fec_id: "a", finished_at: "2026-10-26T09:30:00+00:00", total_runtime_s: 30 }), task({ fec_id: "a", finished_at: "2026-10-26T10:00:00+00:00", total_runtime_s: 50 }), task({ fec_id: "b", state: "dropped", total_runtime_s: 70 })]],
  ]);
  const input = { fecs, steps: STEPS.slice(0, 2), tasks, grouping: byVessels, startMs: START, endMs: START + 2 * 3_600_000, machineUse: null };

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
        { worker_node_id: "w2", name: "worker-node-2", machine: null, cpus: 8, memory_mb: 2, slots: {}, campaign_executions: 3, samples: [sample(3600, 0.25, 3)] },
      ],
    });
    const figures = overviewFigures({ ...input, machineUse });
    expect(ys(find(figures, "running_jobs_over_time"), 0)).toEqual([2, 4]);
    const cpu = find(figures, "cpu_over_time");
    expect(cpu.series.map((series) => series.name)).toEqual(["worker-node-1", "worker-node-2"]);
    expect(ys(cpu, 0)).toEqual([0.5, null]);
    expect(ys(cpu, 1)).toEqual([null, 0.25]);
  });

  it("leaves out a figure without any data", () => {
    const none = overviewFigures({ ...input, fecs: [], grouping: groupFecs([], encounters, "vessels"), tasks: new Map() });
    expect(none.map((figure) => figure.id)).not.toContain("task_time_by_step");
    expect(none.map((figure) => figure.id)).not.toContain("complete_tasks_by_step");
  });
});

describe("a generation step", () => {
  const tasks = [
    task({ fec_id: "a", step: "scene_generation", tries: 1, total_runtime_s: 10 }),
    task({ fec_id: "a", step: "scene_generation", tries: 3, total_runtime_s: 90 }),
    task({ fec_id: "b", step: "scene_generation", tries: 2, state: "dropped" }),
    task({ fec_id: "b", step: "scene_generation", tries: 1, state: "active" }),
  ];

  it("shows how many of the ended tasks completed, and on the first try", () => {
    const figure = find(generationFigures({ step: "scene_generation", tasks, grouping: byVessels }), "scene_generation_success");
    expect(ys(figure, 0)).toEqual([1, 0]);
    expect(ys(figure, 1)).toEqual([0.5, 0]);
    expect(line(figure).x).toMatchObject({ notes: ["n = 2", "n = 1"] });
  });

  it("shows the time of the complete tasks", () => {
    expect(violin(find(generationFigures({ step: "scene_generation", tasks, grouping: byVessels }), "scene_generation_task_time")).groups.map((group) => group.values)).toEqual([[10, 90], []]);
  });

  it("shows what was complete within a number of tries, if any task had a second one", () => {
    const figure = find(generationFigures({ step: "scene_generation", tasks, grouping: byVessels }), "scene_generation_tries");
    expect(line(figure).x).toMatchObject({ categories: ["1", "2", "3"] });
    expect(ys(figure, 0)).toEqual([0.5, 0.5, 1]);
    const firstTries = generationFigures({ step: "scene_generation", tasks: tasks.slice(0, 1), grouping: byVessels });
    expect(firstTries.map((entry) => entry.id)).toEqual(["scene_generation_success", "scene_generation_task_time"]);
  });

  it("counts a FEC for every encounter type it contains", () => {
    const figure = find(generationFigures({ step: "scene_generation", tasks, grouping: byEncounter }), "scene_generation_success");
    expect(line(figure).x).toMatchObject({ categories: ["HO", "CrS"], notes: ["n = 2", "n = 2"] });
  });

  it("has no figure before a task ended", () => {
    expect(generationFigures({ step: "scene_generation", tasks: [tasks[3]!], grouping: byVessels })).toEqual([]);
  });
});

describe("the simulation", () => {
  const verdict = (state: string, failed_rules: string[] = []) => ({ state, failed_rules });
  const tasks = [
    task({ fec_id: "a", step: "simulation", run_index: 0, verdict: verdict("failed", ["os - ts1: Rule 16: Early Action (os)", "ts1 - ts1: Rule 8(b): Course Change Persistence (ts1)"]) }),
    task({ fec_id: "a", step: "simulation", run_index: 1, verdict: verdict("failed", ["ts1 - ts1: Rule 8(b): Course Change Persistence (ts1)"]) }),
    task({ fec_id: "b", step: "simulation", run_index: 1, verdict: verdict("passed") }),
    task({ fec_id: "b", step: "simulation", run_index: 0, verdict: verdict("unmonitored") }),
  ];
  const runs = [
    { fecId: "a", runIndex: 0, wallS: 700, realTimeFactor: 2 },
    { fecId: "a", runIndex: 1, wallS: 18, realTimeFactor: 70 },
    { fecId: "b", runIndex: 1, wallS: 20, realTimeFactor: null },
  ];
  const figures = simulationFigures({ tasks, runs, runNames: ["Gazebo", "Kinematic"], grouping: byVessels });

  it("compares the wall time and the real-time factor of the runs of the config in each group", () => {
    const wall = find(figures, "simulation_wall_time");
    expect(wall.series).toEqual([
      { name: "Gazebo", slot: 0 },
      { name: "Kinematic", slot: 1 },
    ]);
    expect(violin(wall).groups).toEqual([
      { category: 0, series: 0, values: [700] },
      { category: 0, series: 1, values: [18] },
      { category: 1, series: 0, values: [] },
      { category: 1, series: 1, values: [20] },
    ]);
    // The runs of a group are counted under it only when each run of the config has as many
    expect(violin(wall).x.notes).toEqual(["n = 1", null]);
    expect(violin(find(figures, "simulation_real_time_factor")).groups.map((group) => group.values)).toEqual([[2], [70], [], []]);
  });

  it("shows the failed rules of the own ship and of the target ships per run of the config", () => {
    const figure = find(figures, "simulation_failed_rules");
    expect(violin(figure).x.categories).toEqual(["Gazebo", "Kinematic"]);
    expect(violin(figure).groups.map((group) => [...group.values])).toEqual([[1], [1], [0, 0], [1, 0]]);
  });

  it("shows the runs without a failed rule, of any vessel and of the own ship", () => {
    const figure = find(figures, "simulation_runs_without_failure");
    expect(figure.panels.map((panel) => panel.title)).toEqual(["Any vessel", "Own ship"]);
    expect(ys(figure, 0, 0)).toEqual([0, null]);
    expect(ys(figure, 1, 0)).toEqual([0, 1]);
    expect(ys(figure, 1, 1)).toEqual([1, 1]);
  });

  it("keeps the color of a run when only one of the config's has results, and names a run the config does not", () => {
    const only = simulationFigures({ tasks: [], runs: [runs[1]!], runNames: ["Gazebo", "Kinematic"], grouping: byVessels });
    expect(find(only, "simulation_wall_time").series).toEqual([{ name: "Kinematic", slot: 1 }]);
    const unnamed = simulationFigures({ tasks: [], runs: [runs[1]!], runNames: [], grouping: byVessels });
    expect(find(unnamed, "simulation_wall_time").series).toEqual([{ name: "Run 2", slot: 1 }]);
  });
});

describe("the rules", () => {
  const result = (fecId: string, runIndex: number, failures: [string, number][]): RuleResult => ({ fecId, runIndex, judged: new Set(), failures: new Map(failures), failedCount: failures.length });
  const RULE_8 = "Rule 8(b): Course Change Persistence";
  const RULE_16 = "Rule 16: Early Action";
  const results = [result("a", 0, [[RULE_16, 40], [RULE_8, 10]]), result("b", 0, [[RULE_16, 60]]), result("a", 1, []), result("b", 1, [[RULE_16, 20]])];
  const input = { step: "simulation" as const, results, runNames: ["Gazebo", "Kinematic"], subject: "all" as const, grouping: byVessels };
  const figures = ruleFigures(input);

  it("shows in how many runs each rule failed, by run of the config", () => {
    const figure = find(figures, "rules_simulation_all_failure_rate");
    expect(line(figure).x).toMatchObject({ categories: ["8(b): Course Change Persistence", "16: Early Action"] });
    expect(ys(figure, 0)).toEqual([0.5, 1]);
    expect(ys(figure, 1)).toEqual([0, 0.5]);
    expect(line(figure).y.domain).toEqual([0, 1]);
  });

  it("shows when each rule first failed", () => {
    expect(violin(find(figures, "rules_simulation_all_failure_time")).groups.map((group) => group.values)).toEqual([[10], [], [40, 60], [20]]);
  });

  it("shows the failed rules of a run by group, and how the failures come over the scenario", () => {
    expect(violin(find(figures, "rules_simulation_all_failed_count")).groups.map((group) => group.values)).toEqual([[2], [0], [1], [1]]);
    const over = ys(find(figures, "rules_simulation_all_failures_over_time"), 0);
    expect(over[0]).toBe(0);
    expect(over.at(-1)).toBe(1);
  });

  it("shows each rule by group in a panel of its own", () => {
    const figure = find(figures, "rules_simulation_all_failure_rate_by_group");
    expect(figure.panels.map((panel) => panel.title)).toEqual(["8(b): Course Change Persistence", "16: Early Action"]);
    expect(ys(figure, 0, 0)).toEqual([1, 0]);
    expect(ys(figure, 1, 1)).toEqual([0, 1]);
  });

  it("does not tell runs apart in a step before the simulation", () => {
    const scenes = ruleFigures({ ...input, step: "scene_generation", subject: "own_ship" });
    const figure = find(scenes, "rules_scene_generation_own_ship_failure_rate");
    expect(figure.series).toEqual([{ name: "Scene generation", slot: 0 }]);
    expect(ys(figure, 0)).toEqual([0.25, 0.75]);
    expect(figure.note).toContain("of the own ship");
  });

  it("names a rule by its number and title", () => {
    expect(shortRuleName(RULE_16)).toBe("16: Early Action");
    expect(shortRuleName("Suggestion: Pass Around")).toBe("Suggestion: Pass Around");
  });

  it("can be drawn at any width, every figure with an id of its own", () => {
    const all = [...figures, ...generationFigures({ step: "scene_generation", tasks: [task({ fec_id: "a" })], grouping: byEncounter })];
    expect(new Set(all.map((figure) => figure.id)).size).toBe(all.length);
    for (const figure of all) {
      for (const width of [260, 480, 720, 1400]) {
        const scene = layoutFigure(figure, width);
        expect(scene.height).toBeGreaterThan(0);
        expect(JSON.stringify(scene.shapes)).not.toContain("null");
      }
    }
  });
});

describe("what there is to say about the groups", () => {
  it("is nothing for the vessel counts", () => {
    expect(groupingNote(byVessels)).toBe("");
  });

  it("is the key to the encounter types and the FECs left out", () => {
    expect(groupingNote(byEncounter)).toBe("A FEC counts for every type it contains (HO: head-on; CrS: crossing, OS stands on). 1 FEC without known encounter types left out.");
  });
});

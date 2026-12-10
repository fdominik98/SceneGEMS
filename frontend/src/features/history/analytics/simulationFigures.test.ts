import { describe, expect, it } from "vitest";
import { simulationFigures } from "./simulationFigures";
import { byVessels, drawable, find, labels, scatter, task, violin, ys } from "../../../test/fixtures/figures";

describe("the simulation", () => {
  const verdict = (state: string, failed_rules: string[] = []) => ({ state, failed_rules });
  const tasks = [
    task({ fec_id: "a", step: "simulation", run_index: 0, verdict: verdict("failed", ["os - ts1: Rule 16: Early Action (os)", "ts1 - ts1: Rule 8(b): Course Change Persistence (ts1)"]) }),
    task({ fec_id: "a", step: "simulation", run_index: 1, verdict: verdict("failed", ["ts1 - ts1: Rule 8(b): Course Change Persistence (ts1)"]) }),
    task({ fec_id: "b", step: "simulation", run_index: 1, verdict: verdict("passed") }),
    task({ fec_id: "b", step: "simulation", run_index: 0, verdict: verdict("unmonitored") }),
  ];
  const runs = [
    { fecId: "a", runIndex: 0, wallS: 700, simulatedS: 1400, realTimeFactor: 2 },
    { fecId: "a", runIndex: 1, wallS: 18, simulatedS: 1260, realTimeFactor: 70 },
    { fecId: "b", runIndex: 1, wallS: 20, simulatedS: null, realTimeFactor: null },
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

  it("counts whose rules failed in the runs, a panel for each run of the config", () => {
    const figure = find(figures, "simulation_results");
    expect(figure.panels.map((panel) => panel.title)).toEqual(["Gazebo", "Kinematic"]);
    expect(figure.series.map((series) => series.name)).toEqual(["No failed rule", "Only target ships failed", "Own ship failed", "Not monitored"]);
    expect(labels(figure, 0)).toEqual({ "No failed rule": ["0", "0"], "Only target ships failed": ["0", "0"], "Own ship failed": ["1", "0"], "Not monitored": ["0", "1"] });
    expect(labels(figure, 1)).toEqual({ "No failed rule": ["0", "1"], "Only target ships failed": ["1", "0"], "Own ship failed": ["0", "0"], "Not monitored": ["0", "0"] });
    const one = find(simulationFigures({ tasks: [tasks[0]!], runs: [], runNames: ["Gazebo"], grouping: byVessels }), "simulation_results");
    expect(one.panels.map((panel) => panel.title)).toEqual([undefined]);
    expect(one.series.map((series) => series.name)).toEqual(["Own ship failed"]);
  });

  it("shows every run by its simulated time and its wall time, where both are known", () => {
    const figure = find(figures, "simulation_time_scatter");
    expect(scatter(figure).points).toEqual([
      { series: 0, x: 1400, y: 700, name: "a" },
      { series: 1, x: 1260, y: 18, name: "a" },
    ]);
  });

  it("puts the monitor results under one heading and the time of the runs under another", () => {
    expect(Object.fromEntries(figures.map((figure) => [figure.id, figure.section]))).toEqual({
      simulation_results: "Monitor results",
      simulation_wall_time: "Run time",
      simulation_real_time_factor: "Run time",
      simulation_time_scatter: "Run time",
      simulation_failed_rules: "Monitor results",
      simulation_runs_without_failure: "Monitor results",
    });
  });

  it("can be drawn", () => {
    expect(drawable(figures)).toBe(true);
  });
});

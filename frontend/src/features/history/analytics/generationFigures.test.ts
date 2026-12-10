import { describe, expect, it } from "vitest";
import { generationFigures } from "./generationFigures";
import { bar, byEncounter, byVessels, drawable, find, labels, line, task, violin, ys } from "../../../test/fixtures/figures";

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
    expect(firstTries.map((entry) => entry.id)).not.toContain("scene_generation_tries");
  });

  it("counts a FEC for every encounter type it contains", () => {
    const figure = find(generationFigures({ step: "scene_generation", tasks, grouping: byEncounter }), "scene_generation_success");
    expect(line(figure).x).toMatchObject({ categories: ["HO", "CrS"], notes: ["n = 2", "n = 2"] });
  });

  it("has no figure before a task ended", () => {
    expect(generationFigures({ step: "scene_generation", tasks: [tasks[3]!], grouping: byVessels })).toEqual([]);
  });

  it("counts how the ended tasks ended", () => {
    const figure = find(generationFigures({ step: "scene_generation", tasks, grouping: byVessels }), "scene_generation_outcomes");
    expect(bar(figure).x).toMatchObject({ categories: ["2 vessels", "3 vessels"] });
    expect(labels(figure)).toEqual({ Complete: ["2", "0"], Dropped: ["0", "1"] });
    expect(bar(figure).bars[0]!.points.map((point) => point.y)).toEqual([2, 0]);
    expect(bar(figure).ends).toEqual(["2", "1"]);
  });

  it("shows what was complete within a time, of all that ended", () => {
    const figure = find(generationFigures({ step: "scene_generation", tasks, grouping: byVessels }), "scene_generation_complete_within_time");
    expect(line(figure).x).toMatchObject({ kind: "value", log: true, domain: [10, 90] });
    const points = line(figure).lines[0]!.points;
    expect(points[0]).toMatchObject({ x: 10, y: 0.5, detail: "1 of 2" });
    expect(points.at(-2)!.y).toBe(0.5);
    expect(points.at(-1)).toMatchObject({ x: 90, y: 1 });
    expect(ys(figure, 1).every((y) => y === 0)).toBe(true);
    const one = generationFigures({ step: "scene_generation", tasks: tasks.slice(0, 1), grouping: byVessels });
    expect(ys(find(one, "scene_generation_complete_within_time"), 0)).toEqual([1]);
  });

  it("shows what the monitor found, if it looked", () => {
    const judged = [task({ fec_id: "a", verdict: { state: "passed", failed_rules: [] } }), task({ fec_id: "a", verdict: { state: "failed", failed_rules: ["x"] } }), task({ fec_id: "b", verdict: { state: "unmonitored", failed_rules: [] } })];
    const figure = find(generationFigures({ step: "scene_generation", tasks: judged, grouping: byVessels }), "scene_generation_monitor_results");
    expect(labels(figure)).toEqual({ "No failed rule": ["1", "0"], "Some rule failed": ["1", "0"], "Not monitored": ["0", "1"] });
    expect(bar(figure).x).toMatchObject({ notes: ["n = 2", "n = 1"] });
    const unjudged = generationFigures({ step: "scene_generation", tasks: tasks.map((entry) => ({ ...entry, verdict: null })), grouping: byVessels });
    expect(unjudged.map((entry) => entry.id)).not.toContain("scene_generation_monitor_results");
  });

  it("puts each figure under what it tells: how the tasks ended, what the monitor found, what they cost", () => {
    const judged = tasks.map((entry) => ({ ...entry, verdict: { state: "passed" as const, failed_rules: [] } }));
    const figures = generationFigures({ step: "trajectory_generation", tasks: judged.map((entry) => ({ ...entry, step: "trajectory_generation" as const })), grouping: byVessels });
    expect(Object.fromEntries(figures.map((figure) => [figure.id, figure.section]))).toEqual({
      trajectory_generation_outcomes: "Outcome of the tasks",
      trajectory_generation_success: "Outcome of the tasks",
      trajectory_generation_task_time: "Worker node time",
      trajectory_generation_complete_within_time: "Worker node time",
      trajectory_generation_tries: "Outcome of the tasks",
      trajectory_generation_monitor_results: "Monitor results",
    });
  });

  it("can be drawn", () => {
    expect(drawable(generationFigures({ step: "scene_generation", tasks, grouping: byEncounter }))).toBe(true);
  });
});

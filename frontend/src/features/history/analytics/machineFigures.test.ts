import { describe, expect, it } from "vitest";
import { machineUseSchema } from "../../../domain/cluster/historyApi";
import { drawable, line, words } from "../../../test/fixtures/figures";
import { runLengthS } from "../resourceModel";
import { exportScene } from "./exportFigure";
import type { Figure } from "./figureTypes";
import { cutPoints, machineFigures, runUnit, withBreaks, type MachineFigure } from "./machineFigures";
import { paperScene } from "./paperFigure";

function sample(t: number, fields: Record<string, unknown> = {}) {
  return { t, cpu_usage: 0.5, load: 0.25, memory_used_mb: 4096, memory_mb: 16384, free_disk_mb: 51200, slots: { simulation: 4 }, slots_in_use: { simulation: 3, scene_generation: 1 }, campaign_jobs: { simulation: 2.5 }, ...fields };
}

const node = (name: string, fields: Record<string, unknown>) => ({ worker_node_id: name, name, machine: null, cpus: 4, memory_mb: 16384, slots: { simulation: 4, scene_generation: 2 }, campaign_executions: 3, samples: [sample(0), sample(5), sample(10)], ...fields });

function machineUse(nodes: Record<string, unknown>[], end = "2026-12-02T10:00:40+00:00") {
  return machineUseSchema.parse({ start: "2026-12-02T10:00:00+00:00", end, live: false, bucket_s: 5, worker_nodes: nodes });
}

const whole = (use: ReturnType<typeof machineUse>) => ({ start: 0, end: runLengthS(use) });
const of = (figures: readonly MachineFigure[], measure: string) => figures.find((entry) => entry.measure === measure)!;
const points = (figure: Figure | null, panel = 0) => line(figure!, panel).lines[0]!.points.map(({ x, y }) => [x, y]);

const TWO = machineUse([node("worker-b", { campaign_executions: 0 }), node("worker-a", { machine: "lab-pc-1" })]);

describe("the figures of the machine use", () => {
  const figures = machineFigures(TWO, null, whole(TWO));

  it("are one per measure with a diagram per worker node, those that ran jobs first", () => {
    expect(figures.map(({ measure, figure }) => [measure, figure!.id])).toEqual([
      ["cpu", "machine_use_cpu"],
      ["load", "machine_use_load"],
      ["memory", "machine_use_memory"],
      ["disk", "machine_use_disk"],
      ["slots", "machine_use_slots"],
      ["entry_jobs", "machine_use_entry_jobs"],
    ]);
    for (const { figure, missing } of figures) {
      expect(figure!.panels.map((panel) => panel.title)).toEqual(["worker-a on lab-pc-1", "worker-b"]);
      expect(missing).toEqual([]);
    }
    expect(drawable(figures.map(({ figure }) => figure!))).toBe(true);
  });

  it("share one choice of the grid", () => {
    expect(new Set(figures.map(({ figure }) => figure!.gridKey))).toEqual(new Set(["machine_use"]));
  });

  it("have the values of the measure over the time of the run", () => {
    expect(points(of(figures, "cpu").figure)).toEqual([[0, 0.5], [5, 0.5], [10, 0.5]]);
    expect(points(of(figures, "memory").figure)[0]).toEqual([0, 4]);
    expect(points(of(figures, "disk").figure)[0]).toEqual([0, 50]);
    expect(points(of(figures, "slots").figure)[0]).toEqual([0, 4]);
    expect(line(of(figures, "cpu").figure!).x).toMatchObject({ kind: "value", label: "Time since the start (s)", format: "seconds", domain: [0, 40], exact: true });
    expect(line(of(figures, "memory").figure!).y).toMatchObject({ label: "Memory in use (GB)", domain: [0, 16] });
  });

  it("tell the worker nodes that ran none of the entry's jobs apart, on the page and in the files", () => {
    const { figure } = of(figures, "cpu");
    expect(figure!.series.map(({ name, neutral }) => [name, neutral])).toEqual([["Ran jobs of this entry", undefined], ["Ran none of this entry's jobs", 0]]);
    expect(figure!.panels.map((_, index) => line(figure!, index).lines[0]!.series)).toEqual([0, 1]);
    for (const scene of [exportScene(figure!), paperScene(figure!)]) {
      expect(words(scene)).toEqual(expect.arrayContaining(["Ran jobs of this entry", "Ran none of this entry's jobs", "worker-b"]));
    }
  });

  it("need no legend when every worker node ran jobs", () => {
    const { figure } = of(machineFigures(machineUse([node("worker-a", {}), node("worker-b", {})]), null, { start: 0, end: 40 }), "cpu");
    expect(figure!.series).toEqual([{ name: "CPU in use", slot: 0 }]);
    expect(words(exportScene(figure!)).filter((word) => word === "CPU in use")).toHaveLength(2);
  });

  it("can be of one job type, which only the measures per job type are", () => {
    const simulation = machineFigures(TWO, "simulation", whole(TWO));
    expect(simulation.map(({ figure }) => figure!.title)).toEqual(["CPU in use", "Load per CPU", "Memory in use", "Disk free", "Slots in use of Simulation", "This entry's jobs of Simulation"]);
    expect(of(simulation, "slots").figure).toMatchObject({ id: "machine_use_slots_simulation", gridKey: "machine_use" });
    expect(points(of(simulation, "slots").figure)[0]).toEqual([0, 3]);
    expect(line(of(simulation, "slots").figure!).y.label).toBe("Slots in use of Simulation");
  });

  it("show a stretch of the run, with the values at its ends", () => {
    const use = machineUse([node("worker-a", { samples: [sample(0, { load: 0 }), sample(5, { load: 1 }), sample(10, { load: 0 })] })]);
    const { figure } = of(machineFigures(use, null, { start: 2.5, end: 7.5 }), "load");
    expect(points(figure)).toEqual([[2.5, 0.5], [5, 1], [7.5, 0.5]]);
    expect(line(figure!).x).toMatchObject({ domain: [2.5, 7.5] });
  });

  it("have one value axis over any stretch", () => {
    const use = machineUse([node("worker-a", { samples: [sample(0, { load: 0 }), sample(5, { load: 4 }), sample(10, { load: 0 })] })]);
    const ends = [{ start: 0, end: 10 }, { start: 0, end: 1 }].map((window) => line(of(machineFigures(use, null, window), "load").figure!).y.domain);
    expect(ends).toEqual([[0, 4], [0, 4]]);
  });

  it("leave out the worker nodes that do not report a measure, and say why", () => {
    const use = machineUse([node("worker-a", {}), node("worker-b", { samples: [sample(0, { cpu_usage: null, slots_in_use: null })] }), node("worker-c", { samples: [] })]);
    const some = machineFigures(use, null, whole(use));
    expect(of(some, "cpu").figure!.panels.map((panel) => panel.title)).toEqual(["worker-a"]);
    expect(of(some, "cpu").missing).toEqual([
      { name: "worker-b", reason: "no CPU in use reported, as it runs an older release" },
      { name: "worker-c", reason: "no samples over this run, as it did not report while the entry ran" },
    ]);
    expect(of(some, "slots").missing[0]).toEqual({ name: "worker-b", reason: "no slots in use reported over this run" });
    expect(of(some, "load").missing.map(({ name }) => name)).toEqual(["worker-c"]);
  });

  it("are missing where no worker node reports the measure, and where the run has no length", () => {
    const older = machineUse([node("worker-a", { samples: [sample(0, { cpu_usage: null }), sample(5, { cpu_usage: null })] })]);
    const figuresOfOlder = machineFigures(older, null, whole(older));
    expect(of(figuresOfOlder, "cpu")).toMatchObject({ figure: null, missing: [{ name: "worker-a" }] });
    expect(of(figuresOfOlder, "load").figure).not.toBeNull();
    expect(machineFigures(TWO, null, { start: 0, end: 0 }).every(({ figure }) => figure === null)).toBe(true);
  });

  it("have their time in the unit that suits the length of the run", () => {
    const hours = machineUse([node("worker-a", { samples: [sample(0), sample(3600), sample(7200)] })], "2026-12-02T12:00:00+00:00");
    const { figure } = of(machineFigures(hours, null, whole(hours)), "cpu");
    expect(line(figure!).x).toMatchObject({ label: "Time since the start (h)", domain: [0, 2] });
    expect(points(figure).filter(([, y]) => y !== null).map(([x]) => x)).toEqual([0, 1, 2]);
    expect([40, 299, 300, 3599, 3600].map((length) => runUnit(length).sign)).toEqual(["s", "s", "min", "min", "h"]);
  });
});

describe("the points of a worker node", () => {
  it("break where it did not report for more than two buckets", () => {
    const reported = [0, 5, 15, 30].map((t) => ({ t, y: 1 }));
    expect(withBreaks(reported, 5)).toEqual([{ t: 0, y: 1 }, { t: 5, y: 1 }, { t: 15, y: 1 }, { t: 22.5, y: null }, { t: 30, y: 1 }]);
  });

  it("are cut at the ends of a stretch, also between two of them", () => {
    const all = [{ t: 0, y: 0 }, { t: 10, y: 10 }, { t: 20, y: null }, { t: 30, y: 30 }];
    expect(cutPoints(all, { start: 5, end: 25 })).toEqual([{ t: 5, y: 5 }, { t: 10, y: 10 }, { t: 20, y: null }, { t: 25, y: null }]);
    expect(cutPoints(all, { start: 2, end: 4 })).toEqual([{ t: 2, y: 2 }, { t: 4, y: 4 }]);
    expect(cutPoints(all, { start: 0, end: 30 })).toEqual(all);
    expect(cutPoints(all, { start: 40, end: 50 })).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { byVessels, drawable, find, line, violin } from "../../../test/fixtures/figures";
import { SECTIONS } from "./figureSections";
import type { LinePanel, ViolinPanel } from "./figureTypes";
import type { SceneVessel } from "./sceneVessels";
import { PLANNED_TRACKS, SIMULATED_TRACKS, trackFigures } from "./trackFigures";
import type { VesselTrack } from "./vesselTracks";

/** A track sampled every 10 s: its speed, its course change and, of a target ship, its distance to the own ship. */
function track(sourceId: string, start: Partial<SceneVessel>, samples: { speed: number[]; course?: number[]; distance?: number[] }, runIndex = 0): VesselTrack {
  const vessel: SceneVessel = { fecId: "a", sceneId: sourceId, name: `${sourceId}, ts1`, ownShip: false, type: "UnspecifiedVesselType", steering: null, length: 100, breadth: 20, draft: 5, massT: 2000, speed: samples.speed[0]!, relative: null, ...start };
  return {
    start: vessel,
    sourceId,
    runIndex,
    times: samples.speed.map((_, at) => at * 10),
    speed: samples.speed,
    speedChange: samples.speed.map((speed) => speed - samples.speed[0]!),
    courseChange: samples.course ?? samples.speed.map(() => 0),
    distance: samples.distance ?? [],
  };
}

/** Two plans of FEC a (2 vessels) and one of FEC b (3 vessels): the own ships slow down and turn, the target ships close in. */
const tracks = [
  track("1", { ownShip: true }, { speed: [5, 4, 3, 3], course: [0, 30, 30, 0] }),
  track("1", {}, { speed: [10, 10, 10, 10], distance: [1000, 800, 600, 900] }),
  track("2", { ownShip: true }, { speed: [6, 6, 5, 5], course: [0, 10, 10, 10] }),
  track("2", {}, { speed: [8, 8, 8, 8], distance: [2000, 1500, 1000, 500] }),
  track("3", { ownShip: true, fecId: "b" }, { speed: [7, 7], course: [0, -20] }),
  track("3", { fecId: "b" }, { speed: [9, 9], distance: [3000, 2500] }),
];

const valuesOf = (panel: ViolinPanel) => panel.groups.map((group) => [group.category, group.series, group.values]);
const at = (panel: LinePanel, series: number, x: number) => panel.lines[series]!.points.find((point) => point.x === x);

describe("the motion of the vessels of planned trajectories", () => {
  const figures = trackFigures({ tracks, grouping: byVessels, of: PLANNED_TRACKS, runs: [{ index: 0, name: "Planned" }] });

  it("is in two sections: the motion through time, and the approach to the own ship", () => {
    expect(figures.map((figure) => [figure.id, figure.section])).toEqual([
      ["trajectory_speed_change_over_time", SECTIONS.motion],
      ["trajectory_course_change_over_time", SECTIONS.motion],
      ["trajectory_speed_change", SECTIONS.motion],
      ["trajectory_course_change", SECTIONS.motion],
      ["trajectory_length", SECTIONS.motion],
      ["trajectory_distance_over_time", SECTIONS.approach],
      ["trajectory_closest_distance", SECTIONS.approach],
      ["trajectory_closest_distance_time", SECTIONS.approach],
    ]);
    expect(drawable(figures)).toBe(true);
  });

  it("draws the median of the vessels through time with the middle half of them as a band, up to when nine in ten plans ended", () => {
    const panel = line(find(figures, "trajectory_speed_change_over_time"));
    // The plans last 30, 30 and 10 s: the time axis ends at their 90th percentile
    expect(panel.x).toMatchObject({ kind: "value", label: "Time since the start (s)", domain: [0, 30] });
    expect(panel.lines.map((of) => of.series)).toEqual([0, 1]);
    expect(at(panel, 0, 0)).toMatchObject({ y: 0, detail: "3 vessels, middle half 0 to 0" });
    // At 10 s the own ships are 1 slower, as fast and as fast: the median is as fast
    expect(at(panel, 0, 10)).toMatchObject({ y: 0, detail: "3 vessels, middle half -0.5 to 0" });
    // From 20 s on, the two plans still under way
    expect(at(panel, 0, 30)).toMatchObject({ y: -1.5, detail: "2 vessels, middle half -1.75 to -1.25" });
    expect(panel.bands![0]!.points.find((point) => point.x === 30)).toEqual({ x: 30, low: -1.75, high: -1.25 });
    expect(find(figures, "trajectory_speed_change_over_time").panels).toHaveLength(1);
    expect(panel.title).toBeUndefined();
  });

  it("tells a turn to starboard from one to port", () => {
    const panel = line(find(figures, "trajectory_course_change_over_time"));
    expect(at(panel, 0, 10)?.y).toBe(10);
    expect(panel.y.label).toBe("Course change (deg)");
  });

  it("shows the target ships' distance to the own ship through time by group of FECs, on a log axis", () => {
    const figure = find(figures, "trajectory_distance_over_time");
    expect(figure.series.map((of) => of.name)).toEqual(["2 vessels", "3 vessels"]);
    const panel = line(figure);
    expect(panel.y.log).toBe(true);
    expect(at(panel, 0, 0)).toMatchObject({ y: 1500 });
    expect(at(panel, 1, 10)).toMatchObject({ y: 2500, detail: "1 vessel" });
    // Plan 3 ended at 10 s: the band breaks with the line
    expect(at(panel, 1, 20)?.y).toBeNull();
    expect(panel.bands![1]!.points.find((point) => point.x === 20)?.low).toBeNaN();
  });

  it("compares what each vessel's track comes to by group of FECs, the own ships beside the target ships", () => {
    expect(valuesOf(violin(find(figures, "trajectory_speed_change")))).toEqual([
      [0, 0, [2, 1]],
      [0, 1, [0, 0]],
      [1, 0, [0]],
      [1, 1, [0]],
    ]);
    expect(valuesOf(violin(find(figures, "trajectory_course_change")))[0]).toEqual([0, 0, [30, 10]]);
    const closest = violin(find(figures, "trajectory_closest_distance"));
    expect(valuesOf(closest)).toEqual([
      [0, 0, [600, 500]],
      [1, 0, [2500]],
    ]);
    expect(closest.x.notes).toEqual(["2 planned trajectories", "1 planned trajectory"]);
    expect(valuesOf(violin(find(figures, "trajectory_closest_distance_time")))).toEqual([
      [0, 0, [20, 30]],
      [1, 0, [10]],
    ]);
  });

  it("counts the length of each plan once", () => {
    const figure = find(figures, "trajectory_length");
    expect(figure.series.map((of) => of.name)).toEqual(["Planned trajectories"]);
    expect(valuesOf(violin(figure))).toEqual([
      [0, 0, [30, 30]],
      [1, 0, [10]],
    ]);
    expect(violin(figure).x.notes).toEqual(["n = 2", "n = 1"]);
  });

  it("leaves out what nothing was read of", () => {
    expect(trackFigures({ tracks: [], grouping: byVessels, of: PLANNED_TRACKS, runs: [{ index: 0, name: "Planned" }] })).toEqual([]);
  });
});

describe("the motion of the vessels of simulated runs", () => {
  const runs = [
    { index: 0, name: "Gazebo" },
    { index: 1, name: "Kinematic" },
  ];
  const simulated = [...tracks.slice(0, 2), ...tracks.slice(0, 2).map((of) => ({ ...of, sourceId: "run 2", runIndex: 1, speedChange: of.speedChange.map(() => 0) }))];
  const figures = trackFigures({ tracks: simulated, grouping: byVessels, of: SIMULATED_TRACKS, runs });

  it("has a panel of each run under its name, the whole width wide", () => {
    const figure = find(figures, "simulation_speed_change_over_time");
    expect(figure.panels.map((panel) => panel.title)).toEqual(["Gazebo", "Kinematic"]);
    expect(figure.wide).toBe(true);
    expect(at(line(figure, 1), 0, 30)?.y).toBe(0);
    expect(find(figures, "simulation_closest_distance").panels.map((panel) => panel.title)).toEqual(["Gazebo", "Kinematic"]);
    expect(drawable(figures)).toBe(true);
  });

  it("compares the lengths of the runs of each run of the config", () => {
    const figure = find(figures, "simulation_length");
    expect(figure.series.map((of) => of.name)).toEqual(["Gazebo", "Kinematic"]);
    expect(valuesOf(violin(figure))[0]).toEqual([0, 0, [30]]);
  });
});

import { describe, expect, it } from "vitest";
import { SECTIONS } from "./figureSections";
import { PLANNED, SIMULATED, vesselFigures } from "./vesselFigures";
import type { RelativeState, SceneVessel } from "./sceneVessels";
import { bar, byEncounter, byVessels, drawable, find, labels, scatter, violin } from "../../../test/fixtures/figures";
import type { ViolinPanel } from "./figureTypes";

function vessel(overrides: Partial<SceneVessel>): SceneVessel {
  return { fecId: "a", sceneId: "1", name: "a, 1, ts1", ownShip: false, type: "UnspecifiedVesselType", steering: null, length: 100, breadth: 20, draft: 5, massT: 2000, speed: 10, relative: null, ...overrides };
}

const relative = (overrides: Partial<RelativeState>): RelativeState => ({ distance: 5000, bearing: 0, course: 180, dcpa: 100, tcpa: 300, ...overrides });

const vessels = [
  vessel({ sceneId: "1", ownShip: true, type: "OSPassengerShip", length: 30, speed: 4, massT: 346 }),
  vessel({ sceneId: "1", speed: 12, relative: relative({ bearing: 5, course: 179 }) }),
  vessel({ sceneId: "2", ownShip: true, type: "OSPassengerShip", length: 30, speed: 6, massT: 346 }),
  vessel({ sceneId: "2", speed: 20, length: 0, draft: null, relative: relative({ bearing: 359.9, course: 90, tcpa: -40, dcpa: 5000 }) }),
  vessel({ fecId: "b", sceneId: "3", ownShip: true, type: "OSPassengerShip", length: 30, speed: 5, massT: 346 }),
  vessel({ fecId: "b", sceneId: "3", speed: 8, relative: relative({ bearing: 100, distance: 3000, tcpa: null }) }),
  vessel({ fecId: "b", sceneId: "3", speed: 9, type: "CargoShip", relative: relative({ bearing: 200 }) }),
];

const valuesOf = (panel: ViolinPanel) => panel.groups.map((group) => [group.category, group.series, group.values]);

describe("the vessels of the generated scenes", () => {
  const figures = vesselFigures({ vessels, grouping: byVessels });

  it("has the figures of the vessels under one heading, and those of where the target ships are under another", () => {
    expect(figures.map((figure) => [figure.id, figure.section])).toEqual([
      ["scene_vessel_speed", SECTIONS.vessels],
      ["scene_vessel_dimensions", SECTIONS.vessels],
      ["scene_vessel_mass", SECTIONS.vessels],
      ["scene_vessel_speed_against_length", SECTIONS.vessels],
      ["scene_vessel_types", SECTIONS.vessels],
      ["scene_target_distance", SECTIONS.encounter],
      ["scene_target_closest_approach", SECTIONS.encounter],
      ["scene_target_bearing_and_course", SECTIONS.encounter],
    ]);
  });

  it("are drawn of the vessels of planned trajectories and simulated runs under names of their own", () => {
    const planned = vesselFigures({ vessels, grouping: byVessels, of: PLANNED });
    expect(planned.map((figure) => figure.id)).toEqual(figures.map((figure) => figure.id.replace(/^scene_/, "trajectory_")));
    expect(find(planned, "trajectory_vessel_speed").note).toMatch(/at the start of its planned trajectory/);
    expect(violin(find(planned, "trajectory_vessel_speed")).x.notes).toEqual(["2 trajectories", "1 trajectory"]);
    const simulated = vesselFigures({ vessels, grouping: byVessels, of: SIMULATED });
    expect(find(simulated, "simulation_vessel_types").note).toBe("How many vessels of each type the trajectories have, the own ships and the target ships.");
    expect(drawable(simulated)).toBe(true);
  });

  it("shows the speeds of the own ships beside those of the target ships, by group, with how many scenes each group has", () => {
    const panel = violin(find(figures, "scene_vessel_speed"));
    expect(panel.x).toMatchObject({ categories: ["2", "3"], notes: ["2 scenes", "1 scene"] });
    expect(valuesOf(panel)).toEqual([
      [0, 0, [4, 6]],
      [0, 1, [12, 20]],
      [1, 0, [5]],
      [1, 1, [8, 9]],
    ]);
    expect(find(figures, "scene_vessel_speed").series.map((entry) => entry.name)).toEqual(["Own ship", "Target ships"]);
  });

  it("leaves a size the scene does not tell off the log axes", () => {
    const figure = find(figures, "scene_vessel_dimensions");
    expect(figure.panels.map((panel) => panel.title)).toEqual(["Length", "Breadth", "Draft"]);
    const [length, , draft] = figure.panels as ViolinPanel[];
    expect(length!.y.log).toBe(true);
    expect(valuesOf(length!)[1]).toEqual([0, 1, [100]]);
    expect(valuesOf(draft!)[1]).toEqual([0, 1, [5]]);
    expect(valuesOf(violin(find(figures, "scene_vessel_mass")))[0]).toEqual([0, 0, [346, 346]]);
    expect(scatter(find(figures, "scene_vessel_speed_against_length")).points).toHaveLength(6);
  });

  it("counts the vessels of each type, the most first and a tie by name", () => {
    const figure = find(figures, "scene_vessel_types");
    expect(bar(figure).x).toMatchObject({ categories: ["OSPassengerShip", "UnspecifiedVesselType", "CargoShip"] });
    expect(labels(figure)).toEqual({ "Own ship": ["3", "0", "0"], "Target ships": ["0", "3", "1"] });
    expect(bar(figure).ends).toEqual(["3", "3", "1"]);
  });

  it("shows the steering only when the vessels turn in more than one way", () => {
    expect(figures.map((figure) => figure.id)).not.toContain("scene_vessel_steering");
    const steered = vesselFigures({ vessels: [vessel({ steering: "rudder" }), vessel({ steering: "vectored_thrust" }), vessel({})], grouping: byVessels });
    expect(bar(find(steered, "scene_vessel_steering")).x).toMatchObject({ categories: ["not told", "rudder", "vectored thrust"] });
  });

  it("shows where the target ships are and where they head against the own ship", () => {
    expect(valuesOf(violin(find(figures, "scene_target_distance")))).toEqual([
      [0, 0, [5000, 5000]],
      [1, 0, [3000, 5000]],
    ]);
    const approach = find(figures, "scene_target_closest_approach").panels as ViolinPanel[];
    expect(valuesOf(approach[0]!)[0]).toEqual([0, 0, [100, 5000]]);
    expect(valuesOf(approach[1]!)).toEqual([
      [0, 0, [300, -40]],
      [1, 0, [300]],
    ]);
    const angles = find(figures, "scene_target_bearing_and_course");
    const bearing = bar(angles, 0).bars[0]!.points;
    expect(bearing).toHaveLength(24);
    expect(bearing.flatMap((point) => ((point.y ?? 0) > 0 ? [[point.x, point.y]] : []))).toEqual([
      [0, 1],
      [90, 1],
      [195, 1],
      [345, 1],
    ]);
    expect(bar(angles, 1).bars[0]!.points.flatMap((point) => ((point.y ?? 0) > 0 ? [[point.x, point.y]] : []))).toEqual([
      [90, 1],
      [165, 1],
      [180, 2],
    ]);
  });

  it("has no figure of the target ships without an own ship to see them from", () => {
    const alone = vesselFigures({ vessels: vessels.filter((entry) => !entry.ownShip).map((entry) => ({ ...entry, relative: null })), grouping: byVessels });
    expect(alone.map((figure) => figure.id)).not.toContain("scene_target_distance");
    expect(alone.map((figure) => figure.id)).not.toContain("scene_target_bearing_and_course");
    expect(alone.map((figure) => figure.id)).toContain("scene_vessel_speed");
  });

  it("has no figure before a scene was read", () => {
    expect(vesselFigures({ vessels: [], grouping: byVessels })).toEqual([]);
  });

  it("can draw every figure", () => {
    expect(drawable(figures)).toBe(true);
    expect(drawable(vesselFigures({ vessels, grouping: byEncounter }))).toBe(true);
  });
});

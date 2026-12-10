import { describe, expect, it } from "vitest";
import { closestApproach, firstOfEachScene, largestCourseChange, largestSpeedChange, trackDocument, trackLength, valueAt, vesselTracks, type TrackDocument, type VesselTrack } from "./vesselTracks";

const NORTH = Math.PI / 2;
const OWN = { id: 0, type: "OSPassengerShip", length: 30, breadth: 10, draft: 2, mass: 346000, safety_radius: 120, _is_os: true, is_vessel: true };
const TARGET = { id: 1, type: "UnspecifiedVesselType", length: 150, breadth: 25, draft: 9, mass: 5e7, safety_radius: 600, _is_os: false, is_vessel: true };
const BUOY = { id: 2, type: "Buoy", length: 1, breadth: 1, safety_radius: 1, _is_os: false, is_vessel: false };

/** A scene of the own ship heading north and a target ship coming head-on from the north, and a buoy. */
function scene(own: { y: number; speed: number; heading?: number }, target: { y: number; speed?: number; heading?: number } | null) {
  return {
    _data: [
      [OWN, { x: 0, y: own.y, speed: own.speed, heading: own.heading ?? NORTH }],
      ...(target ? [[TARGET, { x: 0, y: target.y, speed: target.speed ?? 10, heading: target.heading ?? -NORTH }]] : []),
      [BUOY, { x: 50, y: 50, speed: 0, heading: 0 }],
    ],
  };
}

/** Four scenes 10 s apart: the own ship turns 30 degrees to starboard and slows, the target ship is gone from the last. */
const PLAN = {
  trajectories: {
    time_step: 10,
    scene_list: [
      scene({ y: 0, speed: 5 }, { y: 1000 }),
      scene({ y: 50, speed: 4, heading: NORTH - Math.PI / 6 }, { y: 900 }),
      scene({ y: 90, speed: 3, heading: NORTH - Math.PI / 6 }, { y: 800 }),
      scene({ y: 120, speed: 6, heading: NORTH + Math.PI / 12 }, null),
    ],
  },
  // The monitor's frames are not read
  monitor_frames: "not a series",
};

const source = { sourceId: "task:4", fecId: "a", sceneId: "4", label: "a, 1 / 1", runIndex: 0 };

function read(document: unknown = PLAN): TrackDocument {
  const tracks = trackDocument(document);
  expect(tracks).not.toBeNull();
  return tracks!;
}

describe("the tracks of the vessels of a plan or a state log", () => {
  it("are read scene by scene, the other actors left out", () => {
    const document = read();
    expect(document.times).toEqual([0, 10, 20, 30]);
    expect(Object.keys(document.samples)).toEqual(["0", "1"]);
    const own = document.samples["0"]!;
    expect(own.speed).toEqual([5, 4, 3, 6]);
    expect(own.speedChange).toEqual([0, -1, -2, 1]);
    // To starboard above zero, to port below
    expect(own.courseChange.map((change) => Math.round(change))).toEqual([0, 30, 30, -15]);
    expect(own.distance).toEqual([]);
  });

  it("measure a target ship's distance to the own ship in each scene, and nothing where it is not seen", () => {
    const target = read().samples["1"]!;
    expect(target.distance.slice(0, 3)).toEqual([1000, 850, 710]);
    expect(target.distance[3]).toBeNaN();
    expect(target.speed[3]).toBeNaN();
  });

  it("read the trajectories alone as well, and nothing of a document without scenes", () => {
    expect(read(PLAN.trajectories).times).toEqual([0, 10, 20, 30]);
    expect(trackDocument({ trajectories: { scene_list: [] } })).toBeNull();
    expect(trackDocument("text")).toBeNull();
  });

  it("start each vessel as a vessel of a scene, of the task or run they are read for", () => {
    const tracks = vesselTracks(read(), source);
    expect(tracks.map((track) => track.start.name)).toEqual(["a, 1 / 1, os", "a, 1 / 1, ts1"]);
    expect(tracks[0]).toMatchObject({ sourceId: "task:4", runIndex: 0, start: { fecId: "a", sceneId: "4", ownShip: true, speed: 5, relative: null } });
    expect(tracks[1]!.start.relative).toMatchObject({ distance: 1000, bearing: 0 });
  });

  it("come to the most they changed, and the closest a target ship came", () => {
    const [own, target] = vesselTracks(read(), source) as [VesselTrack, VesselTrack];
    expect(largestSpeedChange(own)).toBe(2);
    expect(largestCourseChange(own)).toBeCloseTo(30);
    expect(closestApproach(own)).toBeNull();
    expect(closestApproach(target)).toEqual({ distance: 710, time: 20 });
    expect(trackLength(target)).toBe(30);
  });

  it("count a scene several runs simulated once, as the first run read of it", () => {
    const document = read();
    const tracks = [
      ...vesselTracks(document, { ...source, sourceId: "run:1", sceneId: "plan-1", runIndex: 0 }),
      ...vesselTracks(document, { ...source, sourceId: "run:2", sceneId: "plan-1", runIndex: 1 }),
      ...vesselTracks(document, { ...source, sourceId: "run:3", sceneId: "plan-2", runIndex: 1 }),
    ];
    expect(firstOfEachScene(tracks).map((track) => track.sourceId)).toEqual(["run:1", "run:1", "run:3", "run:3"]);
  });
});

describe("the value of a track at a time", () => {
  const times = [0, 10, 20];
  it("is that of the last scene at or before it", () => {
    expect(valueAt(times, [1, 2, 3], 0)).toBe(1);
    expect(valueAt(times, [1, 2, 3], 9.9)).toBe(1);
    expect(valueAt(times, [1, 2, 3], 10)).toBe(2);
    expect(valueAt(times, [1, 2, 3], 20)).toBe(3);
  });

  it("is none past the end, before the start, and where the vessel is not seen", () => {
    expect(valueAt(times, [1, 2, 3], 20.1)).toBeNull();
    expect(valueAt(times, [1, 2, 3], -1)).toBeNull();
    expect(valueAt(times, [1, Number.NaN, 3], 15)).toBeNull();
    expect(valueAt(times, [], 5)).toBeNull();
    expect(valueAt([], [], 0)).toBeNull();
  });
});

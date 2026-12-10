import { describe, expect, it } from "vitest";
import type { ActorStaticInfo } from "../../../domain/simulation/types";
import { relativeState, sceneVessels } from "./sceneVessels";

const NORTH = Math.PI / 2;
const own = { x: 0, y: 0, speed: 5, heading: NORTH };

describe("a target ship against the own ship", () => {
  it("is head-on dead ahead, and meets the own ship", () => {
    const state = relativeState(own, { x: 0, y: 1000, speed: 5, heading: -NORTH });
    expect(state.distance).toBeCloseTo(1000);
    expect(state.bearing).toBeCloseTo(0);
    expect(state.course).toBeCloseTo(180);
    expect(state.tcpa).toBeCloseTo(100);
    expect(state.dcpa).toBeCloseTo(0);
  });

  it("is seen clockwise from the bow, and heads clockwise from the own ship's course", () => {
    const crossing = relativeState(own, { x: 1000, y: 0, speed: 5, heading: Math.PI });
    expect(crossing.bearing).toBeCloseTo(90);
    expect(crossing.course).toBeCloseTo(270);
    expect(crossing.tcpa).toBeCloseTo(100);
    expect(crossing.dcpa).toBeCloseTo(Math.hypot(500, 500));
    expect(relativeState(own, { x: -1000, y: 0, speed: 0, heading: 0 }).bearing).toBeCloseTo(270);
  });

  it("has its closest point behind it when it moves away: the distance at the start", () => {
    const astern = relativeState(own, { x: 0, y: -1000, speed: 5, heading: -NORTH });
    expect(astern.bearing).toBeCloseTo(180);
    expect(astern.tcpa).toBeCloseTo(-100);
    expect(astern.dcpa).toBeCloseTo(1000);
  });

  it("keeps its distance on the own ship's course and speed", () => {
    const alongside = relativeState(own, { x: 300, y: 400, speed: 5, heading: NORTH });
    expect(alongside.tcpa).toBeNull();
    expect(alongside.dcpa).toBeCloseTo(500);
    expect(alongside.course).toBeCloseTo(0);
  });
});

function actor(overrides: Partial<ActorStaticInfo>): ActorStaticInfo {
  return { id: "0", name: "os", isVessel: true, isOwnShip: false, type: "UnspecifiedVesselType", length: 100, breadth: 20, safetyRadius: 50, ...overrides };
}

describe("the vessels of a scene", () => {
  const scene = {
    actors: [
      actor({ id: "0", name: "os", isOwnShip: true, type: "OSPassengerShip", length: 30, breadth: 10, draft: 2, mass: 346000, steeringType: "rudder" }),
      actor({ id: "1", name: "ts1", draft: 9.5 }),
      actor({ id: "2", name: "buoy", isVessel: false }),
      actor({ id: "3", name: "ts2" }),
    ],
    statesByActorId: {
      "0": own,
      "1": { x: 0, y: 1000, speed: 5, heading: -NORTH },
      "2": { x: 10, y: 10, speed: 0, heading: 0 },
    },
  };

  it("has the vessels with a state, their kinds and sizes, mass in tonnes", () => {
    const vessels = sceneVessels("a", "7", "fec0, 1", scene);
    expect(vessels.map((vessel) => vessel.name)).toEqual(["fec0, 1, os", "fec0, 1, ts1"]);
    expect(vessels[0]).toMatchObject({ fecId: "a", sceneId: "7", ownShip: true, type: "OSPassengerShip", steering: "rudder", length: 30, breadth: 10, draft: 2, massT: 346, speed: 5, relative: null });
    expect(vessels[1]).toMatchObject({ ownShip: false, steering: null, draft: 9.5, massT: null });
    expect(vessels[1]!.relative).toMatchObject({ distance: 1000, tcpa: 100 });
  });

  it("has no state against the own ship in a scene without one", () => {
    const vessels = sceneVessels("a", "7", "fec0, 1", { actors: scene.actors.slice(1), statesByActorId: scene.statesByActorId });
    expect(vessels.map((vessel) => vessel.relative)).toEqual([null]);
  });
});

import type { ActorKinematicState, ActorStaticInfo, SimulationFrame } from "../../../domain/simulation/types";

/** The vessels of the scenes, planned trajectories and runs as the figures of the steps compare them: kind, size and state at the start. */

/** A target ship as the own ship sees it at the start of the scene, on the courses and speeds both hold then. */
export interface RelativeState {
  /** Metres between the two. */
  distance: number;
  /** Where it is seen from the own ship: degrees clockwise from the own ship's bow, 0 to 360. */
  bearing: number;
  /** Its course against the own ship's: degrees clockwise, 0 to 360 (180 is head-on). */
  course: number;
  /** The distance at the closest point of approach in metres, now when the closest point is behind them. */
  dcpa: number;
  /** Seconds to the closest point of approach, negative when it is behind them; null when they keep their distance. */
  tcpa: number | null;
}

export interface SceneVessel {
  fecId: string;
  /** The task of the scene, which tells the scenes apart. */
  sceneId: string;
  /** Names the vessel in a tooltip: its scene and its own name ("fec0, 1, ts1"). */
  name: string;
  ownShip: boolean;
  type: string;
  /** How it turns ("rudder", "skid", "vectored_thrust"); null in a scene from before the field. */
  steering: string | null;
  /** Metres; zero when the scene does not say. */
  length: number;
  breadth: number;
  draft: number | null;
  /** Tonnes. */
  massT: number | null;
  /** Metres per second at the start. */
  speed: number;
  /** Of a target ship; null for the own ship, and in a scene without one. */
  relative: RelativeState | null;
}

const DEGREES_PER_RADIAN = 180 / Math.PI;
/** Below this relative speed (m/s) two vessels keep their distance. */
const STILL = 1e-6;

/** An angle in degrees from 0 to 360. */
function degrees(radians: number): number {
  const value = (radians * DEGREES_PER_RADIAN) % 360;
  return value < 0 ? value + 360 : value;
}

/**
 * A vessel's state against the own ship's. Headings are in radians counterclockwise from the x axis, so a clockwise
 * angle (to starboard) is the own ship's heading minus the other's. The closest approach is the backend's
 * (`GeometricProperties.tcpa` and `dcpa`): the relative position p and velocity v of the other vessel give
 * TCPA = -p.v / |v|^2 and DCPA = |p + v max(0, TCPA)|.
 */
export function relativeState(own: ActorKinematicState, other: ActorKinematicState): RelativeState {
  const px = other.x - own.x;
  const py = other.y - own.y;
  const vx = other.speed * Math.cos(other.heading) - own.speed * Math.cos(own.heading);
  const vy = other.speed * Math.sin(other.heading) - own.speed * Math.sin(own.heading);
  const distance = Math.hypot(px, py);
  const squared = vx * vx + vy * vy;
  const tcpa = squared > STILL * STILL ? -(px * vx + py * vy) / squared : null;
  const at = Math.max(0, tcpa ?? 0);
  return {
    distance,
    bearing: distance > 0 ? degrees(own.heading - Math.atan2(py, px)) : 0,
    course: degrees(own.heading - other.heading),
    dcpa: Math.hypot(px + vx * at, py + vy * at),
    tcpa,
  };
}

/** A vessel of a scene in its state there, and a target ship's against the own ship's when the scene has one. */
export function sceneVessel(fecId: string, sceneId: string, label: string, actor: ActorStaticInfo, state: ActorKinematicState, ownState: ActorKinematicState | undefined): SceneVessel {
  return {
    fecId,
    sceneId,
    name: `${label}, ${actor.name}`,
    ownShip: actor.isOwnShip,
    type: actor.type,
    steering: actor.steeringType ?? null,
    length: actor.length,
    breadth: actor.breadth,
    draft: actor.draft ?? null,
    massT: actor.mass === undefined ? null : actor.mass / 1000,
    speed: state.speed,
    relative: !actor.isOwnShip && ownState ? relativeState(ownState, state) : null,
  };
}

/** The vessels of a scene, the other actors left out. */
export function sceneVessels(fecId: string, sceneId: string, label: string, scene: Pick<SimulationFrame, "actors" | "statesByActorId">): SceneVessel[] {
  const vessels = scene.actors.filter((actor) => actor.isVessel);
  const own = vessels.find((actor) => actor.isOwnShip);
  const ownState = own ? scene.statesByActorId[own.id] : undefined;
  return vessels.flatMap((actor): SceneVessel[] => {
    const state = scene.statesByActorId[actor.id];
    return state ? [sceneVessel(fecId, sceneId, label, actor, state, ownState)] : [];
  });
}

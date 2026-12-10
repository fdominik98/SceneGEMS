import { buildFramesFromTrajectoryData } from "../../../domain/sceneGeneration/parseEvaluationDataFile";
import type { SimulationFrame } from "../../../domain/simulation/types";
import { sceneVessel, type SceneVessel } from "./sceneVessels";

/** The vessels of planned trajectories and of simulated runs, scene by scene: what the figures of their motion are made of. */

const DEGREES_PER_RADIAN = 180 / Math.PI;

/** What a vessel does over a trajectory, one value per scene; NaN where a scene does not have the vessel. */
export interface VesselSamples {
  /** Metres per second. */
  speed: number[];
  /** Metres per second faster than at the start, negative when slower. */
  speedChange: number[];
  /** Degrees the vessel turned since the start, to starboard positive, from -180 to 180. */
  courseChange: number[];
  /** Of a target ship, metres to the own ship in the same scene; empty for the own ship and without one. */
  distance: number[];
}

/** What a trajectory document tells of its vessels, before it is known which task or run it is of. */
export interface TrackDocument {
  /** The first scene: the vessels' kinds, sizes and states at the start. */
  first: Pick<SimulationFrame, "actors" | "statesByActorId">;
  /** Seconds since the first scene, of every scene. */
  times: number[];
  /** By actor id. */
  samples: Record<string, VesselSamples>;
}

export interface VesselTrack extends VesselSamples {
  /** The vessel as it starts: its kind, size and state, and against the own ship. */
  start: SceneVessel;
  /** The document the track was read from, which tells the tracks of one run or plan apart. */
  sourceId: string;
  /** The run of the config a simulated track is of; 0 for planned trajectories. */
  runIndex: number;
  times: number[];
}

/** An angle in degrees from -180 to 180. */
function signedDegrees(radians: number): number {
  return ((((radians * DEGREES_PER_RADIAN) % 360) + 540) % 360) - 180;
}

/** The tracks of the vessels of a series of scenes, the other actors left out; null without a scene. */
export function tracksOfFrames(frames: readonly SimulationFrame[]): TrackDocument | null {
  const first = frames[0];
  if (!first) {
    return null;
  }
  const vessels = first.actors.filter((actor) => actor.isVessel);
  const own = vessels.find((actor) => actor.isOwnShip);
  const samples: Record<string, VesselSamples> = {};
  for (const actor of vessels) {
    const initial = first.statesByActorId[actor.id];
    const of: VesselSamples = { speed: [], speedChange: [], courseChange: [], distance: [] };
    for (const frame of frames) {
      const state = frame.statesByActorId[actor.id];
      of.speed.push(state ? state.speed : Number.NaN);
      of.speedChange.push(state && initial ? state.speed - initial.speed : Number.NaN);
      // Headings are counterclockwise, so a turn to starboard lowers them
      of.courseChange.push(state && initial ? signedDegrees(initial.heading - state.heading) : Number.NaN);
      if (own && !actor.isOwnShip) {
        const ownState = frame.statesByActorId[own.id];
        of.distance.push(state && ownState ? Math.hypot(state.x - ownState.x, state.y - ownState.y) : Number.NaN);
      }
    }
    samples[actor.id] = of;
  }
  return { first: { actors: first.actors, statesByActorId: first.statesByActorId }, times: frames.map((frame) => frame.timestamp - first.timestamp), samples };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The tracks of a planned trajectory or a run's state log: `{trajectories: {scene_list, time_step}, ...}` or the
 * trajectories alone. The monitor's frames a plan carries are not read: they are most of its bytes and say nothing of the
 * motion. Null for a document without scenes.
 */
export function trackDocument(document: unknown): TrackDocument | null {
  if (!isRecord(document)) {
    return null;
  }
  const trajectories = isRecord(document.trajectories) ? document.trajectories : document;
  return tracksOfFrames(buildFramesFromTrajectoryData({ trajectories }));
}

/** The vessels of a document as the tracks of a task or run: named and grouped like the vessels of a scene. */
export function vesselTracks(document: TrackDocument, source: { sourceId: string; fecId: string; sceneId: string; label: string; runIndex: number }): VesselTrack[] {
  const { first, times, samples } = document;
  const own = first.actors.find((actor) => actor.isVessel && actor.isOwnShip);
  const ownState = own ? first.statesByActorId[own.id] : undefined;
  return first.actors.flatMap((actor): VesselTrack[] => {
    const state = first.statesByActorId[actor.id];
    const of = samples[actor.id];
    if (!actor.isVessel || !state || !of) {
      return [];
    }
    return [{ ...of, start: sceneVessel(source.fecId, source.sceneId, source.label, actor, state, ownState), sourceId: source.sourceId, runIndex: source.runIndex, times }];
  });
}

/** The tracks of the first document read of each scene: a scene several runs simulated counts once. */
export function firstOfEachScene(tracks: readonly VesselTrack[]): VesselTrack[] {
  const firstSource = new Map<string, string>();
  for (const track of tracks) {
    if (!firstSource.has(track.start.sceneId)) {
      firstSource.set(track.start.sceneId, track.sourceId);
    }
  }
  return tracks.filter((track) => firstSource.get(track.start.sceneId) === track.sourceId);
}

// What a track comes to

function finite(values: readonly number[]): number[] {
  return values.filter((value) => Number.isFinite(value));
}

/** The most the speed differed from the speed at the start, faster or slower, in m/s; null without a speed. */
export function largestSpeedChange(track: VesselTrack): number | null {
  const changes = finite(track.speedChange);
  return changes.length === 0 ? null : changes.reduce((most, change) => Math.max(most, Math.abs(change)), 0);
}

/** The most the course turned from the course at the start, either way, in degrees; null without a course. */
export function largestCourseChange(track: VesselTrack): number | null {
  const changes = finite(track.courseChange);
  return changes.length === 0 ? null : changes.reduce((most, change) => Math.max(most, Math.abs(change)), 0);
}

/** How close a target ship came to the own ship, and when (seconds since the start); null for the own ship. */
export function closestApproach(track: VesselTrack): { distance: number; time: number } | null {
  let closest: { distance: number; time: number } | null = null;
  track.distance.forEach((distance, at) => {
    if (Number.isFinite(distance) && (closest === null || distance < closest.distance)) {
      closest = { distance, time: track.times[at] ?? 0 };
    }
  });
  return closest;
}

/** Seconds from the first scene to the last. */
export function trackLength(track: Pick<VesselTrack, "times">): number {
  return track.times.at(-1) ?? 0;
}

/** The value of a series at a time: that of the last scene at or before it; null past the end, and where the vessel is not seen. */
export function valueAt(times: readonly number[], values: readonly number[], time: number): number | null {
  if (times.length === 0 || time < times[0]! || time > times[times.length - 1]!) {
    return null;
  }
  let low = 0;
  let high = times.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (times[middle]! <= time) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const value = values[low];
  return value !== undefined && Number.isFinite(value) ? value : null;
}

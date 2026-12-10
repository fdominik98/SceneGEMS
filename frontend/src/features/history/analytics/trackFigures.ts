import type { Grouping } from "./analyticsModel";
import { countNotes, groupAxis, groupSeries, runSeries, series, withData } from "./figureParts";
import { formatValue } from "./figureScale";
import { SECTIONS } from "./figureSections";
import type { Figure, FigureBand, FigureLine, LinePanel, LinePoint, ValueAxis, ViolinPanel } from "./figureTypes";
import { runUnit } from "./machineFigures";
import { quantile, summarize } from "./statistics";
import { SIDES, sidesViolin, TARGETS, type ViolinOptions } from "./vesselFigures";
import { closestApproach, largestCourseChange, largestSpeedChange, trackLength, valueAt, type VesselTrack } from "./vesselTracks";

/**
 * The figures of how the vessels move along planned trajectories or simulated runs: their speed, course and distance to
 * the own ship through time, and what that comes to for each vessel. A run of the config is a panel of its own.
 */

/** How many places a line through time is drawn at. */
const PLACES = 120;
/** The lines through time end when this share of the tracks has ended: a median of the few longest says little. */
const SHOWN_SHARE = 0.9;

/** What the tracks of a view are the tracks of. */
export interface TracksOf {
  /** What the ids of the figures start with. */
  prefix: string;
  /** What a track is part of, in the notes: "planned trajectory" or "run". */
  one: string;
  many: string;
}

export const PLANNED_TRACKS: TracksOf = { prefix: "trajectory", one: "planned trajectory", many: "planned trajectories" };
export const SIMULATED_TRACKS: TracksOf = { prefix: "simulation", one: "run", many: "runs" };

export interface TracksInput {
  tracks: readonly VesselTrack[];
  grouping: Grouping;
  of: TracksOf;
  /** The runs of the config the tracks are of, each a panel; one, without a name, for planned trajectories. */
  runs: readonly { index: number; name: string }[];
}

interface Item {
  fecId: string;
  ownShip: boolean;
  track: VesselTrack;
}

/** The median of the values of the tracks at each place in time, the middle half of them as a band. */
function overTime(
  tracks: readonly VesselTrack[],
  value: (track: VesselTrack) => readonly number[],
  series: number,
  places: readonly number[],
  unitS: number,
  y: ValueAxis
): { line: FigureLine; band: FigureBand } {
  const points: LinePoint[] = [];
  const band: FigureBand = { series, points: [] };
  for (const time of places) {
    const values = tracks.flatMap((track) => valueAt(track.times, value(track), time) ?? []).filter((at) => !y.log || at > 0);
    const summary = summarize(values);
    const x = time / unitS;
    if (summary === null) {
      // The line and the band break where no vessel is under way
      points.push({ x, y: null });
      band.points.push({ x, low: Number.NaN, high: Number.NaN });
      continue;
    }
    const vessels = `${summary.n} ${summary.n === 1 ? "vessel" : "vessels"}`;
    points.push({ x, y: summary.median, detail: summary.n > 1 ? `${vessels}, middle half ${formatValue(summary.q1, y.format)} to ${formatValue(summary.q3, y.format)}` : vessels });
    band.points.push({ x, low: summary.q1, high: summary.q3 });
  }
  return { line: { series, points }, band };
}

export function trackFigures({ tracks, grouping, of, runs }: TracksInput): Figure[] {
  const { prefix } = of;
  const several = runs.length > 1;
  const ofRun = (runIndex: number) => tracks.filter((track) => track.runIndex === runIndex);
  // The lines through time share their time axis: up to when nine in ten of the tracks have ended
  const lengths = [...new Map(tracks.map((track) => [track.sourceId, trackLength(track)])).values()].sort((a, b) => a - b);
  const until = lengths.length > 0 ? quantile(lengths, SHOWN_SHARE) : 0;
  const unit = runUnit(until);
  const places = until > 0 ? Array.from({ length: PLACES + 1 }, (_, at) => (until * at) / PLACES) : [];
  const timeAxis = { kind: "value" as const, label: `Time since the start (${unit.sign})`, format: unit.format, domain: [0, until / unit.seconds] as [number, number], exact: true };
  const endNote = `The middle line is the median of the vessels still under way, the band the middle half of them; the lines end when nine in ten of the ${of.many} have ended.`;

  /** A panel through time of each run, a median and a band for each series the tracks are split into. */
  const timePanels = (y: ValueAxis, value: (track: VesselTrack) => readonly number[], split: readonly ((track: VesselTrack) => boolean)[]): LinePanel[] =>
    places.length === 0
      ? []
      : runs.map((run): LinePanel => {
          const parts = split.map((test, index) => overTime(ofRun(run.index).filter(test), value, index, places, unit.seconds, y));
          return { kind: "line", title: several ? run.name : undefined, x: timeAxis, y, lines: parts.map((part) => part.line), bands: parts.map((part) => part.band) };
        });
  const sides = [(track: VesselTrack) => track.start.ownShip, (track: VesselTrack) => !track.start.ownShip];
  const groups = grouping.groups.map((group) => (track: VesselTrack) => group.fecs.has(track.start.fecId) && !track.start.ownShip);

  /** A violin panel of each run, of what each vessel's track comes to. */
  const items = (runIndex: number): Item[] => ofRun(runIndex).map((track) => ({ fecId: track.start.fecId, ownShip: track.start.ownShip, track }));
  const options = (title?: string): ViolinOptions<Item> => ({ title, unitOf: (item) => item.track.sourceId, noun: { one: of.one, many: of.many } });
  const violins = (y: ValueAxis, value: (track: VesselTrack) => number | null, which: "both" | "targets"): ViolinPanel[] =>
    runs.map((run) => sidesViolin(items(run.index), grouping, y, (item) => value(item.track), which, options(several ? run.name : undefined)));
  const perRun = { columns: 2, wide: several };
  const motion = { section: SECTIONS.motion };
  const approach = { section: SECTIONS.approach };

  // One length per trajectory or run, by group, the runs beside each other
  const documents = [...new Map(tracks.map((track) => [track.sourceId, track])).values()];
  const documentsOf = (group: Grouping["groups"][number], runIndex: number) => documents.filter((track) => track.runIndex === runIndex && group.fecs.has(track.start.fecId));
  const lengthPanel: ViolinPanel = {
    kind: "violin",
    x: groupAxis(grouping, countNotes(grouping.groups.map((group) => runs.map((run) => documentsOf(group, run.index).length)))),
    y: { label: `Length of the ${of.one} (${unit.sign})`, format: unit.format },
    groups: grouping.groups.flatMap((group, category) =>
      runs.map((run, index) => ({ category, series: index, values: documentsOf(group, run.index).map((track) => trackLength(track) / unit.seconds) }))
    ),
  };

  return withData([
    {
      id: `${prefix}_speed_change_over_time`,
      ...motion,
      ...perRun,
      title: "Speed change through time",
      note: `How much faster each vessel is than at its start, slower below zero, the own ships beside the target ships. ${endNote}`,
      series: SIDES,
      panels: timePanels({ label: "Speed change (m/s)", format: "number" }, (track) => track.speedChange, sides),
    },
    {
      id: `${prefix}_course_change_over_time`,
      ...motion,
      ...perRun,
      title: "Course change through time",
      note: `How far each vessel has turned from its course at its start, to starboard above zero and to port below. ${endNote}`,
      series: SIDES,
      panels: timePanels({ label: "Course change (deg)", format: "number" }, (track) => track.courseChange, sides),
    },
    {
      id: `${prefix}_speed_change`,
      ...motion,
      ...perRun,
      title: "Largest change of speed",
      note: `The most each vessel's speed differed from its speed at the start, faster or slower, over its ${of.one}, by group of FECs.`,
      series: SIDES,
      panels: violins({ label: "Largest change of speed (m/s)", format: "number" }, largestSpeedChange, "both"),
    },
    {
      id: `${prefix}_course_change`,
      ...motion,
      ...perRun,
      title: "Largest change of course",
      note: `The most each vessel turned from its course at the start, either way, over its ${of.one}, by group of FECs.`,
      series: SIDES,
      panels: violins({ label: "Largest change of course (deg)", format: "number" }, largestCourseChange, "both"),
    },
    {
      id: `${prefix}_length`,
      ...motion,
      title: `Length of the ${of.many}`,
      note: `How long each ${of.one} lasts, from its first scene to its last, by group of FECs.`,
      series: several ? runSeries(runs) : series([of.many.charAt(0).toUpperCase() + of.many.slice(1)]),
      panels: [lengthPanel],
    },
    {
      id: `${prefix}_distance_over_time`,
      ...approach,
      ...perRun,
      title: "Distance to the own ship through time",
      note: `How far the target ships are from the own ship through the ${of.many}, by group of FECs, on a log axis. ${endNote}`,
      series: groupSeries(grouping),
      panels: timePanels({ label: "Distance to the own ship (m)", format: "number", log: true }, (track) => track.distance, groups),
    },
    {
      id: `${prefix}_closest_distance`,
      ...approach,
      ...perRun,
      title: "Closest distance reached",
      note: `How close each target ship came to the own ship over its ${of.one}, by group of FECs, on a log axis: what the DCPA at the start became.`,
      series: TARGETS,
      panels: violins({ label: "Closest distance (m)", format: "number", log: true }, (track) => closestApproach(track)?.distance ?? null, "targets"),
    },
    {
      id: `${prefix}_closest_distance_time`,
      ...approach,
      ...perRun,
      title: "Time of the closest distance",
      note: `When each target ship came closest to the own ship, since the start of its ${of.one}, by group of FECs.`,
      series: TARGETS,
      panels: violins(
        { label: `Time of the closest distance (${unit.sign})`, format: unit.format },
        (track) => {
          const closest = closestApproach(track);
          return closest === null ? null : closest.time / unit.seconds;
        },
        "targets"
      ),
    },
  ]);
}

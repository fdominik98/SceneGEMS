import { plural } from "../../campaigns/campaignFormat";
import type { Grouping } from "./analyticsModel";
import { groupAxis, inGroup, series, withData } from "./figureParts";
import { SECTIONS } from "./figureSections";
import type { BarPanel, Figure, FigureLine, ValueAxis, ViolinGroup, ViolinPanel } from "./figureTypes";
import type { RelativeState, SceneVessel } from "./sceneVessels";

/**
 * The figures of the vessels of a step's outputs as they start: their speeds, sizes and kinds, and where the target ships
 * are. The scene generation, the trajectory generation and the simulation each draw them of the vessels of their outputs.
 */

/** The width of a bar of the bearings and courses, in degrees. */
const ANGLE_STEP = 15;

/** What the vessels of a view are the vessels of. */
export interface VesselsOf {
  /** What the ids of the figures start with. */
  prefix: string;
  /** What a vessel's state is the state at the start of, as the notes say it: "its scene". */
  start: string;
  /** What the vessels are counted in under each group: scenes, trajectories or runs. */
  noun: { one: string; many: string };
}

export const SCENES: VesselsOf = { prefix: "scene", start: "its scene", noun: { one: "scene", many: "scenes" } };
export const PLANNED: VesselsOf = { prefix: "trajectory", start: "its planned trajectory", noun: { one: "trajectory", many: "trajectories" } };
/** A simulated scene counts once however many runs it had: the vessels are those of the trajectories simulated. */
export const SIMULATED: VesselsOf = { prefix: "simulation", start: "its simulated run", noun: { one: "trajectory", many: "trajectories" } };

export interface VesselInput {
  vessels: readonly SceneVessel[];
  grouping: Grouping;
  /** The vessels of the scenes by default. */
  of?: VesselsOf;
}

/** The own ship and the target ships, each a series of the same color in every figure. */
export const SIDES = series(["Own ship", "Target ships"]);
export const TARGETS = [{ name: "Target ships", slot: 1 }];

/** What a violin of a side counts: a vessel and what it is of. */
export interface Counted {
  fecId: string;
  ownShip: boolean;
}

export interface ViolinOptions<T> {
  title?: string;
  /** Names what each item is of, which the notes under the groups count. */
  unitOf: (item: T) => string;
  noun: { one: string; many: string };
}

/** A violin of a measure for each group of FECs, the own ship's beside the target ships' or the target ships' alone; "36 scenes" under each group. */
export function sidesViolin<T extends Counted>(
  items: readonly T[],
  grouping: Grouping,
  y: ValueAxis,
  value: (item: T) => number | null,
  sides: "both" | "targets",
  { title, unitOf, noun }: ViolinOptions<T>
): ViolinPanel {
  const shown = sides === "both" ? [false, true] : [true];
  return {
    kind: "violin",
    title,
    x: { ...groupAxis(grouping), notes: grouping.groups.map((group) => plural(new Set(inGroup(items, group).map(unitOf)).size, noun.one, noun.many)) },
    y,
    groups: grouping.groups.flatMap((group, category) =>
      shown.map((target, index): ViolinGroup => ({
        category,
        series: index,
        values: inGroup(items, group).flatMap((item) => {
          const measured = item.ownShip !== target ? value(item) : null;
          // A log axis shows nothing of zero or less, and a size of zero is one the scene does not tell
          return measured !== null && Number.isFinite(measured) && (!y.log || measured > 0) ? [measured] : [];
        }),
      }))
    ),
  };
}

/** How many vessels of each name there are, the own ships' and the target ships' parts of each bar, the most first. */
function countPanel(vessels: readonly SceneVessel[], label: string, name: (vessel: SceneVessel) => string): BarPanel {
  const counts = new Map<string, [number, number]>();
  for (const vessel of vessels) {
    const entry = counts.get(name(vessel)) ?? [0, 0];
    entry[vessel.ownShip ? 0 : 1] += 1;
    counts.set(name(vessel), entry);
  }
  const rows = [...counts.entries()].sort((a, b) => b[1][0] + b[1][1] - (a[1][0] + a[1][1]) || a[0].localeCompare(b[0]));
  return {
    kind: "bar",
    x: { kind: "category", label, categories: rows.map(([key]) => key) },
    y: { label: "Vessels", format: "number" },
    bars: SIDES.map((_, side): FigureLine => ({ series: side, points: rows.map(([, count], x) => ({ x, y: count[side], label: String(count[side]) })) })),
    ends: rows.map(([, [own, targets]]) => String(own + targets)),
  };
}

/** The target ships by an angle, in bars of `ANGLE_STEP` degrees around the circle. */
function anglePanel(relative: readonly RelativeState[], title: string, label: string, angle: (state: RelativeState) => number): BarPanel {
  const counts = new Array<number>(360 / ANGLE_STEP).fill(0);
  for (const state of relative) {
    counts[Math.min(counts.length - 1, Math.floor(angle(state) / ANGLE_STEP))]! += 1;
  }
  return {
    kind: "bar",
    title,
    x: { kind: "value", interval: ANGLE_STEP, label, format: "number", domain: [0, 360], exact: true },
    y: { label: "Target ships", format: "number" },
    bars: [{ series: 0, points: counts.map((y, at) => ({ x: at * ANGLE_STEP, y })) }],
  };
}

function steeringName(vessel: SceneVessel): string {
  return (vessel.steering ?? "not told").replace(/_/g, " ");
}

export function vesselFigures({ vessels, grouping, of = SCENES }: VesselInput): Figure[] {
  const { prefix, start, noun } = of;
  const targets = vessels.filter((vessel) => !vessel.ownShip);
  const relative = targets.flatMap((vessel) => (vessel.relative ? [vessel.relative] : []));
  const steering = new Set(vessels.map(steeringName));
  const options = (title?: string): ViolinOptions<SceneVessel> => ({ title, unitOf: (vessel) => vessel.sceneId, noun });
  const violin = (y: ValueAxis, value: (vessel: SceneVessel) => number | null, sides: "both" | "targets", title?: string) => sidesViolin(vessels, grouping, y, value, sides, options(title));
  const kinds = { section: SECTIONS.vessels };
  const encounter = { section: SECTIONS.encounter };
  return withData([
    {
      id: `${prefix}_vessel_speed`,
      ...kinds,
      title: "Speed",
      note: `The speed of each vessel at the start of ${start}, the own ships' beside the target ships', by group of FECs.`,
      series: SIDES,
      panels: [violin({ label: "Speed (m/s)", format: "number" }, (vessel) => vessel.speed, "both")],
    },
    {
      id: `${prefix}_vessel_dimensions`,
      ...kinds,
      title: "Dimensions",
      note: "The length, breadth and draft of each vessel, by group of FECs, on log axes.",
      series: SIDES,
      columns: 3,
      wide: true,
      panels: [
        violin({ label: "Length (m)", format: "number", log: true }, (vessel) => vessel.length, "both", "Length"),
        violin({ label: "Breadth (m)", format: "number", log: true }, (vessel) => vessel.breadth, "both", "Breadth"),
        violin({ label: "Draft (m)", format: "number", log: true }, (vessel) => vessel.draft, "both", "Draft"),
      ],
    },
    {
      id: `${prefix}_vessel_mass`,
      ...kinds,
      title: "Mass",
      note: "The mass of each vessel, by group of FECs, on a log axis.",
      series: SIDES,
      panels: [violin({ label: "Mass (t)", format: "number", log: true }, (vessel) => vessel.massT, "both")],
    },
    {
      id: `${prefix}_vessel_speed_against_length`,
      ...kinds,
      title: "Speed against length",
      note: `A dot per vessel: its length, on a log axis, and its speed at the start of ${start}.`,
      series: SIDES,
      panels: [
        {
          kind: "scatter",
          x: { label: "Length (m)", format: "number", log: true },
          y: { label: "Speed (m/s)", format: "number" },
          points: vessels.flatMap((vessel) => (vessel.length > 0 ? [{ series: vessel.ownShip ? 0 : 1, x: vessel.length, y: vessel.speed, name: vessel.name }] : [])),
        },
      ],
    },
    {
      id: `${prefix}_vessel_types`,
      ...kinds,
      title: "Vessel types",
      note: `How many vessels of each type the ${noun.many} have, the own ships and the target ships.`,
      series: SIDES,
      panels: [countPanel(vessels, "Vessel type", (vessel) => vessel.type)],
    },
    ...(steering.size > 1
      ? [
          {
            id: `${prefix}_vessel_steering`,
            ...kinds,
            title: "Steering",
            note: `How many vessels of the ${noun.many} turn by each kind of steering.`,
            series: SIDES,
            panels: [countPanel(vessels, "Steering", steeringName)],
          },
        ]
      : []),
    {
      id: `${prefix}_target_distance`,
      ...encounter,
      title: "Distance to the own ship",
      note: `How far each target ship is from the own ship at the start of ${start}, by group of FECs.`,
      series: TARGETS,
      panels: [violin({ label: "Distance (m)", format: "number" }, (vessel) => vessel.relative?.distance ?? null, "targets")],
    },
    {
      id: `${prefix}_target_closest_approach`,
      ...encounter,
      title: "Closest point of approach",
      note: "Where each target ship would come closest to the own ship if both held their course and speed from the start: the distance then (DCPA) and the time to it (TCPA). A negative TCPA is a closest point behind them; then DCPA is the distance at the start.",
      series: TARGETS,
      columns: 2,
      wide: true,
      panels: [
        violin({ label: "DCPA (m)", format: "number" }, (vessel) => vessel.relative?.dcpa ?? null, "targets", "DCPA"),
        violin({ label: "TCPA (s)", format: "seconds" }, (vessel) => vessel.relative?.tcpa ?? null, "targets", "TCPA"),
      ],
    },
    {
      id: `${prefix}_target_bearing_and_course`,
      ...encounter,
      title: "Bearing and course of the target ships",
      note: `Where each target ship is seen from the own ship at the start (its relative bearing, clockwise from the own ship's bow) and where it heads (its course clockwise from the own ship's, 180 is head-on), in bars of ${ANGLE_STEP} degrees.`,
      series: TARGETS,
      columns: 2,
      wide: true,
      panels:
        relative.length > 0
          ? [
              anglePanel(relative, "Relative bearing", "Bearing from the own ship (deg)", (state) => state.bearing),
              anglePanel(relative, "Relative course", "Course against the own ship (deg)", (state) => state.course),
            ]
          : [],
    },
  ]);
}

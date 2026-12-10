import type { MachineUse, TaskRow } from "../../../domain/cluster/historyApi";
import { jobTypeLabel } from "../../../domain/cluster/jobTypeLabels";
import type { CampaignStep, ClassView } from "../../../domain/cluster/schemas";
import { generatedFecLabel } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { stepTotals, type StepTotal } from "../campaignModel";
import { failureGroups, STAGE_LABELS, STEP_LABELS } from "../historyModel";
import { jobTypesOf, measureValue, orderedWorkerNodes } from "../resourceModel";
import { GROUPING_AXES, isValidScenario, type Grouping } from "./analyticsModel";
import { formatValue } from "./figureScale";
import { inSections, OVERVIEW_SECTIONS, SECTIONS } from "./figureSections";
import { groupAxis, groupName, groupSeries, runsShown, series, sharePoint, STATE_SERIES, stateBars, taskTimeS, TIME_POINTS, withData, type StatePart } from "./figureParts";
import type { Figure, FigureLine, FigureSeries, LinePoint, MapBand, MapCell, ValueAxis, ViolinGroup } from "./figureTypes";
import { runUnit } from "./machineFigures";
import { share } from "./statistics";

/** The figures of the campaign as a whole. A figure without any data is left out. */

/** The lengths of the intervals tasks are counted in, in hours, and how many there are at most. */
const INTERVALS_H = [1 / 60, 2 / 60, 5 / 60, 10 / 60, 15 / 60, 0.5, 1, 2, 3, 6, 12, 24, 48, 168];
const MAX_INTERVALS = 30;
/** The reasons shown before the rest is one bar, and the characters of each. */
const REASONS_SHOWN = 8;
const REASON_LENGTH = 140;

const MS_PER_HOUR = 3_600_000;

export interface OverviewInput {
  fecs: readonly ClassView[];
  steps: readonly CampaignStep[];
  tasks: ReadonlyMap<CampaignStep, readonly TaskRow[]>;
  grouping: Grouping;
  /** When the campaign started, and when it ended or now, in milliseconds. */
  startMs: number | null;
  endMs: number;
  /** The campaign is final: what has not started never will. */
  ended: boolean;
  /** The names of the runs of the campaign's config, by run index. */
  runNames: readonly string[];
  machineUse: MachineUse | null;
}

function tasksPerFec(steps: readonly CampaignStep[]): CampaignStep[] {
  return steps.filter((step) => step !== "edge_case_generation");
}

/** Hours since the campaign started, of a time the control node sent. */
function hoursSince(startMs: number, time: string): number {
  return (Date.parse(time) - startMs) / MS_PER_HOUR;
}

/** The span of the campaign: its start in milliseconds and its length in hours. */
function spanOf({ startMs, endMs }: OverviewInput): { start: number; hours: number } {
  const start = startMs ?? endMs;
  return { start, hours: Math.max(0, (endMs - start) / MS_PER_HOUR) };
}

function timeAxis(hours: number): ValueAxis {
  return { label: "Time since the start (h)", format: "hours", domain: [0, hours] };
}

/** How many of the sorted times have come at each place over the span. */
function countsOver(times: readonly number[], hours: number): LinePoint[] {
  const sorted = [...times].sort((a, b) => a - b);
  let count = 0;
  return Array.from({ length: TIME_POINTS + 1 }, (_, at) => {
    const time = (hours * at) / TIME_POINTS;
    while (count < sorted.length && sorted[count]! <= time + 1e-9) {
      count += 1;
    }
    return { x: time, y: count };
  });
}

// Tasks

/** The states of the tasks of a step as the control node counts them, in the order of a bar. */
const TOTAL_SERIES = {
  complete: STATE_SERIES.complete,
  in_flight: STATE_SERIES.inProgress,
  lost: STATE_SERIES.lost,
  cancelled: STATE_SERIES.cancelled,
  waiting: STATE_SERIES.waiting,
  not_reached: STATE_SERIES.notReached,
} as const satisfies Partial<Record<keyof StepTotal, FigureSeries>>;

type TotalKey = keyof typeof TOTAL_SERIES;

/** A bar of the planned tasks by state for each row: a step, a group of FECs, or all of them. */
function stateFigure(figure: Pick<Figure, "id" | "title" | "note">, rows: readonly { name: string; totals: readonly StepTotal[] }[], label?: string): Figure {
  const countsOf = (key: TotalKey) => rows.map((row) => row.totals.reduce((sum, total) => sum + total[key], 0));
  const { totals: planned, ...bars } = stateBars(
    (Object.keys(TOTAL_SERIES) as TotalKey[]).map((key): StatePart => ({ series: TOTAL_SERIES[key], counts: countsOf(key) })),
    rows.length,
    "share"
  );
  return {
    ...figure,
    section: SECTIONS.tasksByState,
    series: bars.series,
    panels: [{ kind: "bar", x: { kind: "category", label, categories: rows.map((row) => row.name), notes: planned.map((count) => `n = ${count}`) }, y: { label: "Share of the planned tasks", format: "percent" }, bars: bars.bars }],
  };
}

function stateFigures({ fecs, steps, grouping, ended }: OverviewInput): Figure[] {
  const perStep = stepTotals(fecs, steps, ended)?.filter((total) => total.planned > 0) ?? [];
  const perGroup = grouping.groups.map((group) => ({
    name: groupName(grouping, group),
    totals: stepTotals(
      fecs.filter((fec) => group.fecs.has(fec.fec_id)),
      tasksPerFec(steps),
      ended
    ) ?? [],
  }));
  return [
    stateFigure(
      { id: "tasks_by_state", title: "Planned tasks by state", note: "How many of the planned tasks completed, overall and in each step, and where the others are. Waiting tasks can still start, those not reached never do." },
      [...(perStep.length > 1 ? [{ name: "All steps", totals: perStep }] : []), ...perStep.map((total) => ({ name: STEP_LABELS[total.step], totals: [total] }))]
    ),
    stateFigure({ id: "tasks_by_state_and_group", title: "Planned tasks by state and group", note: "The same of the steps after the edge case generation together, by group of FECs." }, perGroup, GROUPING_AXES[grouping.by]),
  ];
}

function tasksOverTimeFigure(input: OverviewInput): Figure[] {
  const { start, hours } = spanOf(input);
  const tasks = [...input.tasks.values()].flat();
  const endsOf = (states: readonly TaskRow["state"][]) => tasks.flatMap((task) => (states.includes(task.state) && task.finished_at ? [hoursSince(start, task.finished_at)] : []));
  const started = countsOver(
    tasks.map((task) => hoursSince(start, task.created_at)),
    hours
  );
  const ends = [
    { series: STATE_SERIES.complete, points: countsOver(endsOf(["complete"]), hours) },
    { series: STATE_SERIES.lost, points: countsOver(endsOf(["dropped", "failed"]), hours) },
    { series: STATE_SERIES.cancelled, points: countsOver(endsOf(["cancelled"]), hours) },
  ];
  const open = { series: STATE_SERIES.inProgress, points: started.map((point, at) => ({ x: point.x, y: Math.max(0, point.y! - ends.reduce((sum, state) => sum + state.points[at]!.y!, 0)) })) };
  const used = [...ends, open].filter((state) => state.points.some((point) => point.y! > 0));
  if (hours === 0 || used.length === 0) {
    return [];
  }
  return [
    {
      id: "tasks_over_time",
      title: "All tasks over time",
      note: "The tasks of every step that had started at a time since the campaign started, by what had become of them by then.",
      section: SECTIONS.progress,
      series: used.map((state) => state.series),
      panels: [{ kind: "line", stacked: true, stepped: true, x: { kind: "value", ...timeAxis(hours) }, y: { label: "Tasks", format: "number" }, lines: used.map((state, index) => ({ series: index, points: state.points })) }],
    },
  ];
}

function coverageFigure({ fecs, steps, grouping }: OverviewInput): Figure {
  const shown = tasksPerFec(steps);
  const lines = grouping.groups.map((group, index): FigureLine => ({
    series: index,
    points: shown.map((step, x) => {
      const coverage = fecs.filter((fec) => group.fecs.has(fec.fec_id)).map((fec) => fec.steps?.[step]);
      const sum = (key: "complete" | "planned") => coverage.reduce((total, entry) => total + (entry?.[key] ?? 0), 0);
      return sharePoint(x, sum("complete"), sum("planned"));
    }),
  }));
  return {
    id: "complete_tasks_by_step",
    title: "Complete tasks through the steps",
    note: "The share of the planned tasks of each step that completed, by group of FECs.",
    section: SECTIONS.tasksByState,
    series: groupSeries(grouping),
    panels: [{ kind: "line", x: { kind: "category", categories: shown.map((step) => STEP_LABELS[step]) }, y: { label: "Complete of planned", format: "percent" }, lines }],
  };
}

/** When the complete tasks of each step ended, in hours since the start. */
function completeTimes({ steps, tasks }: OverviewInput, start: number): number[][] {
  return steps.map((step) => (tasks.get(step) ?? []).flatMap((task) => (task.state === "complete" && task.finished_at ? [hoursSince(start, task.finished_at)] : [])));
}

function progressFigure(input: OverviewInput): Figure {
  const { start, hours } = spanOf(input);
  const lines = completeTimes(input, start).map((times, index): FigureLine => ({ series: index, points: countsOver(times, hours) }));
  return {
    id: "complete_tasks_over_time",
    title: "Complete tasks over time",
    note: "How many tasks of each step were complete at a time since the campaign started.",
    section: SECTIONS.progress,
    series: series(input.steps.map((step) => STEP_LABELS[step])),
    panels: hours > 0 ? [{ kind: "line", stepped: true, x: { kind: "value", ...timeAxis(hours) }, y: { label: "Complete tasks", format: "number" }, lines }] : [],
  };
}

function intervalName(hours: number): string {
  const minutes = Math.round(hours * 60);
  return minutes < 60 ? `${minutes} min` : hours === 1 ? "hour" : `${hours} h`;
}

function throughputFigure(input: OverviewInput): Figure[] {
  const { start, hours } = spanOf(input);
  const interval = INTERVALS_H.find((length) => hours / length <= MAX_INTERVALS) ?? INTERVALS_H.at(-1)!;
  const count = Math.max(1, Math.ceil(hours / interval - 1e-9));
  if (hours === 0) {
    return [];
  }
  const bars = completeTimes(input, start).map((times, index): FigureLine => {
    const counts = new Array<number>(count).fill(0);
    for (const time of times) {
      counts[Math.min(count - 1, Math.max(0, Math.floor(time / interval)))]! += 1;
    }
    return { series: index, points: counts.map((y, at) => ({ x: at * interval, y })) };
  });
  return [
    {
      id: "complete_tasks_per_interval",
      title: `Tasks completed per ${intervalName(interval)}`,
      note: "How many tasks of each step completed in each interval since the campaign started.",
      section: SECTIONS.progress,
      series: series(input.steps.map((step) => STEP_LABELS[step])),
      panels: [{ kind: "bar", x: { kind: "value", interval, ...timeAxis(count * interval) }, y: { label: `Tasks per ${intervalName(interval)}`, format: "number" }, bars }],
    },
  ];
}

/** A reason as the name of a bar. */
function reasonName(reason: string): string {
  const shortened = reason.length <= REASON_LENGTH ? reason : `${reason.slice(0, REASON_LENGTH - 3).trimEnd()}...`;
  return shortened.charAt(0).toUpperCase() + shortened.slice(1);
}

function reasonsFigure({ tasks }: OverviewInput): Figure[] {
  const groups = failureGroups([...tasks.values()].flat());
  if (groups.length === 0) {
    return [];
  }
  const shown = groups.slice(0, REASONS_SHOWN);
  const rest = groups.slice(REASONS_SHOWN);
  const countOf = (state: "dropped" | "failed", list: readonly (typeof groups)[number][]) => list.reduce((sum, group) => sum + (group.state === state ? group.count : 0), 0);
  const rows = [...shown.map((group) => [group]), ...(rest.length > 0 ? [rest] : [])];
  const { series: states, bars, totals } = stateBars(
    [
      { series: STATE_SERIES.dropped, counts: rows.map((row) => countOf("dropped", row)) },
      { series: STATE_SERIES.failed, counts: rows.map((row) => countOf("failed", row)) },
    ],
    rows.length,
    "count"
  );
  return [
    {
      id: "reasons_of_lost_tasks",
      title: "Why tasks did not complete",
      note: "The dropped and failed tasks of every step by what they were doing and the reason they share. A task is dropped when a step gave no output a later step can use, and failed when a job of it failed on every try.",
      section: SECTIONS.tasksByState,
      wide: true,
      series: states,
      panels: [
        {
          kind: "bar",
          x: { kind: "category", label: "Reason", categories: [...shown.map((group) => reasonName(group.reason)), ...(rest.length > 0 ? [`${rest.length} other reasons`] : [])], notes: [...shown.map((group) => `in ${STAGE_LABELS[group.stage]}`), ...(rest.length > 0 ? [null] : [])] },
          y: { label: "Tasks", format: "number" },
          // A reason is of one state, so its count is at its end alone
          bars: bars.map((bar) => ({ ...bar, points: bar.points.map(({ x, y }) => ({ x, y })) })),
          ends: totals.map(String),
        },
      ],
    },
  ];
}

// FECs and monitor results

function coverageMapFigure({ fecs, steps, grouping }: OverviewInput): Figure[] {
  const shown = tasksPerFec(steps).filter((step) => fecs.some((fec) => (fec.steps?.[step]?.planned ?? 0) > 0));
  const reached = (fec: ClassView) => shown.reduce((sum, step) => sum + (share(fec.steps?.[step]?.complete ?? 0, fec.steps?.[step]?.planned ?? 0) ?? 0), 0);
  const bands: MapBand[] = [];
  const cells: MapCell[] = [];
  let column = 0;
  for (const group of grouping.groups) {
    const members = fecs.filter((fec) => group.fecs.has(fec.fec_id)).sort((a, b) => reached(b) - reached(a) || a.fec_id.localeCompare(b.fec_id, "en", { numeric: true }));
    bands.push({ label: groupName(grouping, group), columns: members.length });
    for (const fec of members) {
      shown.forEach((step, row) => {
        const coverage = fec.steps?.[step];
        cells.push({ row, column, value: share(coverage?.complete ?? 0, coverage?.planned ?? 0), name: generatedFecLabel(fec.fec_id), detail: `${coverage?.complete ?? 0} of ${coverage?.planned ?? 0}` });
      });
      column += 1;
    }
  }
  return [
    {
      id: "fec_coverage_map",
      title: "Complete tasks of each FEC",
      note: "A column per FEC, in groups and the most complete first: the share of its planned tasks of each step that completed.",
      section: SECTIONS.fecs,
      wide: true,
      series: series(["Complete of planned"]),
      panels: [{ kind: "map", rows: { categories: shown.map((step) => STEP_LABELS[step]) }, columns: { label: `FECs, by ${GROUPING_AXES[grouping.by].charAt(0).toLowerCase()}${GROUPING_AXES[grouping.by].slice(1)}`, bands }, value: { label: "Complete of planned", format: "percent" }, cells }],
    },
  ];
}

const FEC_STATES: readonly { state: ClassView["state"]; series: FigureSeries }[] = [
  { state: "complete", series: STATE_SERIES.complete },
  { state: "partial", series: { name: "Partial", slot: 3, state: true } },
  { state: "open", series: { name: "Open", slot: 0, state: true } },
  { state: "abandoned", series: { name: "Abandoned", slot: 0, neutral: 0, state: true } },
];

function fecStatesFigure({ fecs, grouping }: OverviewInput): Figure {
  const members = grouping.groups.map((group) => fecs.filter((fec) => group.fecs.has(fec.fec_id)));
  const { totals, ...bars } = stateBars(
    FEC_STATES.map(({ state, series: of }) => ({ series: of, counts: members.map((list) => list.filter((fec) => fec.state === state).length) })),
    members.length,
    "share"
  );
  return {
    id: "fecs_by_state",
    title: "FECs by state",
    note: "Complete: every planned task completed. Partial: every task ended and some were lost. Abandoned: the campaign stopped before its tasks ended.",
    section: SECTIONS.fecs,
    series: bars.series,
    panels: [{ kind: "bar", x: { kind: "category", ...groupAxis(grouping, totals.map((count) => `n = ${count}`)), categories: grouping.groups.map((group) => groupName(grouping, group)) }, y: { label: "Share of the FECs", format: "percent" }, bars: bars.bars }],
  };
}

/** The outputs of each step the monitor judged, those of a simulation by run when the config has several. */
function monitorRows({ steps, tasks, runNames }: OverviewInput): { name: string; tasks: TaskRow[] }[] {
  return steps.flatMap((step) => {
    const judged = (tasks.get(step) ?? []).filter((task) => task.verdict !== null);
    const runs = step === "simulation" ? runsShown(runNames, judged.map((task) => task.run_index ?? 0)) : [];
    return runs.length > 1
      ? runs.map((run) => ({ name: `${STEP_LABELS[step]}, ${run.name}`, tasks: judged.filter((task) => (task.run_index ?? 0) === run.index) }))
      : judged.length > 0
        ? [{ name: STEP_LABELS[step], tasks: judged }]
        : [];
  });
}

function monitorFigure(input: OverviewInput): Figure {
  const rows = monitorRows(input);
  const part = (of: FigureSeries, state: "passed" | "failed" | "unmonitored"): StatePart => ({ series: of, counts: rows.map((row) => row.tasks.filter((task) => task.verdict?.state === state).length) });
  const { totals, ...bars } = stateBars([part(STATE_SERIES.passed, "passed"), part(STATE_SERIES.ruleFailed, "failed"), part(STATE_SERIES.unmonitored, "unmonitored")], rows.length, "share");
  return {
    id: "monitor_results_by_step",
    title: "Monitor results",
    note: "What the monitor found in the outputs of each step: no failed rule of any vessel, or some.",
    section: SECTIONS.monitorResults,
    series: bars.series,
    panels: [{ kind: "bar", x: { kind: "category", categories: rows.map((row) => row.name), notes: totals.map((count) => `n = ${count}`) }, y: { label: "Share of the outputs", format: "percent" }, bars: bars.bars }],
  };
}

const VALIDITY_SERIES = {
  passed: { name: "Valid, no failed rule", slot: 2, state: true },
  ownShipFailed: { name: "Valid, own ship failed a rule", slot: 7, state: true },
  invalid: { name: "Not valid: a target ship failed a rule", slot: 3, state: true },
} as const satisfies Record<string, FigureSeries>;

function validityFigure(input: OverviewInput): Figure {
  const rows = monitorRows(input);
  const part = (of: FigureSeries, counts: (list: readonly TaskRow[]) => number): StatePart => ({ series: of, counts: rows.map((row) => counts(row.tasks)) });
  const failed = (list: readonly TaskRow[], valid: boolean) => list.filter((task) => task.verdict?.state === "failed" && isValidScenario(task.verdict.failed_rules) === valid).length;
  const { totals, ...bars } = stateBars(
    [
      part(VALIDITY_SERIES.passed, (list) => list.filter((task) => task.verdict?.state === "passed").length),
      part(VALIDITY_SERIES.ownShipFailed, (list) => failed(list, true)),
      part(VALIDITY_SERIES.invalid, (list) => failed(list, false)),
      part(STATE_SERIES.unmonitored, (list) => list.filter((task) => task.verdict?.state === "unmonitored").length),
    ],
    rows.length,
    "share"
  );
  return {
    id: "valid_scenarios_by_step",
    title: "Valid scenarios and failures of the own ship",
    note: "The outputs of each step in which no target ship failed a rule are the valid scenarios; a rule that failed in one of them is the own ship's, a rule of an encounter of the own ship included. The others the own ship may have failed rules in as well.",
    section: SECTIONS.monitorResults,
    series: bars.series,
    panels: [{ kind: "bar", x: { kind: "category", categories: rows.map((row) => row.name), notes: totals.map((count) => `n = ${count}`) }, y: { label: "Share of the outputs", format: "percent" }, bars: bars.bars }],
  };
}

// Time and worker nodes

/** Stretches of time merged where they meet or overlap, in their order; empty ones are left out. */
export function mergedStretches(stretches: readonly (readonly [number, number])[]): [number, number][] {
  const merged: [number, number][] = [];
  for (const [from, to] of [...stretches].filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) {
      last[1] = Math.max(last[1], to);
    } else {
      merged.push([from, to]);
    }
  }
  return merged;
}

const WALL_SERIES: FigureSeries[] = [
  { name: "Before its first task", slot: 0, neutral: 2, state: true },
  { name: "Some task running", slot: 0, state: true },
  { name: "No task running", slot: 0, neutral: 1, state: true },
];

function wallTimeFigure(input: OverviewInput): Figure[] {
  const { start, hours } = spanOf(input);
  const unit = runUnit(hours * 3600);
  const inUnit = (h: number) => (h * 3600) / unit.seconds;
  /** When some task of the list ran, from the start of its first job to its end, in hours since the start. */
  const runningOf = (list: readonly TaskRow[]) =>
    mergedStretches(
      list.flatMap((task) => (task.started_at ? [[Math.max(0, hoursSince(start, task.started_at)), Math.min(hours, task.finished_at ? hoursSince(start, task.finished_at) : hours)] as const] : []))
    );
  const rows = [
    { name: "Whole run", stretches: runningOf([...input.tasks.values()].flat()), whole: true },
    ...input.steps.map((step) => ({ name: STEP_LABELS[step], stretches: runningOf(input.tasks.get(step) ?? []), whole: false })),
  ].filter((row) => row.stretches.length > 0);
  if (hours === 0 || rows.length === 0) {
    return [];
  }
  const parts = rows.map(({ stretches, whole }) => {
    const first = stretches[0]![0];
    // The whole run lasts until the campaign ended, a step until its last task did
    const last = whole ? hours : stretches.at(-1)![1];
    const running = stretches.reduce((sum, [from, to]) => sum + to - from, 0);
    return { first, last, values: [first, running, Math.max(0, last - first - running)] };
  });
  const format = unit.format;
  return [
    {
      id: "wall_time_by_step",
      title: "Wall time of the run by step",
      note: "The wall time since the campaign started: before the first task of a step started a job, while some task of it ran (from the start of its first job to its end, the monitor included) and while none did, up to the end of its last task. The whole run counts the tasks of every step and lasts until the campaign ended. At the end of a bar is how long some task ran, under its name when the first started and the last ended.",
      section: SECTIONS.timePerStep,
      series: WALL_SERIES,
      panels: [
        {
          kind: "bar",
          x: { kind: "category", categories: rows.map((row) => row.name), notes: parts.map(({ first, last }) => `${formatValue(inUnit(first), format)} to ${formatValue(inUnit(last), format)}`) },
          y: { label: `Wall time since the start (${unit.sign})`, format, domain: [0, inUnit(hours)] },
          bars: WALL_SERIES.map((_, index) => ({
            series: index,
            points: parts.map(({ values }, x) => ({ x, y: inUnit(values[index]!), detail: `${formatValue(share(values[index]!, hours) ?? 0, "percent")} of the run` })),
          })),
          ends: parts.map(({ values }) => formatValue(inUnit(values[1]!), format)),
        },
      ],
    },
  ];
}

function taskTimeFigure({ steps, tasks }: OverviewInput): Figure {
  return {
    id: "task_time_by_step",
    title: "Worker node time per task",
    note: "What the worker nodes spent on each complete task of a step: the jobs of every try and the monitor. The white dot is the median, the bar the middle half.",
    section: SECTIONS.timePerStep,
    series: series(["Tasks"]),
    panels: [
      {
        kind: "violin",
        x: { categories: steps.map((step) => STEP_LABELS[step]), label: "Step" },
        y: { label: "Time per task (s)", format: "seconds", log: true },
        groups: steps.map((step, category): ViolinGroup => ({ category, series: 0, values: (tasks.get(step) ?? []).filter((task) => task.state === "complete").flatMap((task) => taskTimeS(task) ?? []) })),
      },
    ],
  };
}

function timeByStepFigure({ steps, tasks }: OverviewInput): Figure {
  const hoursOf = (step: CampaignStep, states: readonly TaskRow["state"][]) => (tasks.get(step) ?? []).reduce((sum, task) => sum + (states.includes(task.state) ? (taskTimeS(task) ?? 0) : 0), 0) / 3600;
  const states: { series: FigureSeries; states: TaskRow["state"][] }[] = [
    { series: { ...STATE_SERIES.complete, name: "On complete tasks" }, states: ["complete"] },
    { series: { ...STATE_SERIES.lost, name: "On dropped or failed tasks" }, states: ["dropped", "failed"] },
    { series: { ...STATE_SERIES.cancelled, name: "On other tasks" }, states: ["cancelled", "active"] },
  ];
  const used = states.map((entry) => ({ series: entry.series, hours: steps.map((step) => hoursOf(step, entry.states)) })).filter((entry) => entry.hours.some((hours) => hours > 0));
  return {
    id: "worker_node_time_by_step",
    title: "Worker node time of each step",
    note: "What the worker nodes spent on the tasks of each step in all: the jobs of every try and the monitor, side by side on as many slots as there were.",
    section: SECTIONS.timePerStep,
    series: used.map((entry) => entry.series),
    panels: [
      {
        kind: "bar",
        x: { kind: "category", label: "Step", categories: steps.map((step) => STEP_LABELS[step]) },
        y: { label: "Worker node time (h)", format: "hours" },
        bars: used.map((entry, index) => ({ series: index, points: entry.hours.map((y, x) => ({ x, y })) })),
        ends: steps.map((_, step) => formatValue(used.reduce((sum, entry) => sum + entry.hours[step]!, 0), "hours")),
      },
    ],
  };
}

function machineFigures(use: MachineUse): Figure[] {
  const nodes = orderedWorkerNodes(use);
  const times = [...new Set(nodes.flatMap((node) => node.samples.map((sample) => sample.t)))].sort((a, b) => a - b);
  const samples = nodes.map((node) => new Map(node.samples.map((sample) => [sample.t, sample])));
  const hour = (t: number) => t / 3600;
  const jobTypes = jobTypesOf(use).filter((type) => nodes.some((node) => node.samples.some((sample) => (sample.campaign_jobs[type] ?? 0) > 0)));
  const time = { kind: "value" as const, ...timeAxis(hour(times.at(-1) ?? 1)) };
  return [
    {
      id: "running_jobs_over_time",
      title: "Running jobs over time",
      note: "The jobs of this campaign that ran at the same time on all worker nodes, by job type.",
      section: SECTIONS.workerNodes,
      series: series(jobTypes.map(jobTypeLabel)),
      panels: [
        {
          kind: "line",
          stepped: true,
          x: time,
          y: { label: "Running jobs", format: "number" },
          lines: jobTypes.map((type, index) => ({
            series: index,
            points: times.map((t) => ({ x: hour(t), y: samples.reduce((sum, byTime) => sum + (byTime.get(t)?.campaign_jobs[type] ?? 0), 0) })),
          })),
        },
      ],
    },
    {
      id: "cpu_over_time",
      title: "CPU in use over time",
      note: "The share of the CPU of each worker node that was in use, by this campaign or not.",
      section: SECTIONS.workerNodes,
      series: series(nodes.map((node) => node.name)),
      panels: [
        {
          kind: "line",
          x: time,
          y: { label: "CPU in use", format: "percent" },
          lines: samples.map((byTime, index) => ({
            series: index,
            points: times.map((t) => {
              const sample = byTime.get(t);
              const value = sample ? measureValue(sample, "cpu", null) : null;
              return { x: hour(t), y: value === null ? null : value / 100 };
            }),
          })),
        },
      ],
    },
    {
      id: "jobs_by_worker_node",
      title: "Jobs of each worker node",
      note: "How many times a worker node worked on a job of this campaign, the jobs tried again included.",
      section: SECTIONS.workerNodes,
      series: series(["Jobs"]),
      panels: [
        {
          kind: "bar",
          x: { kind: "category", label: "Worker node", categories: nodes.map((node) => node.name) },
          y: { label: "Jobs", format: "number" },
          bars: [{ series: 0, points: nodes.map((node, x) => ({ x, y: node.campaign_executions })) }],
          ends: nodes.map((node) => String(node.campaign_executions)),
        },
      ],
    },
  ];
}

export function overviewFigures(input: OverviewInput): Figure[] {
  return inSections(
    withData([
      ...stateFigures(input),
      ...tasksOverTimeFigure(input),
      coverageFigure(input),
      progressFigure(input),
      ...throughputFigure(input),
      ...reasonsFigure(input),
      ...coverageMapFigure(input),
      fecStatesFigure(input),
      monitorFigure(input),
      validityFigure(input),
      ...wallTimeFigure(input),
      taskTimeFigure(input),
      timeByStepFigure(input),
      ...(input.machineUse ? machineFigures(input.machineUse) : []),
    ]),
    OVERVIEW_SECTIONS
  );
}

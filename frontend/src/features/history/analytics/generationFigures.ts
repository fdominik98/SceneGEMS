import type { TaskRow } from "../../../domain/cluster/historyApi";
import type { CampaignStep } from "../../../domain/cluster/schemas";
import { STEP_LABELS, STEP_OUTPUT_NOUNS } from "../historyModel";
import type { Grouping } from "./analyticsModel";
import { countNotes, ENDED, groupAxis, groupName, groupSeries, inGroup, series, sharePoint, STATE_SERIES, stateBars, taskTimeS, withData } from "./figureParts";
import { SECTIONS } from "./figureSections";
import type { Figure, LinePanel } from "./figureTypes";

/** The figures of a step that generates scenes or trajectories. A figure without any data is left out. */

/** How many places a cumulative line is drawn at. */
const CUMULATIVE_POINTS = 80;

export interface GenerationInput {
  step: CampaignStep;
  tasks: readonly TaskRow[];
  grouping: Grouping;
}

/** For each group the share of its ended tasks that were complete within a time, over the times any task took, on a log axis. */
function withinTimePanels(groups: readonly { ended: number; times: readonly number[] }[]): LinePanel[] {
  const times = groups.flatMap((group) => group.times).filter((time) => time > 0);
  if (times.length === 0) {
    return [];
  }
  const lowest = times.reduce((a, b) => Math.min(a, b));
  const highest = times.reduce((a, b) => Math.max(a, b));
  const places = highest > lowest ? Array.from({ length: CUMULATIVE_POINTS + 1 }, (_, at) => (at === CUMULATIVE_POINTS ? highest : lowest * (highest / lowest) ** (at / CUMULATIVE_POINTS))) : [lowest];
  return [
    {
      kind: "line",
      stepped: true,
      x: { kind: "value", label: "Worker node time (s)", format: "seconds", log: true, domain: [lowest, highest] },
      y: { label: "Share of tasks complete", format: "percent" },
      lines: groups.map((group, index) => ({ series: index, points: places.map((time) => sharePoint(time, group.times.filter((taken) => taken <= time).length, group.ended)) })),
    },
  ];
}

export function generationFigures({ step, tasks, grouping }: GenerationInput): Figure[] {
  const noun = STEP_LABELS[step].toLowerCase();
  const ended = tasks.filter((task) => ENDED.has(task.state)).map((task) => ({ fecId: task.fec_id, task }));
  const perGroup = grouping.groups.map((group) => inGroup(ended, group).map((entry) => entry.task));
  const complete = (list: readonly TaskRow[]) => list.filter((task) => task.state === "complete");
  const triesOf = (task: TaskRow) => task.tries ?? (task.retried ? 2 : 1);
  const notes = countNotes(perGroup.map((list) => [list.length]));
  const names = grouping.groups.map((group) => groupName(grouping, group));
  const countsOf = (test: (task: TaskRow) => boolean) => perGroup.map((list) => list.filter(test).length);
  const outcomes = stateBars(
    [
      { series: STATE_SERIES.complete, counts: countsOf((task) => task.state === "complete") },
      { series: STATE_SERIES.dropped, counts: countsOf((task) => task.state === "dropped") },
      { series: STATE_SERIES.failed, counts: countsOf((task) => task.state === "failed") },
    ],
    names.length,
    "count"
  );
  const judged = stateBars(
    [
      { series: STATE_SERIES.passed, counts: countsOf((task) => task.verdict?.state === "passed") },
      { series: STATE_SERIES.ruleFailed, counts: countsOf((task) => task.verdict?.state === "failed") },
      { series: STATE_SERIES.unmonitored, counts: countsOf((task) => task.verdict?.state === "unmonitored") },
    ],
    names.length,
    "share"
  );
  const mostTries = ended.reduce((most, entry) => Math.max(most, triesOf(entry.task)), 1);
  return withData([
    {
      id: `${step}_outcomes`,
      section: SECTIONS.outcome,
      title: "Outcome of the tasks",
      note: `How the ${noun} tasks ended: complete, dropped (no output a later step can use) or failed (a job failed on every try).`,
      series: outcomes.series,
      panels: [{ kind: "bar", x: { kind: "category", ...groupAxis(grouping), categories: names }, y: { label: "Tasks", format: "number" }, bars: outcomes.bars, ends: outcomes.totals.map(String) }],
    },
    {
      id: `${step}_success`,
      section: SECTIONS.outcome,
      title: "Success",
      note: `The share of the ended ${noun} tasks that completed, and that completed on their first try.`,
      series: series(["Complete", "Complete on the first try"]),
      panels: [
        {
          kind: "line",
          x: { kind: "category", ...groupAxis(grouping, notes) },
          y: { label: "Share of tasks", format: "percent" },
          lines: [
            { series: 0, points: perGroup.map((list, x) => sharePoint(x, complete(list).length, list.length)) },
            { series: 1, points: perGroup.map((list, x) => sharePoint(x, complete(list).filter((task) => triesOf(task) === 1).length, list.length)) },
          ],
        },
      ],
    },
    {
      id: `${step}_task_time`,
      section: SECTIONS.workerNodeTime,
      title: "Worker node time per task",
      note: `What the worker nodes spent on each complete ${noun} task, all its tries and its monitor together.`,
      series: series(["Tasks"]),
      panels: [
        {
          kind: "violin",
          x: groupAxis(grouping, countNotes(perGroup.map((list) => [complete(list).length]))),
          y: { label: "Time per task (s)", format: "seconds", log: true },
          groups: perGroup.map((list, category) => ({ category, series: 0, values: complete(list).flatMap((task) => taskTimeS(task) ?? []) })),
        },
      ],
    },
    {
      id: `${step}_complete_within_time`,
      section: SECTIONS.workerNodeTime,
      title: "Complete within a time",
      note: `The share of the ended ${noun} tasks that were complete after so much worker node time, all their tries and their monitor together.`,
      series: groupSeries(grouping),
      panels: withinTimePanels(perGroup.map((list) => ({ ended: list.length, times: complete(list).flatMap((task) => taskTimeS(task) ?? []) }))),
    },
    {
      id: `${step}_tries`,
      section: SECTIONS.outcome,
      title: "Complete within a number of tries",
      note: `The share of the ended ${noun} tasks that were complete after so many tries.`,
      series: groupSeries(grouping),
      panels:
        mostTries > 1
          ? [
              {
                kind: "line",
                x: { kind: "category", label: "Tries", categories: Array.from({ length: mostTries }, (_, index) => String(index + 1)) },
                y: { label: "Share of tasks", format: "percent" },
                lines: perGroup.map((list, index) => ({
                  series: index,
                  points: Array.from({ length: mostTries }, (_, tries) => sharePoint(tries, complete(list).filter((task) => triesOf(task) <= tries + 1).length, list.length)),
                })),
              },
            ]
          : [],
    },
    {
      id: `${step}_monitor_results`,
      section: SECTIONS.monitorResults,
      title: "Monitor results",
      note: `What the monitor found in the ${STEP_OUTPUT_NOUNS[step].many}: no failed rule of any vessel, or some.`,
      series: judged.series,
      panels: [{ kind: "bar", x: { kind: "category", ...groupAxis(grouping, judged.totals.map((count) => `n = ${count}`)), categories: names }, y: { label: `Share of the ${STEP_OUTPUT_NOUNS[step].many}`, format: "percent" }, bars: judged.bars }],
    },
  ]);
}

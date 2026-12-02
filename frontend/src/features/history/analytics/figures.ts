import type { MachineUse, TaskRow } from "../../../domain/cluster/historyApi";
import { jobTypeLabel } from "../../../domain/cluster/jobTypeLabels";
import type { CampaignStep, ClassView } from "../../../domain/cluster/schemas";
import { plural } from "../../campaigns/campaignFormat";
import { STEP_LABELS, STEP_OUTPUT_NOUNS } from "../historyModel";
import { jobTypesOf, measureValue, orderedWorkerNodes } from "../resourceModel";
import { encounterKey, failedRuleCount, failedRuleNames, GROUPING_AXES, SUBJECT_LABELS, type Group, type Grouping, type RuleResult, type RuleSubject, type RunFacts } from "./analyticsModel";
import type { CategoryAxis, Figure, FigureLine, FigureSeries, LinePoint, ViolinGroup } from "./figureTypes";
import { share } from "./statistics";

/** The figures of each view of the analytics, from the campaign's data. A figure without any data is left out. */

/** How many places a line over time is drawn at. */
const TIME_POINTS = 120;

const ENDED: ReadonlySet<TaskRow["state"]> = new Set(["complete", "dropped", "failed"]);

function series(names: readonly string[]): FigureSeries[] {
  return names.map((name, slot) => ({ name, slot }));
}

function sharePoint(x: number, part: number, whole: number): LinePoint {
  return { x, y: share(part, whole), detail: `${part} of ${whole}` };
}

/** "n = 36" under each category, when every series has as many there. */
function countNotes(counts: readonly (readonly number[])[]): (string | null)[] {
  return counts.map((perSeries) => (perSeries.length > 0 && perSeries.every((count) => count === perSeries[0]) ? `n = ${perSeries[0]}` : null));
}

function groupAxis(grouping: Grouping, notes?: (string | null)[]): CategoryAxis {
  return { label: GROUPING_AXES[grouping.by], categories: grouping.groups.map((group) => group.label), notes };
}

/** What there is to say about the groups of FECs: the key to the codes, a FEC in several groups, FECs in none. */
export function groupingNote(grouping: Grouping): string {
  const parts: string[] = [];
  if (grouping.by === "encounter") {
    parts.push(`A FEC counts for every type it contains (${encounterKey(grouping.groups.map((group) => group.key))}).`);
  }
  if (grouping.unknown > 0) {
    parts.push(`${plural(grouping.unknown, "FEC")} without known encounter types left out.`);
  }
  return parts.join(" ");
}

function hasData(figure: Figure): boolean {
  return figure.panels.some((panel) => (panel.kind === "violin" ? panel.groups.some((group) => group.values.length > 0) : panel.lines.some((line) => line.points.some((point) => point.y !== null))));
}

function withData(figures: readonly Figure[]): Figure[] {
  return figures.filter(hasData);
}

/** The time of the worker nodes spent on a task: its jobs of every try and its monitor. */
function taskTimeS(task: TaskRow): number | null {
  return task.total_runtime_s ?? task.runtime_s ?? null;
}

/** A group as a series is named. */
function groupName(grouping: Grouping, group: Group): string {
  return grouping.by === "vessels" ? `${group.label} vessels` : grouping.by === "role" ? `OS ${group.label}` : group.label;
}

function groupSeries(grouping: Grouping): FigureSeries[] {
  return grouping.groups.map((group, slot) => ({ name: groupName(grouping, group), slot }));
}

function inGroup<T extends { fecId: string }>(items: readonly T[], group: Group): T[] {
  return items.filter((item) => group.fecs.has(item.fecId));
}

// Overview

export interface OverviewInput {
  fecs: readonly ClassView[];
  steps: readonly CampaignStep[];
  tasks: ReadonlyMap<CampaignStep, readonly TaskRow[]>;
  grouping: Grouping;
  /** When the campaign started, and when it ended or now, in milliseconds. */
  startMs: number | null;
  endMs: number;
  machineUse: MachineUse | null;
}

function coverageFigure({ fecs, steps, grouping }: OverviewInput): Figure {
  const shown = steps.filter((step) => step !== "design_space_exploration");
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
    series: groupSeries(grouping),
    panels: [{ kind: "line", x: { kind: "category", categories: shown.map((step) => STEP_LABELS[step]) }, y: { label: "Complete of planned", format: "percent" }, lines }],
  };
}

function taskTimeFigure({ steps, tasks }: OverviewInput): Figure {
  return {
    id: "task_time_by_step",
    title: "Worker node time per task",
    note: "What the worker nodes spent on each complete task of a step: the jobs of every try and the monitor. The white dot is the median, the bar the middle half.",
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

function progressFigure({ steps, tasks, startMs, endMs }: OverviewInput): Figure {
  const start = startMs ?? endMs;
  const hours = Math.max(0, (endMs - start) / 3_600_000);
  const lines = steps.map((step, index): FigureLine => {
    const ended = (tasks.get(step) ?? [])
      .filter((task) => task.state === "complete" && task.finished_at)
      .map((task) => (Date.parse(task.finished_at as string) - start) / 3_600_000)
      .sort((a, b) => a - b);
    let count = 0;
    return {
      series: index,
      points: Array.from({ length: TIME_POINTS + 1 }, (_, at) => {
        const time = (hours * at) / TIME_POINTS;
        while (count < ended.length && ended[count]! <= time + 1e-9) {
          count += 1;
        }
        return { x: time, y: count };
      }),
    };
  });
  return {
    id: "complete_tasks_over_time",
    title: "Complete tasks over time",
    note: "How many tasks of each step were complete at a time since the campaign started.",
    series: series(steps.map((step) => STEP_LABELS[step])),
    panels: hours > 0 ? [{ kind: "line", stepped: true, x: { kind: "value", label: "Time since the start (h)", format: "hours", domain: [0, hours] }, y: { label: "Complete tasks", format: "number" }, lines }] : [],
  };
}

function machineFigures(use: MachineUse): Figure[] {
  const nodes = orderedWorkerNodes(use);
  const times = [...new Set(nodes.flatMap((node) => node.samples.map((sample) => sample.t)))].sort((a, b) => a - b);
  const samples = nodes.map((node) => new Map(node.samples.map((sample) => [sample.t, sample])));
  const hour = (t: number) => t / 3600;
  const jobTypes = jobTypesOf(use).filter((type) => nodes.some((node) => node.samples.some((sample) => (sample.campaign_jobs[type] ?? 0) > 0)));
  const time = { kind: "value" as const, label: "Time since the start (h)", format: "hours" as const, domain: [0, hour(times.at(-1) ?? 1)] as [number, number] };
  return [
    {
      id: "running_jobs_over_time",
      title: "Running jobs over time",
      note: "The jobs of this campaign that ran at the same time on all worker nodes, by job type.",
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
  ];
}

export function overviewFigures(input: OverviewInput): Figure[] {
  return withData([coverageFigure(input), taskTimeFigure(input), progressFigure(input), ...(input.machineUse ? machineFigures(input.machineUse) : [])]);
}

// A generation step

export interface GenerationInput {
  step: CampaignStep;
  tasks: readonly TaskRow[];
  grouping: Grouping;
}

export function generationFigures({ step, tasks, grouping }: GenerationInput): Figure[] {
  const noun = STEP_LABELS[step].toLowerCase();
  const ended = tasks.filter((task) => ENDED.has(task.state)).map((task) => ({ fecId: task.fec_id, task }));
  const perGroup = grouping.groups.map((group) => inGroup(ended, group).map((entry) => entry.task));
  const complete = (list: readonly TaskRow[]) => list.filter((task) => task.state === "complete");
  const triesOf = (task: TaskRow) => task.tries ?? (task.retried ? 2 : 1);
  const notes = countNotes(perGroup.map((list) => [list.length]));
  const mostTries = ended.reduce((most, entry) => Math.max(most, triesOf(entry.task)), 1);
  return withData([
    {
      id: `${step}_success`,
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
      id: `${step}_tries`,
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
  ]);
}

// Simulation

export interface SimulationInput {
  tasks: readonly TaskRow[];
  runs: readonly RunFacts[];
  /** The names of the runs of the campaign's config, by run index. */
  runNames: readonly string[];
  grouping: Grouping;
}

/** The runs of the config that some result is of, with their names. */
function runsShown(runNames: readonly string[], indexes: readonly number[]): { index: number; name: string }[] {
  return [...new Set(indexes)].sort((a, b) => a - b).map((index) => ({ index, name: runNames[index] ?? `Run ${index + 1}` }));
}

function runSeries(runs: readonly { index: number; name: string }[]): FigureSeries[] {
  return runs.map(({ index, name }) => ({ name, slot: index }));
}

export function simulationFigures({ tasks, runs, runNames, grouping }: SimulationInput): Figure[] {
  const judged = tasks.flatMap((task) => (task.verdict !== null && (task.verdict.state === "passed" || task.verdict.state === "failed") ? [{ fecId: task.fec_id, runIndex: task.run_index ?? 0, failedRules: task.verdict.failed_rules }] : []));
  const shown = runsShown(runNames, [...runs.map((run) => run.runIndex), ...judged.map((run) => run.runIndex)]);
  const names = runSeries(shown);
  const byGroup = (values: (group: Group, runIndex: number) => number[]): ViolinGroup[] => grouping.groups.flatMap((group, category) => shown.map((run, index) => ({ category, series: index, values: values(group, run.index) })));
  const runNotes = countNotes(grouping.groups.map((group) => shown.map((run) => inGroup(runs, group).filter((fact) => fact.runIndex === run.index).length)));
  const passPanel = (title: string, subject: RuleSubject) => ({
    kind: "line" as const,
    title,
    x: { kind: "category" as const, ...groupAxis(grouping) },
    y: { label: "Runs without a failed rule", format: "percent" as const },
    lines: shown.map((run, index) => ({
      series: index,
      points: grouping.groups.map((group, x) => {
        const results = inGroup(judged, group).filter((entry) => entry.runIndex === run.index);
        return sharePoint(x, results.filter((entry) => failedRuleCount(entry.failedRules, subject) === 0).length, results.length);
      }),
    })),
  });
  return withData([
    {
      id: "simulation_wall_time",
      title: "Wall time per run",
      note: "How long the simulation job of each run ran.",
      series: names,
      panels: [{ kind: "violin", x: groupAxis(grouping, runNotes), y: { label: "Wall time (s)", format: "seconds", log: true }, groups: byGroup((group, runIndex) => inGroup(runs, group).flatMap((run) => (run.runIndex === runIndex && run.wallS !== null ? [run.wallS] : []))) }],
    },
    {
      id: "simulation_real_time_factor",
      title: "Real-time factor",
      note: "Simulated seconds per second of wall time of each run.",
      series: names,
      panels: [
        {
          kind: "violin",
          x: groupAxis(grouping, runNotes),
          y: { label: "Real-time factor", format: "number", log: true },
          groups: byGroup((group, runIndex) => inGroup(runs, group).flatMap((run) => (run.runIndex === runIndex && run.realTimeFactor !== null ? [run.realTimeFactor] : []))),
        },
      ],
    },
    {
      id: "simulation_failed_rules",
      title: "Failed rules per run",
      note: "How many rules failed in a run, those of the own ship and those of the target ships: each vessel's and each pair's failed rule counts on its own.",
      series: series([SUBJECT_LABELS.own_ship, SUBJECT_LABELS.target_ships]),
      panels: [
        {
          kind: "violin",
          x: { categories: shown.map((run) => run.name), label: "Run" },
          y: { label: "Failed rules per run", format: "number" },
          groups: shown.flatMap((run, category) =>
            (["own_ship", "target_ships"] as const).map((subject, index) => ({ category, series: index, values: judged.filter((entry) => entry.runIndex === run.index).map((entry) => failedRuleCount(entry.failedRules, subject)) }))
          ),
        },
      ],
    },
    {
      id: "simulation_runs_without_failure",
      title: "Runs without a failed rule",
      note: "The share of the monitored runs in which no rule failed: of any vessel, and of the own ship.",
      series: names,
      columns: 2,
      panels: [passPanel("Any vessel", "all"), passPanel("Own ship", "own_ship")],
    },
  ]);
}

// Rules

export interface RulesInput {
  /** The step whose monitor results are shown; a simulation's results are told apart by run. */
  step: CampaignStep;
  results: readonly RuleResult[];
  runNames: readonly string[];
  subject: RuleSubject;
  grouping: Grouping;
}

/** A rule as the axes name it: its number and title, without the word "Rule" every one of them starts with. */
export function shortRuleName(rule: string): string {
  return rule.replace(/^Rule /, "");
}

export function ruleFigures({ step, results, runNames, subject, grouping }: RulesInput): Figure[] {
  const simulated = step === "simulation";
  const shown = simulated ? runsShown(runNames, results.map((result) => result.runIndex)) : [{ index: 0, name: STEP_LABELS[step] }];
  const names = runSeries(shown);
  const ofRun = (runIndex: number) => (simulated ? results.filter((result) => result.runIndex === runIndex) : results);
  const rules = failedRuleNames(results);
  const what = simulated ? "run" : STEP_OUTPUT_NOUNS[step].one;
  const who = subject === "all" ? "of any vessel" : subject === "own_ship" ? "of the own ship" : "of the target ships";
  const prefix = `rules_${step}_${subject}`;
  const ruleAxis: CategoryAxis = { label: "Rule", categories: rules.map(shortRuleName) };
  const failsRule = (list: readonly RuleResult[], rule: string) => list.filter((result) => result.failures.has(rule)).length;
  const times = results.flatMap((result) => [...result.failures.values()]);
  const longest = times.reduce((most, time) => Math.max(most, time), 0);
  return withData([
    {
      id: `${prefix}_failure_rate`,
      title: "Failed rules",
      note: `The share of the monitored ${what}s in which a rule ${who} failed. Rules that never failed are left out.`,
      series: names,
      wide: true,
      panels:
        rules.length > 0
          ? [
              {
                kind: "line",
                horizontal: true,
                x: { kind: "category", ...ruleAxis },
                y: { label: `Share of ${what}s with a failure`, format: "percent", domain: [0, Math.max(0.1, ...shown.flatMap((run) => rules.map((rule) => share(failsRule(ofRun(run.index), rule), ofRun(run.index).length) ?? 0)))] },
                lines: shown.map((run, index) => ({ series: index, points: rules.map((rule, x) => sharePoint(x, failsRule(ofRun(run.index), rule), ofRun(run.index).length)) })),
              },
            ]
          : [],
    },
    {
      id: `${prefix}_failure_time`,
      title: "Time of the first failure",
      note: `When a rule ${who} first failed in a ${what}, in seconds of the scenario.`,
      series: names,
      wide: true,
      panels:
        rules.length > 0
          ? [
              {
                kind: "violin",
                horizontal: true,
                x: ruleAxis,
                y: { label: "Time of the first failure (s)", format: "seconds" },
                groups: rules.flatMap((rule, category) => shown.map((run, index) => ({ category, series: index, values: ofRun(run.index).flatMap((result) => result.failures.get(rule) ?? []) }))),
              },
            ]
          : [],
    },
    {
      id: `${prefix}_failed_count`,
      title: `Failed rules per ${what}`,
      note: `How many rules ${who} failed in a ${what}: each vessel's and each pair's failed rule counts on its own.`,
      series: names,
      panels: [
        {
          kind: "violin",
          x: groupAxis(grouping, countNotes(grouping.groups.map((group) => shown.map((run) => inGroup(ofRun(run.index), group).length)))),
          y: { label: `Failed rules per ${what}`, format: "number" },
          groups: grouping.groups.flatMap((group, category) => shown.map((run, index) => ({ category, series: index, values: inGroup(ofRun(run.index), group).map((result) => result.failedCount) }))),
        },
      ],
    },
    {
      id: `${prefix}_failures_over_time`,
      title: "Failures over the scenario",
      note: `The share of the monitored ${what}s in which some rule ${who} had failed by a time of the scenario.`,
      series: names,
      panels:
        longest > 0
          ? [
              {
                kind: "line",
                stepped: true,
                x: { kind: "value", label: "Time of the scenario (s)", format: "seconds", domain: [0, longest] },
                y: { label: `Share of ${what}s with a failure`, format: "percent" },
                lines: shown.map((run, index) => {
                  const list = ofRun(run.index);
                  const first = list.flatMap((result) => (result.failures.size > 0 ? [Math.min(...result.failures.values())] : []));
                  return {
                    series: index,
                    points: Array.from({ length: TIME_POINTS + 1 }, (_, at) => {
                      const time = (longest * at) / TIME_POINTS;
                      return sharePoint(time, first.filter((failedAt) => failedAt <= time).length, list.length);
                    }),
                  };
                }),
              },
            ]
          : [],
    },
    {
      id: `${prefix}_failure_rate_by_group`,
      title: "Failed rules by group",
      note: `The share of the monitored ${what}s in which each rule ${who} failed, by group of FECs.`,
      series: names,
      columns: 4,
      wide: true,
      panels: rules.map((rule) => ({
        kind: "line",
        title: shortRuleName(rule),
        x: { kind: "category", ...groupAxis(grouping) },
        y: { label: `Share of ${what}s`, format: "percent" },
        lines: shown.map((run, index) => ({
          series: index,
          points: grouping.groups.map((group, x) => {
            const list = inGroup(ofRun(run.index), group);
            return sharePoint(x, failsRule(list, rule), list.length);
          }),
        })),
      })),
    },
  ]);
}

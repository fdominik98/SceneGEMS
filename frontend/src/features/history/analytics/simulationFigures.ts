import type { TaskRow } from "../../../domain/cluster/historyApi";
import { generatedFecLabel } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { failedRuleCount, SUBJECT_LABELS, type Group, type Grouping, type RuleSubject, type RunFacts } from "./analyticsModel";
import { countNotes, groupAxis, groupName, inGroup, runSeries, runsShown, series, sharePoint, STATE_SERIES, withData } from "./figureParts";
import { SECTIONS } from "./figureSections";
import type { BarPanel, Figure, FigureSeries, ViolinGroup } from "./figureTypes";

/** The figures of the simulation. A figure without any data is left out. */

/** Whose rules failed in a run; the vessels have the colors they have in the other figures. */
const RESULT_SERIES = {
  none: STATE_SERIES.passed,
  targetShips: { name: "Only target ships failed", slot: 1, state: true },
  ownShip: { name: "Own ship failed", slot: 0, state: true },
  unmonitored: STATE_SERIES.unmonitored,
} as const satisfies Record<string, FigureSeries>;

export interface SimulationInput {
  tasks: readonly TaskRow[];
  runs: readonly RunFacts[];
  /** The names of the runs of the campaign's config, by run index. */
  runNames: readonly string[];
  grouping: Grouping;
}

export function simulationFigures({ tasks, runs, runNames, grouping }: SimulationInput): Figure[] {
  const results = tasks.flatMap((task) => (task.verdict === null ? [] : [{ fecId: task.fec_id, runIndex: task.run_index ?? 0, monitored: task.verdict.state !== "unmonitored", failedRules: task.verdict.failed_rules }]));
  const judged = results.filter((result) => result.monitored);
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
  const failedBy = (result: (typeof results)[number]): keyof typeof RESULT_SERIES =>
    !result.monitored ? "unmonitored" : failedRuleCount(result.failedRules, "own_ship") > 0 ? "ownShip" : result.failedRules.length > 0 ? "targetShips" : "none";
  // One legend for the panels of all runs: what some run has any of
  const kinds = (Object.keys(RESULT_SERIES) as (keyof typeof RESULT_SERIES)[]).filter((kind) => results.some((result) => failedBy(result) === kind));
  const resultPanel = (run: { index: number; name: string }): BarPanel => {
    const perGroup = grouping.groups.map((group) => inGroup(results, group).filter((result) => result.runIndex === run.index));
    return {
      kind: "bar",
      title: shown.length > 1 ? run.name : undefined,
      x: { kind: "category", ...groupAxis(grouping), categories: grouping.groups.map((group) => groupName(grouping, group)) },
      y: { label: "Share of the runs", format: "percent" },
      bars: kinds.map((kind, index) => ({
        series: index,
        points: perGroup.map((list, x) => {
          const count = list.filter((result) => failedBy(result) === kind).length;
          return { ...sharePoint(x, count, list.length), label: String(count) };
        }),
      })),
    };
  };
  const timed = runs.filter((run) => run.wallS !== null && run.simulatedS !== null);
  return withData([
    {
      id: "simulation_results",
      section: SECTIONS.monitorResults,
      title: "Whose rules failed",
      note: "The runs by whose rules the monitor saw fail: the own ship's (a rule of an encounter of its own counts for it), only target ships' or none. The numbers are runs.",
      series: kinds.map((kind) => RESULT_SERIES[kind]),
      columns: 2,
      wide: shown.length > 1,
      panels: shown.map(resultPanel),
    },
    {
      id: "simulation_wall_time",
      section: SECTIONS.runTime,
      title: "Wall time per run",
      note: "How long the simulation job of each run ran.",
      series: names,
      panels: [{ kind: "violin", x: groupAxis(grouping, runNotes), y: { label: "Wall time (s)", format: "seconds", log: true }, groups: byGroup((group, runIndex) => inGroup(runs, group).flatMap((run) => (run.runIndex === runIndex && run.wallS !== null ? [run.wallS] : []))) }],
    },
    {
      id: "simulation_real_time_factor",
      section: SECTIONS.runTime,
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
      id: "simulation_time_scatter",
      section: SECTIONS.runTime,
      title: "Simulated time and wall time",
      note: "Every run by how long its scenario is and how long its simulation job ran.",
      series: names,
      panels: [
        {
          kind: "scatter",
          x: { label: "Simulated time (s)", format: "seconds", log: true },
          y: { label: "Wall time (s)", format: "seconds", log: true },
          points: timed.map((run) => ({ series: shown.findIndex((entry) => entry.index === run.runIndex), x: run.simulatedS!, y: run.wallS!, name: generatedFecLabel(run.fecId) })),
        },
      ],
    },
    {
      id: "simulation_failed_rules",
      section: SECTIONS.monitorResults,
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
      section: SECTIONS.monitorResults,
      title: "Runs without a failed rule",
      note: "The share of the monitored runs in which no rule failed: of any vessel, and of the own ship.",
      series: names,
      columns: 2,
      panels: [passPanel("Any vessel", "all"), passPanel("Own ship", "own_ship")],
    },
  ]);
}

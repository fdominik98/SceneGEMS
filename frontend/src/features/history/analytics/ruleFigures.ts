import type { CampaignStep } from "../../../domain/cluster/schemas";
import { STEP_LABELS, STEP_OUTPUT_NOUNS } from "../historyModel";
import { failedRuleNames, type Grouping, type RuleResult, type RuleSubject } from "./analyticsModel";
import { countNotes, groupAxis, inGroup, runSeries, runsShown, series, sharePoint, TIME_POINTS, withData } from "./figureParts";
import type { CategoryAxis, Figure, MapCell, MapPanel } from "./figureTypes";
import { share } from "./statistics";

/** The figures of the monitor results of a step. A figure without any data is left out. */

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
  // The runs beside each other, each a panel under its name
  const runPanels = (panel: (run: { index: number; name: string }) => Omit<MapPanel, "kind" | "title">): MapPanel[] => shown.map((run) => ({ kind: "map", title: shown.length > 1 ? run.name : undefined, ...panel(run) }));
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
      gridKey: "rules_failure_rate_by_group",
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
    {
      id: `${prefix}_failure_map`,
      gridKey: "rules_failure_map",
      title: "Failed rules by group, as a map",
      note: `The share of the monitored ${what}s in which each rule ${who} failed, by group of FECs: the stronger the color, the more.`,
      series: series([`Share of ${what}s with a failure`]),
      columns: 2,
      wide: true,
      panels: runPanels((run) => ({
        rows: { categories: rules.map(shortRuleName) },
        columns: { label: groupAxis(grouping).label, categories: grouping.groups.map((group) => group.label) },
        value: { label: `Share of ${what}s with a failure`, format: "percent" },
        cells: rules.flatMap((rule, row) =>
          grouping.groups.map((group, column): MapCell => {
            const list = inGroup(ofRun(run.index), group);
            const failed = failsRule(list, rule);
            return { row, column, value: share(failed, list.length), detail: `${failed} of ${list.length}` };
          })
        ),
      })),
    },
    {
      id: `${prefix}_failed_together`,
      gridKey: "rules_failed_together",
      title: "Rules that fail together",
      note: `Of the ${what}s in which the rule of a row failed, the share in which the rule of a column failed too. The columns are the rules of the rows by their numbers.`,
      series: series(["Share with both failed"]),
      columns: 2,
      wide: true,
      panels:
        rules.length > 1
          ? runPanels((run) => ({
              rows: { categories: rules.map((rule, index) => `${index + 1}. ${shortRuleName(rule)}`) },
              columns: { label: "Rule that failed too", categories: rules.map((_, index) => String(index + 1)) },
              value: { label: "Share with both failed", format: "percent" },
              cells: rules.flatMap((rule, row) => {
                const failed = ofRun(run.index).filter((result) => result.failures.has(rule));
                return rules.flatMap((other, column): MapCell[] => {
                  const both = failsRule(failed, other);
                  return row === column ? [] : [{ row, column, value: share(both, failed.length), name: shortRuleName(other), detail: `${both} of ${failed.length}` }];
                });
              }),
            }))
          : [],
    },
  ]);
}

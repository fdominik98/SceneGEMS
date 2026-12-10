import type { CampaignStep } from "../../../domain/cluster/schemas";
import { STEP_LABELS, STEP_OUTPUT_NOUNS } from "../historyModel";
import { failedRuleNames, type Grouping, type RuleResult, type RuleSubject, type ScenarioScope } from "./analyticsModel";
import { countNotes, groupAxis, inGroup, runSeries, runsShown, series, sharePoint, TIME_POINTS, withData } from "./figureParts";
import { inSections, RULE_SECTIONS, SECTIONS } from "./figureSections";
import type { CategoryAxis, Figure, FigureSeries, LinePanel, MapCell, MapPanel } from "./figureTypes";
import { share } from "./statistics";

/** The figures of the monitor results of a step. A figure without any data is left out. */

export interface RulesInput {
  /** The step whose monitor results are shown; a simulation's results are told apart by run. */
  step: CampaignStep;
  /** The monitor results of every scenario, valid or not. */
  results: readonly RuleResult[];
  runNames: readonly string[];
  subject: RuleSubject;
  /** Whether the figures count every monitor result or only those of the valid scenarios, in which no target ship failed a rule. */
  scenarios: ScenarioScope;
  grouping: Grouping;
  /** The rules of the step that are left out of every figure, which the results already leave out; none by default. */
  leftOut?: readonly string[];
}

/** A rule as the axes name it: its number and title, without the word "Rule" every one of them starts with. */
export function shortRuleName(rule: string): string {
  return rule.replace(/^Rule /, "");
}

/** The monitor results the figures count: of the valid scenarios alone, when only those are chosen. */
export function countedResults(results: readonly RuleResult[], scenarios: ScenarioScope): RuleResult[] {
  return scenarios === "valid" ? results.filter((result) => !result.targetShipsFailed) : [...results];
}

export function ruleFigures({ step, results: every, runNames, subject, scenarios, grouping, leftOut = [] }: RulesInput): Figure[] {
  const validOnly = scenarios === "valid";
  const results = countedResults(every, scenarios);
  const simulated = step === "simulation";
  const shown = simulated ? runsShown(runNames, every.map((result) => result.runIndex)) : [{ index: 0, name: STEP_LABELS[step] }];
  const names = runSeries(shown);
  const ofRun = (runIndex: number) => (simulated ? results.filter((result) => result.runIndex === runIndex) : results);
  const rules = failedRuleNames(results);
  const what = simulated ? "run" : STEP_OUTPUT_NOUNS[step].one;
  /** What is counted: a run, or a valid run. */
  const one = validOnly ? `valid ${what}` : what;
  const counted = validOnly ? `valid ${what}s` : `monitored ${what}s`;
  const who = subject === "all" ? "of any vessel" : subject === "own_ship" ? "of the own ship" : "of the target ships";
  // A figure of some of the rules is saved under a name of its own
  const chosen = leftOut.length > 0 ? "_chosen_rules" : "";
  const prefix = `rules_${step}_${subject}${validOnly ? "_valid" : ""}${chosen}`;
  // The results of each run: all of them, then those of each group
  const byCategory = shown.map((run) => [ofRun(run.index), ...grouping.groups.map((group) => inGroup(ofRun(run.index), group))]);
  const ruleAxis: CategoryAxis = { label: "Rule", categories: rules.map(shortRuleName) };
  const failsRule = (list: readonly RuleResult[], rule: string) => list.filter((result) => result.failures.has(rule)).length;
  // The runs beside each other, each a panel under its name
  const runPanels = (panel: (run: { index: number; name: string }) => Omit<MapPanel, "kind" | "title">): MapPanel[] => shown.map((run) => ({ kind: "map", title: shown.length > 1 ? run.name : undefined, ...panel(run) }));
  const times = results.flatMap((result) => [...result.failures.values()]);
  const longest = times.reduce((most, time) => Math.max(most, time), 0);
  // Under the headings of what they tell: which scenarios count, how often rules fail, which ones and when
  const figures: Figure[] = [
    ...(validOnly ? validityFigures({ step, every, shown, names, grouping, what, who, subject, chosen }) : []),
    {
      id: `${prefix}_any_failure`,
      section: SECTIONS.failures,
      title: `${one.charAt(0).toUpperCase()}${one.slice(1)}s with a failed rule`,
      note: `The share of the ${counted} in which some rule ${who} failed${leftOut.length > 0 ? ", of the rules counted" : ""}: of all FECs, and by group of FECs.`,
      series: names,
      panels: [
        {
          kind: "line",
          x: {
            kind: "category",
            ...groupAxis(grouping),
            categories: ["All", ...grouping.groups.map((group) => group.label)],
            notes: countNotes((byCategory[0] ?? []).map((_, at) => byCategory.map((lists) => lists[at]!.length))),
          },
          y: { label: `Share of ${one}s with a failure`, format: "percent", domain: [0, 1] },
          lines: byCategory.map((lists, index) => ({ series: index, points: lists.map((list, x) => sharePoint(x, list.filter((result) => result.failures.size > 0).length, list.length)) })),
        },
      ],
    },
    {
      id: `${prefix}_failure_rate`,
      section: SECTIONS.eachRule,
      title: "Failed rules",
      note: `The share of the ${counted} in which a rule ${who} failed. Rules that never failed are left out.`,
      series: names,
      wide: true,
      panels:
        rules.length > 0
          ? [
              {
                kind: "line",
                horizontal: true,
                x: { kind: "category", ...ruleAxis },
                y: { label: `Share of ${one}s with a failure`, format: "percent", domain: [0, Math.max(0.1, ...shown.flatMap((run) => rules.map((rule) => share(failsRule(ofRun(run.index), rule), ofRun(run.index).length) ?? 0)))] },
                lines: shown.map((run, index) => ({ series: index, points: rules.map((rule, x) => sharePoint(x, failsRule(ofRun(run.index), rule), ofRun(run.index).length)) })),
              },
            ]
          : [],
    },
    {
      id: `${prefix}_failure_time`,
      section: SECTIONS.failureTimes,
      title: "Time of the first failure",
      note: `When a rule ${who} first failed in a ${one}, in seconds of the scenario.`,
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
      section: SECTIONS.failures,
      title: `Failed rules per ${one}`,
      note: `How many rules ${who} failed in a ${one}: each vessel's and each pair's failed rule counts on its own.`,
      series: names,
      panels: [
        {
          kind: "violin",
          x: groupAxis(grouping, countNotes(grouping.groups.map((group) => shown.map((run) => inGroup(ofRun(run.index), group).length)))),
          y: { label: `Failed rules per ${one}`, format: "number" },
          groups: grouping.groups.flatMap((group, category) => shown.map((run, index) => ({ category, series: index, values: inGroup(ofRun(run.index), group).map((result) => result.failedCount) }))),
        },
      ],
    },
    {
      id: `${prefix}_failures_over_time`,
      section: SECTIONS.failureTimes,
      title: "Failures over the scenario",
      note: `The share of the ${counted} in which some rule ${who} had failed by a time of the scenario.`,
      series: names,
      panels:
        longest > 0
          ? [
              {
                kind: "line",
                stepped: true,
                x: { kind: "value", label: "Time of the scenario (s)", format: "seconds", domain: [0, longest] },
                y: { label: `Share of ${one}s with a failure`, format: "percent" },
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
      section: SECTIONS.eachRule,
      gridKey: "rules_failure_rate_by_group",
      title: "Failed rules by group",
      note: `The share of the ${counted} in which each rule ${who} failed, by group of FECs.`,
      series: names,
      columns: 4,
      wide: true,
      panels: rules.map((rule) => ({
        kind: "line",
        title: shortRuleName(rule),
        x: { kind: "category", ...groupAxis(grouping) },
        y: { label: `Share of ${one}s`, format: "percent" },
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
      section: SECTIONS.eachRule,
      gridKey: "rules_failure_map",
      title: "Failed rules by group, as a map",
      note: `The share of the ${counted} in which each rule ${who} failed, by group of FECs: the stronger the color, the more.`,
      series: series([`Share of ${one}s with a failure`]),
      columns: 2,
      wide: true,
      panels: runPanels((run) => ({
        rows: { categories: rules.map(shortRuleName) },
        columns: { label: groupAxis(grouping).label, categories: grouping.groups.map((group) => group.label) },
        value: { label: `Share of ${one}s with a failure`, format: "percent" },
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
      section: SECTIONS.eachRule,
      gridKey: "rules_failed_together",
      title: "Rules that fail together",
      note: `Of the ${one}s in which the rule of a row failed, the share in which the rule of a column failed too. The columns are the rules of the rows by their numbers.`,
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
  ];
  return inSections(withData(figures), RULE_SECTIONS);
}

interface ValidityInput {
  step: CampaignStep;
  /** The monitor results of every scenario. */
  every: readonly RuleResult[];
  shown: readonly { index: number; name: string }[];
  names: FigureSeries[];
  subject: RuleSubject;
  grouping: Grouping;
  /** What a monitor result is of, and whose rules count, as the notes say it. */
  what: string;
  who: string;
  /** What the ids end with when some rules are left out. */
  chosen: string;
}

/** How many of the scenarios are valid, and how often the subject's rules failed in them against in the others. */
function validityFigures({ step, every, shown, names, subject, grouping, what, who, chosen }: ValidityInput): Figure[] {
  const ofRun = (runIndex: number) => (step === "simulation" ? every.filter((result) => result.runIndex === runIndex) : [...every]);
  const kinds = [
    { name: `Valid ${what}s`, valid: true },
    { name: `Other ${what}s`, valid: false },
  ];
  const ofKind = (list: readonly RuleResult[], valid: boolean) => list.filter((result) => result.targetShipsFailed !== valid);
  const rules = failedRuleNames(every);
  return [
    {
      id: `rules_${step}_valid_scenarios${chosen}`,
      section: SECTIONS.validScenarios,
      title: `Valid ${what}s`,
      note: `The share of the monitored ${what}s in which no target ship failed a rule, by group of FECs. The other figures count only these.`,
      series: names,
      panels: [
        {
          kind: "line",
          x: { kind: "category", ...groupAxis(grouping, countNotes(grouping.groups.map((group) => shown.map((run) => inGroup(ofRun(run.index), group).length)))) },
          y: { label: `Share of ${what}s that are valid`, format: "percent", domain: [0, 1] },
          lines: shown.map((run, index) => ({
            series: index,
            points: grouping.groups.map((group, x) => {
              const list = inGroup(ofRun(run.index), group);
              return sharePoint(x, ofKind(list, true).length, list.length);
            }),
          })),
        },
      ],
    },
    {
      id: `rules_${step}_${subject}_valid_against_other${chosen}`,
      section: SECTIONS.validScenarios,
      gridKey: "rules_valid_against_other",
      title: `Failed rules in valid and other ${what}s`,
      note: `The share of the valid ${what}s, and of the others in which some target ship failed a rule, in which each rule ${who} failed.`,
      series: series(kinds.map((kind) => kind.name)),
      columns: 2,
      wide: true,
      // In a valid scenario no rule of the target ships fails, so there is nothing to compare for them
      panels:
        subject === "target_ships" || rules.length === 0
          ? []
          : shown.map(
              (run): LinePanel => ({
                kind: "line",
                title: shown.length > 1 ? run.name : undefined,
                horizontal: true,
                x: { kind: "category", label: "Rule", categories: rules.map(shortRuleName) },
                y: { label: `Share of ${what}s with a failure`, format: "percent" },
                lines: kinds.map((kind, index) => {
                  const list = ofKind(ofRun(run.index), kind.valid);
                  return { series: index, points: rules.map((rule, x) => sharePoint(x, list.filter((result) => result.failures.has(rule)).length, list.length)) };
                }),
              })
            ),
    },
  ];
}

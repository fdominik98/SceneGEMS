import type { Figure } from "./figureTypes";

/** The headings the figures of a view are under: each tells one thing, and a view shows them in the order of its list below. */

export const SECTIONS = {
  // The overview
  tasksByState: "Tasks by state",
  fecs: "FECs",
  monitorResults: "Monitor results",
  progress: "Progress over time",
  timePerStep: "Time per step",
  workerNodes: "Worker nodes",
  // A step
  outcome: "Outcome of the tasks",
  vessels: "Vessels",
  encounter: "Encounter at the start",
  motion: "Motion through time",
  approach: "Approach to the own ship",
  runTime: "Run time",
  workerNodeTime: "Worker node time",
  // The rules
  validScenarios: "Valid scenarios",
  failures: "Failures",
  eachRule: "Each rule",
  failureTimes: "When rules fail",
} as const;

export type Section = (typeof SECTIONS)[keyof typeof SECTIONS];

/** What the campaign did, how well and when, then what it cost. */
export const OVERVIEW_SECTIONS: readonly Section[] = [SECTIONS.tasksByState, SECTIONS.fecs, SECTIONS.monitorResults, SECTIONS.progress, SECTIONS.timePerStep, SECTIONS.workerNodes];

/** How the tasks ended and what the monitor found, what the outputs are like, then what they cost. */
export const STEP_SECTIONS: readonly Section[] = [
  SECTIONS.outcome,
  SECTIONS.monitorResults,
  SECTIONS.vessels,
  SECTIONS.encounter,
  SECTIONS.motion,
  SECTIONS.approach,
  SECTIONS.runTime,
  SECTIONS.workerNodeTime,
];

/** Which scenarios count, how often rules fail, which ones, and when. */
export const RULE_SECTIONS: readonly Section[] = [SECTIONS.validScenarios, SECTIONS.failures, SECTIONS.eachRule, SECTIONS.failureTimes];

/** The figures in the order of their sections, those of one section in their own order; a figure of another section or of none after them. */
export function inSections(figures: readonly Figure[], order: readonly string[]): Figure[] {
  const rank = (figure: Figure) => {
    const at = figure.section === undefined ? -1 : order.indexOf(figure.section);
    return at < 0 ? order.length : at;
  };
  return figures
    .map((figure, index) => ({ figure, index, rank: rank(figure) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.figure);
}

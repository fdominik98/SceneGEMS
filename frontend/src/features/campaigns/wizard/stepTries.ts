import type { CampaignStep } from "../../../domain/cluster/schemas";
import { CAMPAIGN_STEP_LABELS, inputKindOf, normalizeSteps, runsStep } from "./stepPlan";
import { DEFAULT_FAILURE_BUDGET, DEFAULT_REPLICAS, type WizardDraft } from "./wizardState";

/**
 * Which tasks a draft's campaign runs: the steps with their replicas, the monitors and the calibration they have
 * beyond the steps, and how often each task may be tried with which time limit. Pure, so the config builder, the
 * checks, the step pages, the campaign map and the review read the same answers.
 */

export function monitorsScenes(draft: WizardDraft): boolean {
  return runsStep(draft.steps, "scene_generation") && draft.sceneMonitor === "post_hoc";
}

export function monitorsTrajectories(draft: WizardDraft): boolean {
  return runsStep(draft.steps, "trajectory_generation") && draft.trajectoryMonitor === "post_hoc";
}

/** Whether a run is judged by the post hoc monitor, a task of its own (the live monitor works inside the run). */
export function monitorsRuns(draft: WizardDraft): boolean {
  return runsStep(draft.steps, "simulation") && draft.runs.some((run) => run.monitor === "post_hoc");
}

/** Whether a run is repeated, which the calibration measures. */
export function calibrates(draft: WizardDraft): boolean {
  return runsStep(draft.steps, "simulation") && draft.runs.some((run) => (run.repeats ?? 1) > 1);
}

/** The tries a failure budget gives a task: the first one and the new ones; the control node's default while the box is empty. */
export function triesOf(failureBudget: number | null): number {
  return (failureBudget ?? DEFAULT_FAILURE_BUDGET) + 1;
}

/** A step's replicas; the control node's default while the box is empty. */
export function replicasOf(replicas: number | null): number {
  return replicas ?? DEFAULT_REPLICAS;
}

/** The tasks of one step the campaign runs, with their replicas, tries and time limits. */
export interface StepTasks {
  step: CampaignStep;
  label: string;
  replicas: number;
  /** The tasks of the step each FEC (each item) gets; null for the edge case generation, which is what finds the FECs. */
  perFec: number | null;
  /** The edge case generation's tasks in all, its scopes times its replicas; null for the other steps. */
  inAll: number | null;
  /** The tries each task of the step, its monitor and its calibration may take. */
  tries: number;
  /** The time limit of each try as the review words it: the step's, then its monitor's and the calibration's. */
  timeouts: string[];
}

function seconds(value: number | null): string {
  return value === null ? "not set" : `${value} s`;
}

/** The campaign's steps in chain order. A step's tasks per FEC are its replicas for every task of the step before. */
export function stepTasks(draft: WizardDraft): StepTasks[] {
  const { edgeCaseGeneration, scenes, trajectories, execution } = draft;
  const rows: StepTasks[] = [];
  // The tasks of the step before, per FEC: one before the first step that runs per FEC
  let perFec = 1;
  const add = (step: CampaignStep, replicas: number | null, failureBudget: number | null, timeouts: string[], configs = 1) => {
    const own = replicasOf(replicas);
    perFec *= own * configs;
    rows.push({ step, label: CAMPAIGN_STEP_LABELS[step], replicas: own, perFec, inAll: null, tries: triesOf(failureBudget), timeouts });
  };
  if (runsStep(draft.steps, "edge_case_generation")) {
    const replicas = replicasOf(edgeCaseGeneration.replicas);
    rows.push({
      step: "edge_case_generation",
      label: CAMPAIGN_STEP_LABELS.edge_case_generation,
      replicas,
      perFec: null,
      inAll: edgeCaseGeneration.scopes.length * replicas,
      tries: triesOf(edgeCaseGeneration.failureBudget),
      timeouts: [seconds(edgeCaseGeneration.timeoutS)],
    });
  }
  if (runsStep(draft.steps, "scene_generation")) {
    add("scene_generation", scenes.replicas, scenes.failureBudget, [seconds(scenes.timeoutS), ...(monitorsScenes(draft) ? [`monitor ${seconds(scenes.monitorTimeoutS)}`] : [])]);
  }
  if (runsStep(draft.steps, "trajectory_generation")) {
    add("trajectory_generation", trajectories.replicas, trajectories.failureBudget, [
      seconds(trajectories.timeoutS),
      ...(monitorsTrajectories(draft) ? [`monitor ${seconds(trajectories.monitorTimeoutS)}`] : []),
    ]);
  }
  if (runsStep(draft.steps, "simulation")) {
    const timeouts = [
      execution.timeoutS === null ? "each stack's own default" : seconds(execution.timeoutS),
      ...(monitorsRuns(draft) ? [`monitor ${seconds(execution.monitorTimeoutS)}`] : []),
      ...(calibrates(draft) ? [`calibration ${seconds(execution.calibrationTimeoutS)}`] : []),
    ];
    add("simulation", execution.replicas, execution.failureBudget, timeouts, draft.runs.length);
  }
  return rows;
}

/** "a", "a and b", "a, b and c". */
export function listed(parts: readonly string[]): string {
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts.join("");
}

/** What the tasks of the first step are planned for: a FEC, a FEC the edge case generation finds, or an input item. */
export function plannedUnit(draft: WizardDraft): string {
  switch (inputKindOf(normalizeSteps(draft.steps))) {
    case "generated":
      return "generated FEC";
    case "catalog_or_scenarios":
      return "FEC";
    default:
      return "item";
  }
}

/**
 * The tasks planned for each FEC in words ("2 scene generation, 6 trajectory generation and 24 simulation tasks per
 * FEC"), step by step the numbers of the review's table. Null for an edge case generation alone.
 */
export function plannedPerFec(draft: WizardDraft): string | null {
  const steps = stepTasks(draft).flatMap((row) => (row.perFec === null ? [] : [{ count: row.perFec, text: `${row.perFec} ${row.label.toLowerCase()}` }]));
  if (steps.length === 0) {
    return null;
  }
  const noun = steps.length === 1 && steps[0].count === 1 ? "task" : "tasks";
  return `${listed(steps.map((step) => step.text))} ${noun} per ${plannedUnit(draft)}`;
}

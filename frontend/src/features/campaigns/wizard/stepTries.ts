import type { CampaignStep } from "../../../domain/cluster/schemas";
import { plural } from "../campaignFormat";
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
  /** The tasks each task of the step before gets (the first step: each FEC): the replicas, for the simulation times the run configs. Null for the exploration. */
  perParent: number | null;
  /** The tasks of the step each FEC (each item) gets; null for the exploration, which is what finds the FECs. */
  perFec: number | null;
  /** The exploration's tasks in all, its scopes times its replicas; null for the other steps. */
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
  const { exploration, scenes, trajectories, execution } = draft;
  const rows: StepTasks[] = [];
  // The tasks of the step before, per FEC: one before the first step that runs per FEC
  let perFec = 1;
  const add = (step: CampaignStep, replicas: number | null, failureBudget: number | null, timeouts: string[], configs = 1) => {
    const own = replicasOf(replicas);
    perFec *= own * configs;
    rows.push({ step, label: CAMPAIGN_STEP_LABELS[step], replicas: own, perParent: own * configs, perFec, inAll: null, tries: triesOf(failureBudget), timeouts });
  };
  if (runsStep(draft.steps, "design_space_exploration")) {
    const replicas = replicasOf(exploration.replicas);
    rows.push({
      step: "design_space_exploration",
      label: CAMPAIGN_STEP_LABELS.design_space_exploration,
      replicas,
      perParent: null,
      perFec: null,
      inAll: exploration.scopes.length * replicas,
      tries: triesOf(exploration.failureBudget),
      timeouts: [seconds(exploration.timeoutS)],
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

/** What the tasks of a step that runs per FEC are called, one and many. */
const TASK_NOUNS: Partial<Record<CampaignStep, [string, string]>> = {
  scene_generation: ["scene", "scenes"],
  trajectory_generation: ["trajectory set", "trajectory sets"],
  simulation: ["run", "runs"],
};

/** What the tasks of the first step are planned for: a FEC, a FEC the exploration finds, or an input item. */
export function plannedUnit(draft: WizardDraft): string {
  switch (inputKindOf(normalizeSteps(draft.steps))) {
    case "explored":
      return "explored FEC";
    case "catalog_or_scenarios":
      return "FEC";
    default:
      return "item";
  }
}

/**
 * The tasks planned for each FEC in words, one factor per step ("2 scenes x 3 trajectory sets x 4 runs per FEC");
 * the runs of a trajectory set are the replicas of every run config. Null for an exploration alone.
 */
export function plannedPerFec(draft: WizardDraft): string | null {
  const factors = stepTasks(draft).flatMap((row) => {
    const nouns = TASK_NOUNS[row.step];
    return nouns && row.perParent !== null ? [plural(row.perParent, nouns[0], nouns[1])] : [];
  });
  return factors.length > 0 ? `${factors.join(" x ")} per ${plannedUnit(draft)}` : null;
}

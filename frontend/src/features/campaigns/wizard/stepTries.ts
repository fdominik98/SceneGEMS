import { runsStep } from "./stepPlan";
import { DEFAULT_FAILURE_BUDGET, type WizardDraft } from "./wizardState";

/**
 * Which tasks a draft's campaign has beyond the steps themselves (the monitors and the calibration), and how
 * often each task may be tried with which time limit. Pure, so the config builder, the checks, the step pages
 * and the review read the same answers.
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

/** One kind of task the campaign runs, with its tries and the time limit of each. */
export interface TaskTries {
  task: string;
  tries: number;
  /** The time limit of each try as the review words it. */
  timeout: string;
}

function seconds(value: number | null): string {
  return value === null ? "not set" : `${value} s`;
}

/** The tasks of the campaign in chain order: each step it runs, then the step's monitor and the calibration where there are any. */
export function taskTries(draft: WizardDraft): TaskTries[] {
  const rows: TaskTries[] = [];
  const add = (task: string, failureBudget: number | null, timeout: string) => rows.push({ task, tries: triesOf(failureBudget), timeout });
  const { exploration, scenes, trajectories, execution } = draft;
  if (runsStep(draft.steps, "design_space_exploration")) {
    add("Design space exploration", exploration.failureBudget, seconds(exploration.timeoutS));
  }
  if (runsStep(draft.steps, "scene_generation")) {
    add("Scene generation", scenes.failureBudget, seconds(scenes.timeoutS));
  }
  if (monitorsScenes(draft)) {
    add("Scene monitor", scenes.failureBudget, seconds(scenes.monitorTimeoutS));
  }
  if (runsStep(draft.steps, "trajectory_generation")) {
    add("Trajectory generation", trajectories.failureBudget, seconds(trajectories.timeoutS));
  }
  if (monitorsTrajectories(draft)) {
    add("Trajectory monitor", trajectories.failureBudget, seconds(trajectories.monitorTimeoutS));
  }
  if (runsStep(draft.steps, "simulation")) {
    add("Simulation run", execution.failureBudget, execution.timeoutS === null ? "each stack's own default" : seconds(execution.timeoutS));
  }
  if (monitorsRuns(draft)) {
    add("Run monitor", execution.failureBudget, seconds(execution.monitorTimeoutS));
  }
  if (calibrates(draft)) {
    add("Calibration", execution.failureBudget, seconds(execution.calibrationTimeoutS));
  }
  return rows;
}

import type { CatalogParameter } from "../../../domain/cluster/campaignApi";

/**
 * The words of the wizard's tooltips that are built from data: a catalog description as a sentence, a catalog
 * parameter's bounds and default, the monitor choice after a generation step. Pure, so the fields and the tests
 * read the same text.
 */

/** A catalog description ("time step of the generated trajectories") as a sentence of a tooltip. */
export function sentence(text: string | null | undefined): string {
  const trimmed = (text ?? "").trim();
  if (!trimmed) {
    return "";
  }
  const capital = trimmed[0].toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/** The steps whose tasks have replicas, a timeout and a failure budget, as the wizard's pages are named. */
export type LimitedStep = "edgeCaseGeneration" | "scenes" | "trajectories" | "runs";

/** What the replicas of a step do. */
export const REPLICA_TIPS: Record<LimitedStep, string> = {
  edgeCaseGeneration:
    "The replicas of the edge case generation task of each scope: the same task again, each with a different seed. They help when the FEC cap or the timeout cuts an edge case generation short, as another seed can find other FECs; a FEC found twice is a FEC of each, and its later tasks run twice. The later steps start for the FECs of a replica as soon as it ends. Replicas may run on different machines.",
  scenes:
    "The replicas of the scene generation task of each FEC: the same task again, each with a different seed. Every replica goes on by itself, with tries of its own and its own tasks of the later steps, and none waits for another. Replicas may run on different machines.",
  trajectories:
    "The replicas of the trajectory generation task of each scene: the same task again, each with a different seed. Every replica goes on by itself, with tries of its own and its own runs. The straight generator draws no random numbers, so its replicas come out the same.",
  runs: "The replicas of the simulation task of each run on each trajectory set: the same task again, each with a different seed. Repeats differ: they run the same seed again, for the repeatability calibration. Where the seed does not change a stack's result, every replica gives the same one.",
};

export const MONITOR_REPLICAS_TIP = "A monitor judges each output once and would give the same result again, so it always has one replica.";

/** What a run's repeats do, and how they differ from the replicas. */
export const REPEATS_TIP =
  "How many times each replica of the run is simulated with the same seed. More than one measures how repeatable a bounded stack is (its calibration); each repeat is a run of its own in the results. Replicas differ: each of them takes another seed.";

/** What the timeout of a step does. */
export const TIMEOUT_TIPS: Record<LimitedStep, string> = {
  edgeCaseGeneration: "How long one try of the edge case generation of one scope may take, in seconds. It then ends with the FECs found so far, which counts as a success; only a try without any FEC fails.",
  scenes: "How long one try of the scene generator may sample for one scene, in seconds. A scene that does not satisfy its FEC when the time is up is not valid, and the try fails.",
  trajectories: "How long one try of the trajectory generation may take, in seconds. The search then stops and returns its best plan; a plan cut short is not complete, and the try fails.",
  runs: "How long one try of each run may take, in seconds. Empty: each stack's own default, 600 s on the kinematic layer and 1800 s on ArduPilot SITL and Gazebo.",
};

/** What the failure budget of a step does: which tasks start over, how often, and what happens when the last try fails. */
export const FAILURE_BUDGET_TIPS: Record<LimitedStep, string> = {
  edgeCaseGeneration:
    "How many new tries an edge case generation that fails or finds no FEC in time gets, each with the same timeout and a new seed; every scope and replica has its own. One that ends because there is nothing to find is not tried again.",
  scenes:
    "How many new tries a scene generation that fails, times out or gives no valid scene gets, each with the same timeout and a new seed; every replica has its own. The scene monitor gets as many and keeps its seed. A scene whose last try fails goes no further and is not replaced; the other replicas go on.",
  trajectories:
    "How many new tries a trajectory generation that fails, times out or gives no complete plan gets, each with the same timeout and a new seed; every replica has its own. The trajectory monitor gets as many and keeps its seed. A trajectory set whose last try fails goes no further and is not replaced; a campaign that ends with this step keeps the incomplete trajectories of the last try.",
  runs: "How many new tries a run that fails or times out gets, each with the same timeout and the same seed; every replica has its own. The run's monitor and the calibration get as many. A run whose last try fails is not replaced.",
};

/** The tooltip of the time limit of a step's post hoc monitor. */
export function monitorTimeoutTip(output: string): string {
  return `How long one try of the post hoc monitor of the ${output} may take, in seconds. A monitor that fails or times out starts over, within the failure budget of the step.`;
}

export const CALIBRATION_TIMEOUT_TIP =
  "How long one try of the calibration may take, in seconds. It measures how far the repeats of a run deviate; one that fails or times out starts over, within the failure budget of the simulation.";

/** The tooltip of the monitor choice after a generation step. */
export function monitorTip(output: string): string {
  return `Whether the COLREGS monitor judges the ${output} once the step is done. Its monitor result summary (the rules each vessel pair passed or failed) shows in Campaign History and Results; the later steps run either way. It adds monitoring jobs to the campaign.`;
}

/** A catalog parameter's bounds in words ("at least 1, at most 10"). */
export function constraintText(parameter: CatalogParameter): string {
  const parts: string[] = [];
  if (parameter.minimum !== null && parameter.minimum !== undefined) {
    parts.push(`at least ${parameter.minimum}`);
  }
  if (parameter.exclusive_minimum !== null && parameter.exclusive_minimum !== undefined) {
    parts.push(`above ${parameter.exclusive_minimum}`);
  }
  if (parameter.maximum !== null && parameter.maximum !== undefined) {
    parts.push(`at most ${parameter.maximum}`);
  }
  return parts.join(", ");
}

/** A catalog parameter's default as text; undefined when it has none. */
export function defaultText(parameter: CatalogParameter): string | undefined {
  const { default: fallback } = parameter;
  if (fallback === null || fallback === undefined) {
    return undefined;
  }
  if (typeof fallback === "object") {
    return Array.isArray(fallback) ? fallback.join(", ") : undefined;
  }
  return String(fallback);
}

/** The tooltip of a catalog parameter: its description, unit, bounds and what an empty box means. */
export function parameterTip(parameter: CatalogParameter, absentText?: string): string {
  const parts = [sentence(parameter.description)];
  const constraints = constraintText(parameter);
  if (parameter.unit || constraints) {
    parts.push(sentence([parameter.unit ? `In ${parameter.unit}` : "", constraints].filter(Boolean).join(", ")));
  }
  const fallback = defaultText(parameter);
  if (parameter.required) {
    parts.push("Required.");
  } else if (fallback !== undefined) {
    parts.push(`Empty keeps the default, ${fallback}${parameter.unit ? ` ${parameter.unit}` : ""}.`);
  } else {
    parts.push(sentence(`Empty leaves it out${absentText ? `: ${absentText}` : ""}`));
  }
  return parts.filter(Boolean).join(" ");
}

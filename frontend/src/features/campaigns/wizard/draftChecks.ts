import { parseDocument } from "yaml";
import { scopeProblem } from "../../../domain/designSpace/designSpaceScope";
import { findGenerator, findStack, isEmptyScopeEntry, isSet, supportsEnvironment, type BuilderCatalog } from "./configBuilder";
import type { EntryList, Reason } from "./reasons";
import { firstStep, inputKindOf, itemKindsFor, normalizeSteps, runsStep } from "./stepPlan";
import { calibrates, monitorsRuns, monitorsScenes, monitorsTrajectories } from "./stepTries";
import { MAX_FAILURE_BUDGET, UPLOAD_LIFETIME_MS, type WizardDraft, type WizardStepId } from "./wizardState";

/**
 * Problems of a draft the browser can see without the control node: a missing name, an empty scope entry, a
 * run without an available stack, a parameter the stack requires, domain text that is not YAML, a step's
 * timeout or failure budget out of range. They come in the shape of the server's reasons so the steps show
 * both the same way. The control node still validates everything (the catalog, the resolver, every range).
 */

function local(step: WizardStepId, entry: number | null, field: string | null, message: string, list?: EntryList): Reason {
  const path = entry === null ? field : field ? `${entry}.${field}` : String(entry);
  return { raw: message, step, entry, ...(list ? { list } : {}), field, path, message, source: "local" };
}

function yamlProblem(text: string): string | null {
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length > 0) {
    return document.errors[0].message.split("\n")[0];
  }
  const value: unknown = document.toJS();
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length === 0) {
    return "expected a YAML mapping with at least one entry";
  }
  return null;
}

/** Whether an upload made at `uploadedAt` is gone from the control node by `now` (it holds the file for 24 hours). */
export function uploadExpired(uploadedAt: number | null, now: number): boolean {
  return uploadedAt !== null && now - uploadedAt >= UPLOAD_LIFETIME_MS;
}

const EXPIRED_UPLOAD = "The upload has expired on the control node; upload the file again.";
const MONITOR_TIMEOUT_MESSAGE = "The monitor timeout is above 0 seconds.";

/** A time limit that has to be there and above 0 seconds. */
function checkTimeout(step: WizardStepId, field: string, value: number | null, reasons: Reason[], message = "The timeout is above 0 seconds."): void {
  if (value === null || value <= 0) {
    reasons.push(local(step, null, field, message));
  }
}

/** A step's failure budget: a whole number of new tries from 0 to the most the config takes. */
function checkFailureBudget(step: WizardStepId, value: number | null, reasons: Reason[]): void {
  if (value === null || !Number.isInteger(value) || value < 0 || value > MAX_FAILURE_BUDGET) {
    reasons.push(local(step, null, "failure_budget", `The failure budget is a whole number from 0 to ${MAX_FAILURE_BUDGET}.`));
  }
}

/** The design space exploration's own fields: a specification, a valid scope, and limits in range. */
function checkExploration(draft: WizardDraft, reasons: Reason[]): void {
  const exploration = draft.exploration;
  if (exploration.specification.trim().length === 0) {
    reasons.push(local("exploration", null, "specification", "Write or load the metamodel and the well-formedness constraints."));
  }
  const scope = scopeProblem(exploration.scope);
  if (scope !== null) {
    reasons.push(local("exploration", null, "scope", scope));
  }
  if (exploration.maxFecs !== null && exploration.maxFecs < 1) {
    reasons.push(local("exploration", null, "max_fecs", "Max FECs is at least 1, or empty for every FEC."));
  }
  checkTimeout("exploration", "timeout_s", exploration.timeoutS, reasons);
  checkFailureBudget("exploration", exploration.failureBudget, reasons);
  // The quota matters only for the cases of later steps
  if (draft.steps.length > 1 && (exploration.quota === null || exploration.quota < 1)) {
    reasons.push(local("exploration", null, "quota", "Each explored FEC needs at least 1 case."));
  }
}

function checkInput(draft: WizardDraft, reasons: Reason[], now: number): void {
  const steps = normalizeSteps(draft.steps);
  if (inputKindOf(steps) === "explored") {
    // The FECs come from the exploration: nothing to pick
    return;
  }
  if (inputKindOf(steps) === "catalog_or_scenarios") {
    const scenarios = draft.input.scenarios;
    const names = scenarios.map((scenario) => scenario.name.trim());
    scenarios.forEach((scenario, index) => {
      const name = scenario.name.trim();
      if (name.length === 0) {
        reasons.push(local("input", index, "name", "Give the scenario a name.", "scenario"));
      } else if (name.includes("/")) {
        reasons.push(local("input", index, "name", "The name has no slash.", "scenario"));
      } else if (names.indexOf(name) !== index) {
        reasons.push(local("input", index, "name", "Another functional scenario has this name.", "scenario"));
      }
      if (scenario.quota === null || scenario.quota < 1) {
        reasons.push(local("input", index, "quota", "The quota is at least 1.", "scenario"));
      }
      if (uploadExpired(scenario.uploadedAt, now)) {
        reasons.push(local("input", index, "ref", EXPIRED_UPLOAD, "scenario"));
      }
    });
    // Entries nothing was picked into are ignored while functional scenarios give the campaign something to run
    draft.scope.forEach((entry, index) => {
      if (isEmptyScopeEntry(entry)) {
        if (scenarios.length === 0) {
          reasons.push(local("input", index, null, "Choose FECs or a folder pattern, or add a functional scenario."));
        }
        return;
      }
      if (entry.quota === null || entry.quota < 1) {
        reasons.push(local("input", index, "quota", "The quota is at least 1."));
      }
    });
    return;
  }
  const kinds = itemKindsFor(steps);
  const label = inputKindOf(steps) === "scenes" ? "scenes" : "trajectories";
  if (draft.input.items.length === 0) {
    reasons.push(local("input", null, "items", `Add at least one of the ${label} the campaign starts from.`));
  }
  draft.input.items.forEach((item, index) => {
    if (item.name.trim().length === 0) {
      reasons.push(local("input", index, "name", "Give the item a name.", "item"));
    }
    if (!kinds.includes(item.ref.kind)) {
      reasons.push(local("input", index, "ref", `${firstStep(steps) === "trajectory_generation" ? "Trajectory generation" : "Simulation"} takes ${label}, not ${item.ref.kind.replace(/_/g, " ")}.`, "item"));
    }
    if (uploadExpired(item.uploadedAt, now)) {
      reasons.push(local("input", index, "ref", EXPIRED_UPLOAD, "item"));
    }
  });
}

/** The problems found in the draft; `catalog` is null while the control node's stack catalog is not loaded; `now` dates the uploads. */
export function checkDraft(draft: WizardDraft, catalog: BuilderCatalog | null, now: number = Date.now()): Reason[] {
  const reasons: Reason[] = [];
  const steps = normalizeSteps(draft.steps);
  if (draft.name.trim().length === 0) {
    reasons.push(local("steps", null, "name", "Give the campaign a name."));
  }
  checkInput(draft, reasons, now);
  if (runsStep(steps, "design_space_exploration")) {
    checkExploration(draft, reasons);
  }
  if (draft.domain.custom) {
    const texts: [string, string][] = [
      ["colregs_constants", draft.domain.colregsConstants],
      ["vessel_types", draft.domain.vesselTypes],
      ["obstacle_types", draft.domain.obstacleTypes],
    ];
    for (const [field, text] of texts) {
      const problem = text.trim().length === 0 ? "expected a YAML mapping with at least one entry" : yamlProblem(text);
      if (problem) {
        reasons.push(local("domain", null, field, `Not valid YAML: ${problem}`));
      }
    }
  }
  if (runsStep(steps, "scene_generation")) {
    checkTimeout("scenes", "timeout_s", draft.scenes.timeoutS, reasons);
    checkFailureBudget("scenes", draft.scenes.failureBudget, reasons);
    if (monitorsScenes(draft)) {
      checkTimeout("scenes", "monitor_timeout_s", draft.scenes.monitorTimeoutS, reasons, MONITOR_TIMEOUT_MESSAGE);
    }
  }
  if (catalog && runsStep(steps, "trajectory_generation")) {
    const generator = findGenerator(catalog, draft.trajectories.generator);
    if (!generator) {
      reasons.push(local("trajectories", null, "generator", `The control node offers no generator ${draft.trajectories.generator}.`));
    } else {
      for (const parameter of generator.parameters) {
        if (parameter.required && !isSet(draft.trajectories.parameters[parameter.key])) {
          reasons.push(local("trajectories", null, parameter.key, `${parameter.key} is required.`));
        }
      }
    }
  }
  if (runsStep(steps, "trajectory_generation")) {
    checkTimeout("trajectories", "timeout_s", draft.trajectories.timeoutS, reasons);
    checkFailureBudget("trajectories", draft.trajectories.failureBudget, reasons);
    if (monitorsTrajectories(draft)) {
      checkTimeout("trajectories", "monitor_timeout_s", draft.trajectories.monitorTimeoutS, reasons, MONITOR_TIMEOUT_MESSAGE);
    }
  }
  (runsStep(steps, "simulation") ? draft.runs : []).forEach((run, index) => {
    const stack = catalog ? findStack(catalog, run.stackId) : undefined;
    if (catalog && !run.stackId) {
      reasons.push(local("runs", index, "stack", "Choose a stack."));
    } else if (catalog && !stack) {
      reasons.push(local("runs", index, "stack", `The control node offers no stack ${run.stackId}.`));
    } else if (stack && !stack.available) {
      reasons.push(local("runs", index, "stack", `${stack.label} is not available: ${stack.reasons.join("; ") || "no reason given"}.`));
    }
    if (run.earlyStop && run.monitor !== "live") {
      reasons.push(local("runs", index, "early_stop", "Early stop needs the live monitor."));
    } else if (run.earlyStop && stack?.supports_early_stop === false) {
      reasons.push(local("runs", index, "early_stop", `${stack.label} runs to the end: a run on it does not stop early.`));
    }
    if (run.repeats === null || run.repeats < 1) {
      reasons.push(local("runs", index, "repeats", "Repeats is at least 1."));
    }
    for (const group of stack?.groups ?? []) {
      const values = run.groups[group.key];
      if (values === undefined) {
        continue;
      }
      for (const parameter of group.parameters) {
        if (parameter.required && !isSet(values[parameter.key])) {
          reasons.push(local("runs", index, `stack.${group.key}.${parameter.key}`, `${parameter.key} is required when the group is set.`));
        }
      }
    }
    if (supportsEnvironment(stack).waves && run.waves) {
      for (const key of ["amplitude", "period", "steepness", "direction"]) {
        if (!isSet(run.waves[key])) {
          reasons.push(local("runs", index, `environment.waves.${key}`, `${key} is required when waves are set.`));
        }
      }
    }
  });
  if (runsStep(steps, "simulation") && draft.runs.length === 0) {
    reasons.push(local("runs", null, "runs", "Add at least one run."));
  }
  if (runsStep(steps, "simulation")) {
    const { execution } = draft;
    if (execution.timeoutS !== null && execution.timeoutS <= 0) {
      reasons.push(local("runs", null, "timeout_s", "The timeout is above 0 seconds, or empty for each stack's own default."));
    }
    checkFailureBudget("runs", execution.failureBudget, reasons);
    if (monitorsRuns(draft)) {
      checkTimeout("runs", "monitor_timeout_s", execution.monitorTimeoutS, reasons, MONITOR_TIMEOUT_MESSAGE);
    }
    if (calibrates(draft)) {
      checkTimeout("runs", "calibration_timeout_s", execution.calibrationTimeoutS, reasons, "The calibration timeout is above 0 seconds.");
    }
  }
  return reasons;
}

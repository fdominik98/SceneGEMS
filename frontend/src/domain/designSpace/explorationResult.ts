import { z } from "zod";
import { artifactRefSchema, type ArtifactRef } from "../cluster/schemas";

/**
 * The design space exploration as the control node reports it: the result of its job (the stage
 * `explore_design_space` of an exploration task), the explored FECs and their ids. The campaign
 * gets one class with id `exploration` for the exploration itself; as each of its tasks completes, the
 * control node adds one class per generated model, `explored/<scope>.<replica>/<five digit index>`.
 * Entries explored before 2026-12 have `explored/<five digit index>`, merged over their tasks.
 */

/** The class of the exploration itself (no scenario class: it has no vessels and no verdicts). */
export const EXPLORATION_FEC_ID = "exploration";
export const EXPLORED_FEC_PREFIX = "explored/";

export function isExplorationFec(fecId: string): boolean {
  return fecId === EXPLORATION_FEC_ID;
}

export function isExploredFec(fecId: string): boolean {
  return fecId.startsWith(EXPLORED_FEC_PREFIX);
}

/** The id of the FEC of a generated model: `explored/0.1/00003` for index 3 of the exploration task at path `0.1`. */
export function exploredFecId(taskPath: string, index: number): string {
  return `${EXPLORED_FEC_PREFIX}${taskPath}/${String(index).padStart(5, "0")}`;
}

/** An exploration task as people read it: its scope and replica counted from 1. */
export function explorationLabel(scopeIndex: number, replicaIndex: number): string {
  return `scope ${scopeIndex + 1}, replica ${replicaIndex + 1}`;
}

/**
 * An explored FEC's id in parts: its number and the exploration task that found it, null for the number alone an
 * entry explored before 2026-12 has. Null for any other id.
 */
export function exploredFecParts(fecId: string): { number: number; exploration: string | null } | null {
  const parts = /^explored\/(?:(\d+)\.(\d+)\/)?(\d+)$/.exec(fecId);
  if (parts === null) {
    return null;
  }
  const [, scope, replica, number] = parts;
  return { number: Number(number), exploration: scope === undefined ? null : explorationLabel(Number(scope), Number(replica)) };
}

/** An explored FEC's id as people read it: `explored/0.1/00012` is FEC 12 of scope 1, replica 2. Any other id stays. */
export function exploredFecLabel(fecId: string): string {
  const parts = exploredFecParts(fecId);
  if (parts === null) {
    return fecId;
  }
  return parts.exploration === null ? `FEC ${parts.number}` : `FEC ${parts.number} of ${parts.exploration}`;
}

/**
 * The job's result; unknown fields are kept out. `stop_reason` says why the search ended: `exhausted`
 * (every FEC found), `unsatisfiable` (no model at all), `cap_reached`, `timeout` or `stopped`; one
 * this console does not know reads as a plain string.
 */
export const explorationResultSchema = z.object({
  stop_reason: z.string(),
  complete: z.boolean().optional(),
  models_found: z.number().int().nonnegative(),
  max_models: z.number().int().nullable().optional(),
  random_seed: z.number().int().nullable().optional(),
  elapsed_s: z.number().nullable().optional(),
  message: z.string().nullable().optional(),
  fecs: z.array(z.object({ index: z.number().int(), vessel_count: z.number().int(), obstacle_count: z.number().int() })).optional(),
  functional_scenarios: z.array(z.unknown()).optional(),
});
export type ExplorationResult = z.infer<typeof explorationResultSchema>;

/** The job result as an exploration result, null when it is none (a job that has not ended, another control node). */
export function parseExplorationResult(value: unknown): ExplorationResult | null {
  const parsed = explorationResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** One explored FEC as the page lists it. */
export interface ExploredFec {
  fecId: string;
  index: number;
  vesselCount: number | null;
  obstacleCount: number | null;
  /** Its `.problem` text on the control node, null when the control node names none. */
  artifact: ArtifactRef | null;
}

/** The FECs the result of the exploration task at a path names, with the artifacts of its `functional_scenarios`. */
export function exploredFecsOfResult(result: ExplorationResult, taskPath: string): ExploredFec[] {
  const artifacts = result.functional_scenarios ?? [];
  return (result.fecs ?? []).map((fec, position) => {
    const artifact = artifactRefSchema.safeParse(artifacts[position]);
    return {
      fecId: exploredFecId(taskPath, fec.index),
      index: fec.index,
      vesselCount: fec.vessel_count,
      obstacleCount: fec.obstacle_count,
      artifact: artifact.success ? artifact.data : null,
    };
  });
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * How many FECs were found and what that means, in plain words: all FECs of the design space, the
 * first N because of the cap or the time limit, or none because the specification has no model.
 */
export function describeExploration(result: Pick<ExplorationResult, "stop_reason" | "models_found" | "max_models">, shown: number = result.models_found): string {
  const found = plural(shown, "FEC");
  switch (result.stop_reason) {
    case "exhausted":
      return shown === 0 ? "No FEC: the specification has no model within the scope." : `${found}: all FECs of the design space.`;
    case "unsatisfiable":
      return "No FEC: the specification has no model within the scope.";
    case "cap_reached":
      return `The first ${found}: the cap${typeof result.max_models === "number" ? ` of ${result.max_models}` : ""} was reached, there may be more.`;
    case "timeout":
      return shown === 0 ? "No FEC: the time limit ended the search before it found one." : `The first ${found}: the time limit ended the search, there may be more.`;
    case "stopped":
      return shown === 0 ? "No FEC: the search was stopped before it found one." : `The first ${found}: the search was stopped, there may be more.`;
    default:
      return `${found} (the search ended: ${result.stop_reason}).`;
  }
}

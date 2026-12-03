import { z } from "zod";
import { artifactRefSchema, type ArtifactRef } from "../cluster/schemas";

/**
 * The edge case generation as the control node reports it: the result of its job (the stage
 * `generate_edge_cases` of an edge case generation task), the generated FECs and their ids. The campaign
 * gets one class with id `edge_case_generation` for the edge case generation itself; as each of its tasks completes, the
 * control node adds one class per generated model, `generated/<scope>.<replica>/<five digit index>`.
 * Entries from before 2026-12 have `generated/<five digit index>`, merged over their tasks.
 */

/** The class of the edge case generation itself (no scenario class: it has no vessels and no verdicts). */
export const EDGE_CASE_GENERATION_FEC_ID = "edge_case_generation";
export const GENERATED_FEC_PREFIX = "generated/";

export function isEdgeCaseGenerationFec(fecId: string): boolean {
  return fecId === EDGE_CASE_GENERATION_FEC_ID;
}

export function isGeneratedFec(fecId: string): boolean {
  return fecId.startsWith(GENERATED_FEC_PREFIX);
}

/** The id of the FEC of a generated model: `generated/0.1/00003` for index 3 of the edge case generation task at path `0.1`. */
export function generatedFecId(taskPath: string, index: number): string {
  return `${GENERATED_FEC_PREFIX}${taskPath}/${String(index).padStart(5, "0")}`;
}

/** An edge case generation task as people read it: its scope and replica counted from 1. */
export function edgeCaseGenerationLabel(scopeIndex: number, replicaIndex: number): string {
  return `scope ${scopeIndex + 1}, replica ${replicaIndex + 1}`;
}

/**
 * A generated FEC's id in parts: its number and the edge case generation task that found it, null for the number alone an
 * entry from before 2026-12 has. Null for any other id.
 */
export function generatedFecParts(fecId: string): { number: number; edgeCaseGeneration: string | null } | null {
  const parts = /^generated\/(?:(\d+)\.(\d+)\/)?(\d+)$/.exec(fecId);
  if (parts === null) {
    return null;
  }
  const [, scope, replica, number] = parts;
  return { number: Number(number), edgeCaseGeneration: scope === undefined ? null : edgeCaseGenerationLabel(Number(scope), Number(replica)) };
}

/** A generated FEC's id as people read it: `generated/0.1/00012` is FEC 12 of scope 1, replica 2. Any other id stays. */
export function generatedFecLabel(fecId: string): string {
  const parts = generatedFecParts(fecId);
  if (parts === null) {
    return fecId;
  }
  return parts.edgeCaseGeneration === null ? `FEC ${parts.number}` : `FEC ${parts.number} of ${parts.edgeCaseGeneration}`;
}

/**
 * The job's result; unknown fields are kept out. `stop_reason` says why the search ended: `exhausted`
 * (every FEC found), `unsatisfiable` (no model at all), `cap_reached`, `timeout` or `stopped`; one
 * this console does not know reads as a plain string.
 */
export const edgeCaseGenerationResultSchema = z.object({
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
export type EdgeCaseGenerationResult = z.infer<typeof edgeCaseGenerationResultSchema>;

/** The job result as an edge case generation result, null when it is none (a job that has not ended, another control node). */
export function parseEdgeCaseGenerationResult(value: unknown): EdgeCaseGenerationResult | null {
  const parsed = edgeCaseGenerationResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** One generated FEC as the page lists it. */
export interface GeneratedFec {
  fecId: string;
  index: number;
  vesselCount: number | null;
  obstacleCount: number | null;
  /** Its `.problem` text on the control node, null when the control node names none. */
  artifact: ArtifactRef | null;
}

/** The FECs the result of the edge case generation task at a path names, with the artifacts of its `functional_scenarios`. */
export function generatedFecsOfResult(result: EdgeCaseGenerationResult, taskPath: string): GeneratedFec[] {
  const artifacts = result.functional_scenarios ?? [];
  return (result.fecs ?? []).map((fec, position) => {
    const artifact = artifactRefSchema.safeParse(artifacts[position]);
    return {
      fecId: generatedFecId(taskPath, fec.index),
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
 * How many FECs were found and what that means, in plain words: all FECs within the scope, the
 * first N because of the cap or the time limit, or none because the specification has no model.
 */
export function describeEdgeCaseGeneration(result: Pick<EdgeCaseGenerationResult, "stop_reason" | "models_found" | "max_models">, shown: number = result.models_found): string {
  const found = plural(shown, "FEC");
  switch (result.stop_reason) {
    case "exhausted":
      return shown === 0 ? "No FEC: the specification has no model within the scope." : `${found}: all FECs within the scope.`;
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

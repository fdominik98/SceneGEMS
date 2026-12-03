import type { CampaignStep } from "../../../domain/cluster/schemas";
import { firstStep, runsStep } from "./stepPlan";

/**
 * What a FEC's quota of cases becomes now that each step has replicas instead: stored drafts and
 * loaded configs of before still state quotas. Replicas count the same for every FEC, so the largest
 * quota becomes the replicas of scene generation, the first step that runs once per FEC.
 */

export interface StatedQuotas {
  /** Each scope entry's quota, and whether the entry names a FEC or a pattern. Undefined: the entry states none. */
  scope: readonly { named: boolean; quota: unknown }[];
  /** Each functional scenario's quota. */
  scenarios: readonly unknown[];
  /** The quota of every FEC the edge case generation finds. */
  edgeCaseGeneration: unknown;
}

/**
 * The quotas that said how often a FEC of the campaign ran (null for an emptied box): the scope entries'
 * and the functional scenarios' when it starts with scene generation (an entry that names nothing counts
 * only when there is nothing else), the edge case generation's when scene generation follows it. A later start has
 * items of one case each, and an edge case generation alone runs no cases.
 */
export function quotasThatCount(steps: readonly CampaignStep[], stated: StatedQuotas): (number | null)[] {
  let values: unknown[] = [];
  if (firstStep(steps) === "scene_generation") {
    const named = stated.scope.filter((entry) => entry.named);
    const entries = named.length > 0 || stated.scenarios.length > 0 ? named : stated.scope;
    values = [...entries.map((entry) => entry.quota), ...stated.scenarios];
  } else if (firstStep(steps) === "edge_case_generation" && runsStep(steps, "scene_generation")) {
    values = [stated.edgeCaseGeneration];
  }
  return values.filter((value): value is number | null => typeof value === "number" || value === null);
}

export interface QuotaReplicas {
  /** The replicas the quotas give: the largest; null when every box was empty; undefined without a quota. */
  replicas: number | null | undefined;
  /** The distinct quotas, ascending, when they differed; null otherwise. */
  differing: number[] | null;
}

export function replicasOfQuotas(quotas: readonly (number | null)[]): QuotaReplicas {
  const numbers = [...new Set(quotas.filter((quota): quota is number => quota !== null))].sort((a, b) => a - b);
  if (numbers.length === 0) {
    return { replicas: quotas.length > 0 ? null : undefined, differing: null };
  }
  return { replicas: numbers[numbers.length - 1], differing: numbers.length > 1 ? numbers : null };
}

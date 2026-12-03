import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { listStepTasks, type TaskRow } from "../../../domain/cluster/historyApi";
import type { ListPage, OperatorClient } from "../../../domain/cluster/operatorApi";
import type { CampaignStep, ClassView, VerdictStep } from "../../../domain/cluster/schemas";
import { isEdgeCaseGenerationFec } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { retryUnlessUnreachable, useOperatorClient } from "../../campaigns/useCampaignData";
import { artifactText } from "../../workbench/pages/inputSpecification";
import { encountersByFec, encountersOfProblem, type EncounterCode } from "./analyticsModel";

/** Queries of the analytics: every task of the steps, every monitor result of a step and every run record of a campaign. */

/** How often the analytics of a running campaign are read again; those of a final one are read once. */
const RUNNING_POLL_MS = 60_000;
/** Rows per request: a page has to arrive within the client's timeout over a slow link. */
const TASK_PAGE = 100;
const RUN_PAGE = 50;
const VERDICT_PAGE = 250;
/** Requests that are on their way at the same time. */
const PARALLEL_READS = 4;

/** Runs the work on each item, at most `limit` at the same time, in their order. */
export async function inParallel<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Every row of a list route, page by page; the first page tells how many there are. */
export async function readAllPages<T>(read: (page: { limit: number; offset: number }) => Promise<ListPage<T>>, pageSize: number): Promise<T[]> {
  const first = await read({ limit: pageSize, offset: 0 });
  const rows = [...first.items];
  if (first.total === null) {
    // A control node that does not count: read until a page is not full
    for (let page = first.items; page.length === pageSize; ) {
      page = (await read({ limit: pageSize, offset: rows.length })).items;
      rows.push(...page);
    }
    return rows;
  }
  const offsets: number[] = [];
  for (let offset = pageSize; offset < first.total; offset += pageSize) {
    offsets.push(offset);
  }
  const rest = await inParallel(offsets, PARALLEL_READS, (offset) => read({ limit: pageSize, offset }));
  return [...rows, ...rest.flatMap((page) => page.items)];
}

function refresh(running: boolean) {
  return { staleTime: running ? RUNNING_POLL_MS : Number.POSITIVE_INFINITY, refetchInterval: running ? RUNNING_POLL_MS : (false as const), retry: retryUnlessUnreachable };
}

/** Every task of the steps, by step. */
export function useAllTasks(campaignId: string, steps: readonly CampaignStep[], running: boolean) {
  const client = useOperatorClient();
  // The same steps in another array are the same read: the answer keeps its identity, and the figures made of it stay
  const key = steps.join(" ");
  const combine = useCallback(
    (results: UseQueryResult<TaskRow[]>[]) => ({
      loading: results.some((result) => result.isLoading),
      error: results.find((result) => result.error && result.data === undefined)?.error ?? null,
      tasks: new Map<CampaignStep, readonly TaskRow[]>((key === "" ? [] : (key.split(" ") as CampaignStep[])).map((step, index) => [step, results[index]?.data ?? []])),
      refetch: () => results.forEach((result) => void result.refetch()),
    }),
    [key]
  );
  return useQueries({
    queries: steps.map((step) => ({
      queryKey: ["history", client?.baseUrl, "analytics-tasks", campaignId, step],
      queryFn: ({ signal }: { signal: AbortSignal }) => readAllPages((page) => listStepTasks(client as OperatorClient, campaignId, { step, ...page }, signal), TASK_PAGE),
      enabled: client !== null,
      ...refresh(running),
    })),
    combine,
  });
}

/** Every monitor result of a step; read when the rules are shown. */
export function useAllVerdicts(campaignId: string, step: VerdictStep | null, running: boolean) {
  const client = useOperatorClient();
  return useQuery({
    queryKey: ["history", client?.baseUrl, "analytics-verdicts", campaignId, step],
    queryFn: ({ signal }) => readAllPages((page) => (client as OperatorClient).listVerdicts(campaignId, { step: step as VerdictStep, ...page }, signal), VERDICT_PAGE),
    enabled: client !== null && step !== null,
    ...refresh(running),
  });
}

/** Every run record of the campaign; read when the simulation is shown. */
export function useAllRunRecords(campaignId: string, enabled: boolean, running: boolean) {
  const client = useOperatorClient();
  return useQuery({
    queryKey: ["history", client?.baseUrl, "analytics-runs", campaignId],
    queryFn: ({ signal }) => readAllPages((page) => (client as OperatorClient).listRunRecords(campaignId, page, signal), RUN_PAGE),
    enabled: client !== null && enabled,
    ...refresh(running),
  });
}

/**
 * The encounters of each FEC: from the monitor results of its tasks, and for a FEC without any (its scenes did not
 * complete, or no step is monitored) from the FEC itself. What neither tells stays unknown.
 */
export function useFecEncounters(campaignId: string, fecs: readonly ClassView[], tasks: ReadonlyMap<CampaignStep, readonly TaskRow[]>, loaded: boolean): { encounters: ReadonlyMap<string, readonly EncounterCode[]>; loading: boolean } {
  const client = useOperatorClient();
  const judged = useMemo(() => encountersByFec([...tasks.values()].flat()), [tasks]);
  const missing = useMemo(() => (loaded ? fecs.filter((fec) => !isEdgeCaseGenerationFec(fec.fec_id) && !judged.has(fec.fec_id)) : []), [fecs, judged, loaded]);
  const query = useQuery({
    queryKey: ["history", client?.baseUrl, "analytics-encounters", campaignId, missing.map((fec) => fec.content_hash)],
    queryFn: async ({ signal }) => {
      const read = await inParallel(missing, PARALLEL_READS, async (fec): Promise<[string, EncounterCode[] | null]> => {
        try {
          return [fec.fec_id, encountersOfProblem(await artifactText(client as OperatorClient, fec.content_hash, signal))];
        } catch (error) {
          if (signal.aborted) {
            throw error;
          }
          // A catalog FEC or an input item is no artifact
          return [fec.fec_id, null];
        }
      });
      return new Map(read.flatMap(([id, codes]): [string, EncounterCode[]][] => (codes === null ? [] : [[id, codes]])));
    },
    enabled: client !== null && missing.length > 0,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const encounters = useMemo(() => new Map([...judged, ...(query.data ?? [])]), [judged, query.data]);
  return { encounters, loading: query.isLoading };
}

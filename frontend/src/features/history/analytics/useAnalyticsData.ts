import { keepPreviousData, useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { listStepTasks, taskLabel, type TaskRow } from "../../../domain/cluster/historyApi";
import type { ListPage, OperatorClient } from "../../../domain/cluster/operatorApi";
import type { CampaignStep, ClassView, VerdictStep } from "../../../domain/cluster/schemas";
import { isEdgeCaseGenerationFec } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { parseScenarioFile } from "../../../domain/sceneGeneration/parseEvaluationDataFile";
import { retryUnlessUnreachable, useOperatorClient } from "../../campaigns/useCampaignData";
import { artifactText } from "../../workbench/pages/inputSpecification";
import { encountersByFec, encountersOfProblem, type EncounterCode } from "./analyticsModel";
import { sceneVessels, type SceneVessel } from "./sceneVessels";
import { trackDocument, vesselTracks, type VesselTrack } from "./vesselTracks";

/** Queries of the analytics: every task of the steps, every monitor result of a step and every run record of a campaign. */

/** How often the analytics of a running campaign are read again; those of a final one are read once. */
const RUNNING_POLL_MS = 60_000;
/** Rows per request: a page has to arrive within the client's timeout over a slow link. */
const TASK_PAGE = 100;
const RUN_PAGE = 50;
const VERDICT_PAGE = 250;
/** Requests that are on their way at the same time. */
const PARALLEL_READS = 4;
/** The most scenes whose vessels are read (an even pick of them beyond), and how many at the same time: each is a few kB. */
export const MOST_SCENES_READ = 1000;
const PARALLEL_SCENE_READS = 8;
/** How long a scene that was read is kept: an artifact never changes. */
const SCENE_KEPT_MS = 30 * 60_000;
/**
 * The most planned trajectories or state logs whose motion is read (an even pick of them beyond), and how many at the
 * same time: a plan is up to a megabyte, most of it the monitor's frames, which are not kept.
 */
export const MOST_TRACKS_READ = 200;
const PARALLEL_TRACK_READS = 4;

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

/** All of the items up to `most`, an even pick of them beyond, in their order. */
export function evenPick<T>(items: readonly T[], most: number): T[] {
  return items.length <= most ? [...items] : Array.from({ length: most }, (_, at) => items[Math.floor((at * items.length) / most)]!);
}

/** The scenes whose vessels are read: those of the complete tasks, all of them up to `most`, an even pick beyond. */
export function scenesToRead(tasks: readonly TaskRow[], most = MOST_SCENES_READ): TaskRow[] {
  return evenPick(tasks.filter((task) => task.state === "complete" && task.output_artifact !== null), most);
}

export interface SceneVesselsRead {
  vessels: SceneVessel[];
  /** Scenes read, and those that could not be (missing, or not a scene). */
  read: number;
  failed: number;
}

/**
 * The vessels of the scenes of the scene generation tasks, read from their artifacts when the scene generation is shown.
 * Each scene is read once and kept by its hash, so a running campaign reads only its new scenes again.
 */
export function useSceneVessels(campaignId: string, tasks: readonly TaskRow[], enabled: boolean, running: boolean) {
  const client = useOperatorClient();
  const queryClient = useQueryClient();
  const picked = useMemo(() => scenesToRead(tasks), [tasks]);
  const ids = useMemo(() => picked.map((task) => `${task.task_id}:${task.output_artifact}`).join(","), [picked]);
  const query = useQuery({
    queryKey: ["history", client?.baseUrl, "analytics-scenes", campaignId, ids],
    queryFn: async ({ signal }): Promise<SceneVesselsRead> => {
      const read = await inParallel(picked, PARALLEL_SCENE_READS, async (task) => {
        const sha = task.output_artifact!;
        // Nothing more is started for a read that was given up
        signal.throwIfAborted();
        try {
          // The read of a scene is shared: on a signal of its own, so that the end of one figure's read does not end it for the next
          const scene = await queryClient.fetchQuery({
            queryKey: ["history", client?.baseUrl, "scene", sha],
            queryFn: async ({ signal: own }) => parseScenarioFile(await artifactText(client as OperatorClient, sha, own)).scene,
            staleTime: Number.POSITIVE_INFINITY,
            gcTime: SCENE_KEPT_MS,
            retry: false,
          });
          return sceneVessels(task.fec_id, String(task.task_id), taskLabel(task), scene);
        } catch (error) {
          if (signal.aborted) {
            throw error;
          }
          return null;
        }
      });
      return { vessels: read.flatMap((vessels) => vessels ?? []), read: read.filter((vessels) => vessels !== null).length, failed: read.filter((vessels) => vessels === null).length };
    },
    enabled: client !== null && enabled && picked.length > 0,
    // The figures of the scenes read so far stay while a running campaign's new ones are read
    placeholderData: keepPreviousData,
    ...refresh(running),
  });
  const total = useMemo(() => tasks.filter((task) => task.state === "complete" && task.output_artifact !== null).length, [tasks]);
  return { data: query.data, loading: query.isLoading, picked: picked.length, total };
}

/** A planned trajectory or a run's state log whose vessels' motion is read, and what its tracks are of. */
export interface TrackSource {
  /** Tells the task or run apart from the others, which may have made the same artifact. */
  id: string;
  /** The artifact. */
  sha: string;
  fecId: string;
  /** Names the scene the tracks start from: tracks of one scene count once where their start is shown. */
  sceneId: string;
  /** Names the tracks in a tooltip. */
  label: string;
  runIndex: number;
}

export interface VesselTracksRead {
  tracks: VesselTrack[];
  /** Documents read, and those that could not be (missing, or without scenes). */
  read: number;
  failed: number;
}

/**
 * The tracks of the vessels of planned trajectories or simulated runs, read from their artifacts when their view is
 * shown. Each artifact is read once and kept by its hash as its tracks alone, so a running campaign reads only its new ones.
 */
export function useVesselTracks(campaignId: string, sources: readonly TrackSource[], enabled: boolean, running: boolean) {
  const client = useOperatorClient();
  const queryClient = useQueryClient();
  const picked = useMemo(() => evenPick(sources, MOST_TRACKS_READ), [sources]);
  const ids = useMemo(() => picked.map((source) => `${source.id}:${source.sha}`).join(","), [picked]);
  const query = useQuery({
    queryKey: ["history", client?.baseUrl, "analytics-tracks", campaignId, ids],
    queryFn: async ({ signal }): Promise<VesselTracksRead> => {
      const read = await inParallel(picked, PARALLEL_TRACK_READS, async (source) => {
        signal.throwIfAborted();
        try {
          // Shared like the read of a scene, on a signal of its own
          const document = await queryClient.fetchQuery({
            queryKey: ["history", client?.baseUrl, "tracks", source.sha],
            queryFn: async ({ signal: own }) => trackDocument(JSON.parse(await artifactText(client as OperatorClient, source.sha, own))),
            staleTime: Number.POSITIVE_INFINITY,
            gcTime: SCENE_KEPT_MS,
            retry: false,
          });
          return document === null ? null : vesselTracks(document, { ...source, sourceId: source.id });
        } catch (error) {
          if (signal.aborted) {
            throw error;
          }
          return null;
        }
      });
      return { tracks: read.flatMap((tracks) => tracks ?? []), read: read.filter((tracks) => tracks !== null).length, failed: read.filter((tracks) => tracks === null).length };
    },
    enabled: client !== null && enabled && picked.length > 0,
    placeholderData: keepPreviousData,
    ...refresh(running),
  });
  return { data: query.data, loading: query.isLoading, picked: picked.length, total: sources.length };
}

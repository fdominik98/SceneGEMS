import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { deleteCampaign, getFindings, getMachineUse, listHistory, listStepTasks, ruleFilterParam, type MonitorResultFilter, type RuleFilter, type TaskSort } from "../../domain/cluster/historyApi";
import { CAMPAIGNS_TOPIC } from "../../domain/cluster/liveProtocol";
import { campaignsReducer, type CampaignsUpdate } from "../../domain/cluster/liveTopics";
import type { ListPage, OperatorClient } from "../../domain/cluster/operatorApi";
import { exportSizeSchema, type CampaignRow, type CampaignStep, type TaskState } from "../../domain/cluster/schemas";
import { useLiveTopic } from "../../domain/cluster/useLiveTopic";
import { retryUnlessUnreachable, useOperatorClient } from "../campaigns/useCampaignData";
import { listQuery, type ListViewState } from "./campaignModel";
import { liveNeedsRefetch, mergeLiveRows, OUTPUT_PAGE_SIZE } from "./historyModel";
import { isMissingRoute, machineUsePollMs } from "./resourceModel";
import { NO_RULE_FILTER } from "./ruleFilter";

/** Queries of Campaign History: the entry list kept live, the tasks of a step, one task, a step's findings, the export's size and deleting an entry. */

export const LIST_POLL_MS = 4_000;
export const OUTPUTS_POLL_MS = 4_000;

/**
 * The entries of a list view, newest first. The page comes from the list route; the `campaigns`
 * topic patches its rows as they change and has the page read again when an entry is added,
 * deleted or leaves the filter. While the topic is not live the page is polled.
 */
export function useHistoryList(view: ListViewState) {
  const client = useOperatorClient();
  const queryClient = useQueryClient();
  const live = useLiveTopic(CAMPAIGNS_TOPIC, campaignsReducer);
  const isLive = live.status === "live";
  const query = listQuery(view);
  const result = useQuery({
    queryKey: ["history", client?.baseUrl, "list", query],
    queryFn: ({ signal }) => listHistory(client as OperatorClient, query, signal),
    enabled: client !== null,
    refetchInterval: isLive ? false : LIST_POLL_MS,
    placeholderData: keepPreviousData,
    retry: retryUnlessUnreachable,
  });

  const page = result.data?.items;
  const rows = useMemo(() => mergeLiveRows(page ?? [], live.data, view), [page, live.data, view]);

  const pageIds = useMemo(() => (page ?? []).map((row) => row.campaign_id), [page]);
  const last = live.data?.last ?? null;
  const handled = useRef<CampaignsUpdate | null>(null);
  const baseUrl = client?.baseUrl;
  useEffect(() => {
    if (!last || handled.current === last) {
      return;
    }
    handled.current = last;
    if (liveNeedsRefetch(pageIds, view, last)) {
      void queryClient.invalidateQueries({ queryKey: ["history", baseUrl, "list"] });
    }
  }, [last, pageIds, view, queryClient, baseUrl]);

  // A later snapshot (a reconnect, or a resubscribe after a gap in seq) drops the pushed rows: read the page again.
  // The first one is not: the page was read as the section opened.
  const epoch = live.data?.epoch ?? null;
  const seenEpoch = useRef<object | null>(null);
  useEffect(() => {
    if (epoch === null || seenEpoch.current === epoch) {
      return;
    }
    const again = seenEpoch.current !== null;
    seenEpoch.current = epoch;
    if (again) {
      void queryClient.invalidateQueries({ queryKey: ["history", baseUrl, "list"] });
    }
  }, [epoch, queryClient, baseUrl]);

  return { result, rows, total: result.data?.total ?? null, liveStatus: live.status };
}

/** The names of the entries the list pages read so far, by id, for made-from links outside the list. */
export function useKnownEntryNames(): ReadonlyMap<string, string> {
  const client = useOperatorClient();
  const queryClient = useQueryClient();
  return useMemo(() => {
    const names = new Map<string, string>();
    for (const [, page] of queryClient.getQueriesData<ListPage<CampaignRow>>({ queryKey: ["history", client?.baseUrl, "list"] })) {
      for (const row of page?.items ?? []) {
        names.set(row.campaign_id, row.name);
      }
    }
    return names;
  }, [queryClient, client]);
}

/** How a step's task table is narrowed and sorted; "any" leaves a filter out, and so does a rule filter without conditions. */
export interface StepTaskQuery {
  state: TaskState | "any";
  monitorResult: MonitorResultFilter | "any";
  /** Conditions on the outcome of rules by vessel and kind of rule (`ruleFilter.ts`). */
  ruleFilter: RuleFilter;
  retried: boolean;
  sort: TaskSort;
  descending: boolean;
}

export const DEFAULT_STEP_TASK_QUERY: StepTaskQuery = { state: "any", monitorResult: "any", ruleFilter: NO_RULE_FILTER, retried: false, sort: "path", descending: false };

/** Whether the query narrows and sorts nothing; the rule filter's match counts only with conditions. */
export function isDefaultTaskQuery(query: StepTaskQuery): boolean {
  return query.state === "any" && query.monitorResult === "any" && query.ruleFilter.conditions.length === 0 && !query.retried && query.sort === "path" && !query.descending;
}

/** The control node's filters of a step's tasks for a table's query, page and rows per page. */
export function stepTaskFilters(step: CampaignStep, query: StepTaskQuery, page: number, pageSize: number = OUTPUT_PAGE_SIZE) {
  return {
    step,
    ...(query.state === "any" ? {} : { state: query.state }),
    ...(query.monitorResult === "any" ? {} : { monitor_result: query.monitorResult }),
    ...(query.ruleFilter.conditions.length === 0 ? {} : { rule_filter: ruleFilterParam(query.ruleFilter) }),
    ...(query.retried ? { retried: true } : {}),
    ...(query.sort === "path" && !query.descending ? {} : { sort: query.sort, order: query.descending ? ("desc" as const) : ("asc" as const) }),
    limit: pageSize,
    offset: page * pageSize,
  };
}

/** One page of a step's tasks, narrowed and sorted, polled while the entry is not final. */
export function useStepTasks(campaignId: string, step: CampaignStep, page: number, pageSize: number, query: StepTaskQuery, running: boolean) {
  const client = useOperatorClient();
  const filters = stepTaskFilters(step, query, page, pageSize);
  return useQuery({
    queryKey: ["history", client?.baseUrl, "tasks", campaignId, filters],
    queryFn: ({ signal }) => listStepTasks(client as OperatorClient, campaignId, filters, signal),
    enabled: client !== null,
    refetchInterval: running ? OUTPUTS_POLL_MS : false,
    placeholderData: keepPreviousData,
    retry: retryUnlessUnreachable,
  });
}

/** One task with its parents, tries, run records, verdict and children; polled while it is active. */
export function useTask(campaignId: string, taskId: number) {
  const client = useOperatorClient();
  return useQuery({
    queryKey: ["history", client?.baseUrl, "task", campaignId, taskId],
    queryFn: ({ signal }) => (client as OperatorClient).getTask(campaignId, taskId, signal),
    enabled: client !== null,
    refetchInterval: (query) => (query.state.data?.state === "active" ? OUTPUTS_POLL_MS : false),
    retry: retryUnlessUnreachable,
  });
}

export const FINDINGS_POLL_MS = 10_000;

/** The findings of an executed step (never the edge case generation, which has none), read again while the entry runs. */
export function useStepFindings(campaignId: string, step: CampaignStep, running: boolean) {
  const client = useOperatorClient();
  return useQuery({
    queryKey: ["history", client?.baseUrl, "findings", campaignId, step],
    queryFn: ({ signal }) => getFindings(client as OperatorClient, campaignId, step, signal),
    enabled: client !== null && step !== "edge_case_generation",
    refetchInterval: running ? FINDINGS_POLL_MS : false,
    placeholderData: keepPreviousData,
    retry: retryUnlessUnreachable,
  });
}

/** Buckets asked for: enough for a smooth chart, few enough for a slow link. */
export const MACHINE_USE_POINTS = 300;

/** The machine use over the entry's run, read again while the entry runs, a bucket apart (machineUsePollMs); a control node without the route answers 404, which is not retried. */
export function useMachineUse(campaignId: string, running: boolean) {
  const client = useOperatorClient();
  return useQuery({
    queryKey: ["history", client?.baseUrl, "machine-use", campaignId],
    queryFn: ({ signal }) => getMachineUse(client as OperatorClient, campaignId, MACHINE_USE_POINTS, signal),
    enabled: client !== null,
    refetchInterval: (query) => (running && !isMissingRoute(query.state.error) ? machineUsePollMs(query.state.data?.bucket_s) : false),
    placeholderData: keepPreviousData,
    retry: retryUnlessUnreachable,
  });
}

/** How many outputs an export of the entry would carry and how large they are; read when the export dialog opens. */
export function useExportSize(campaignId: string, enabled: boolean) {
  const client = useOperatorClient();
  return useQuery({
    queryKey: ["history", client?.baseUrl, "export-size", campaignId],
    queryFn: async ({ signal }) => (await (client as OperatorClient).request("GET", `/cluster/campaigns/${encodeURIComponent(campaignId)}/export/size`, exportSizeSchema, { signal })).data,
    enabled: client !== null && enabled,
    retry: retryUnlessUnreachable,
  });
}

/** How many dropped and how many failed tasks the failure reasons read at most: enough for the reasons that matter, one request each. */
export const FAILURE_TASKS_READ = 200;
export const FAILURES_POLL_MS = 10_000;

/**
 * The dropped and the failed tasks of an entry (the first `FAILURE_TASKS_READ` of each), for the
 * reasons they share. Read only when the entry has such tasks, again every few seconds while it runs.
 */
export function useTaskFailures(campaignId: string, enabled: boolean, running: boolean) {
  const client = useOperatorClient();
  return useQuery({
    queryKey: ["history", client?.baseUrl, "failures", campaignId],
    queryFn: async ({ signal }) => {
      const target = client as OperatorClient;
      const [failed, dropped] = await Promise.all([
        target.listTasks(campaignId, { state: "failed", limit: FAILURE_TASKS_READ }, signal),
        target.listTasks(campaignId, { state: "dropped", limit: FAILURE_TASKS_READ }, signal),
      ]);
      const tasks = [...failed.items, ...dropped.items];
      return { tasks, total: (failed.total ?? failed.items.length) + (dropped.total ?? dropped.items.length) };
    },
    enabled: client !== null && enabled,
    refetchInterval: running ? FAILURES_POLL_MS : false,
    placeholderData: keepPreviousData,
    retry: retryUnlessUnreachable,
  });
}

/** Deletes a final entry; the list is read again and the entry's cached queries are dropped. */
export function useDeleteEntry(campaignId: string, onDeleted: () => void) {
  const client = useOperatorClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => deleteCampaign(client as OperatorClient, campaignId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["history", client?.baseUrl, "list"] });
      queryClient.removeQueries({ queryKey: ["history", client?.baseUrl, "tasks", campaignId] });
      queryClient.removeQueries({ queryKey: ["campaigns", client?.baseUrl, "detail", campaignId] });
      onDeleted();
    },
  });
}

import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { RuleFilter } from "../../domain/cluster/historyApi";
import type { CampaignStep } from "../../domain/cluster/schemas";
import { DEFAULT_ANALYTICS_CHOICE, readAnalyticsChoice, type AnalyticsChoice } from "./analytics/analyticsChoice";
import { INITIAL_LIST_VIEW, listViewReducer, type ListViewAction, type ListViewState } from "./campaignModel";
import { OUTPUT_PAGE_SIZE } from "./historyModel";
import { sameRuleFilter } from "./ruleFilter";
import { DEFAULT_STEP_TASK_QUERY, type StepTaskQuery } from "./useHistoryData";

/** How many entries' and steps' task tables are remembered; the least recently changed is forgotten first. */
export const TASK_TABLE_VIEWS_KEPT = 40;
/** How many rule filters the rule filter dialog offers again. */
export const RECENT_RULE_FILTERS_KEPT = 6;

/** A step's task table of one entry as the operator left it: its filters, order and page. */
export interface TaskTableView {
  query: StepTaskQuery;
  page: number;
}

export const DEFAULT_TASK_TABLE_VIEW: TaskTableView = { query: DEFAULT_STEP_TASK_QUERY, page: 0 };

export function taskTableKey(campaignId: string, step: CampaignStep): string {
  return `${campaignId}:${step}`;
}

/**
 * What Campaign History shows: the list, or one entry of a cluster with the step tab it shows, or one task of that entry.
 * Persisted per browser (`scenegems:history-view`), so a reload comes back to the same entry, and so are the choices
 * of the tables: the rows per page of the list and of the task tables, each step's task table per entry (its
 * filters, rule filter, order and page), the rule filters applied last, what the analytics show and the grids of the figures.
 * The list's filters and page are kept in memory only, so Back from an entry returns to the same view.
 * Other sections open an entry with `showHistoryEntry` (`showHistory.ts`).
 */
export interface HistoryViewState {
  /** The cluster the open entry belongs to; an entry of another cluster is not shown. */
  clusterId: string | null;
  /** The open entry, or null for the list. */
  entryId: string | null;
  /** The step tab of the open entry. */
  step: CampaignStep | null;
  /** The task of the open entry that is shown instead of the entry's page, or null. */
  taskId: number | null;
  openTask: (taskId: number) => void;
  closeTask: () => void;
  openEntry: (clusterId: string | null, entryId: string) => void;
  closeEntry: () => void;
  setStep: (step: CampaignStep) => void;
  /** The list's filters and page (not persisted; its page size is). */
  listView: ListViewState;
  updateListView: (action: ListViewAction) => void;
  /** The rows per page of every step's task table. */
  taskPageSize: number;
  setTaskPageSize: (pageSize: number) => void;
  /** Each step's task table by `taskTableKey`, oldest change first. */
  taskTableViews: Record<string, TaskTableView>;
  setTaskTableView: (key: string, view: TaskTableView) => void;
  /** The rule filters applied last, newest first. */
  recentRuleFilters: RuleFilter[];
  rememberRuleFilter: (filter: RuleFilter) => void;
  /** The view and the choices of the analytics, for every campaign. */
  analytics: AnalyticsChoice;
  setAnalytics: (change: Partial<AnalyticsChoice>) => void;
  /** How many panels of a figure are beside each other, by the figure's `gridKey`; a figure not in it chooses itself. */
  figureGrids: Record<string, number>;
  /** Null lets the figure choose again. */
  setFigureGrid: (key: string, columns: number | null) => void;
}

type PersistedHistoryView = Pick<HistoryViewState, "clusterId" | "entryId" | "step" | "taskId" | "taskPageSize" | "taskTableViews" | "recentRuleFilters" | "analytics" | "figureGrids"> & { listPageSize: number };

/** The views with `key` set to `view` as the newest change, at most `TASK_TABLE_VIEWS_KEPT` of them. */
export function withTaskTableView(views: Record<string, TaskTableView>, key: string, view: TaskTableView): Record<string, TaskTableView> {
  const { [key]: _replaced, ...others } = views;
  void _replaced;
  const kept = Object.entries(others).slice(-(TASK_TABLE_VIEWS_KEPT - 1));
  return { ...Object.fromEntries(kept), [key]: view };
}

/** The rule filters with `filter` first, once, at most `RECENT_RULE_FILTERS_KEPT`; a filter without conditions changes nothing. */
export function withRecentRuleFilter(recent: readonly RuleFilter[], filter: RuleFilter): RuleFilter[] {
  if (filter.conditions.length === 0) {
    return [...recent];
  }
  return [filter, ...recent.filter((other) => !sameRuleFilter(other, filter))].slice(0, RECENT_RULE_FILTERS_KEPT);
}

function isRuleFilter(value: unknown): value is RuleFilter {
  const filter = value as RuleFilter | null;
  return (
    typeof filter === "object" &&
    filter !== null &&
    (filter.match === "all" || filter.match === "any") &&
    Array.isArray(filter.conditions) &&
    filter.conditions.every((condition) => typeof condition?.vessel === "string" && typeof condition.outcome === "string" && typeof condition.scope === "string" && Array.isArray(condition.rules))
  );
}

/** A stored table view as the table reads it: what it does not hold, or holds in another shape, takes the default. */
export function readTaskTableView(stored: TaskTableView | undefined): TaskTableView {
  if (stored === undefined || typeof stored !== "object" || stored === null) {
    return DEFAULT_TASK_TABLE_VIEW;
  }
  const query = { ...DEFAULT_STEP_TASK_QUERY, ...(typeof stored.query === "object" && stored.query !== null ? stored.query : {}) };
  return {
    query: isRuleFilter(query.ruleFilter) ? query : { ...query, ruleFilter: DEFAULT_STEP_TASK_QUERY.ruleFilter },
    page: Number.isInteger(stored.page) && stored.page > 0 ? stored.page : 0,
  };
}

/** The stored grids, those that are no number of columns left out. */
function readFigureGrids(stored: unknown): Record<string, number> {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
    return {};
  }
  return Object.fromEntries(Object.entries(stored).filter(([, columns]) => Number.isInteger(columns) && columns > 0));
}

/** The grids with the one of `key` changed, or without it. */
export function withFigureGrid(grids: Record<string, number>, key: string, columns: number | null): Record<string, number> {
  const { [key]: _replaced, ...others } = grids;
  void _replaced;
  return columns === null ? others : { ...others, [key]: columns };
}

function positiveSize(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** The stored view over the store's initial state; version 1 stored only the open entry, so the rest keeps its default. */
export function mergeStoredHistoryView<T extends HistoryViewState>(persisted: unknown, current: T): T {
  const stored = (persisted ?? {}) as Partial<PersistedHistoryView>;
  const { listPageSize, taskPageSize, taskTableViews, recentRuleFilters, analytics, figureGrids, ...view } = stored;
  return {
    ...current,
    ...view,
    listView: { ...current.listView, pageSize: positiveSize(listPageSize, current.listView.pageSize) },
    taskPageSize: positiveSize(taskPageSize, current.taskPageSize),
    taskTableViews: typeof taskTableViews === "object" && taskTableViews !== null && !Array.isArray(taskTableViews) ? taskTableViews : current.taskTableViews,
    recentRuleFilters: Array.isArray(recentRuleFilters) ? recentRuleFilters.filter(isRuleFilter).slice(0, RECENT_RULE_FILTERS_KEPT) : current.recentRuleFilters,
    analytics: readAnalyticsChoice(analytics),
    figureGrids: readFigureGrids(figureGrids),
  };
}

export const useHistoryStore = create<HistoryViewState>()(
  persist(
    (set) => ({
      clusterId: null,
      entryId: null,
      step: null,
      taskId: null,
      openTask: (taskId) => set({ taskId }),
      closeTask: () => set({ taskId: null }),
      openEntry: (clusterId, entryId) => set((state) => (state.clusterId === clusterId && state.entryId === entryId ? state : { clusterId, entryId, step: null, taskId: null })),
      closeEntry: () => set({ entryId: null, step: null, taskId: null }),
      setStep: (step) => set({ step }),
      listView: INITIAL_LIST_VIEW,
      updateListView: (action) =>
        set((state) => {
          const listView = listViewReducer(state.listView, action);
          return listView === state.listView ? state : { listView };
        }),
      taskPageSize: OUTPUT_PAGE_SIZE,
      setTaskPageSize: (taskPageSize) => set({ taskPageSize }),
      taskTableViews: {},
      setTaskTableView: (key, view) => set((state) => ({ taskTableViews: withTaskTableView(state.taskTableViews, key, view) })),
      recentRuleFilters: [],
      rememberRuleFilter: (filter) => set((state) => ({ recentRuleFilters: withRecentRuleFilter(state.recentRuleFilters, filter) })),
      analytics: DEFAULT_ANALYTICS_CHOICE,
      setAnalytics: (change) => set((state) => ({ analytics: { ...state.analytics, ...change } })),
      figureGrids: {},
      setFigureGrid: (key, columns) => set((state) => ({ figureGrids: withFigureGrid(state.figureGrids, key, columns) })),
    }),
    {
      name: "scenegems:history-view",
      version: 1,
      partialize: (state): PersistedHistoryView => ({
        clusterId: state.clusterId,
        entryId: state.entryId,
        step: state.step,
        taskId: state.taskId,
        listPageSize: state.listView.pageSize,
        taskPageSize: state.taskPageSize,
        taskTableViews: state.taskTableViews,
        recentRuleFilters: state.recentRuleFilters,
        analytics: state.analytics,
        figureGrids: state.figureGrids,
      }),
      merge: mergeStoredHistoryView,
    }
  )
);

/** The entry to show for the selected cluster, or null for the list. */
export function selectOpenEntry(state: Pick<HistoryViewState, "clusterId" | "entryId">, clusterId: string | null): string | null {
  return state.entryId !== null && state.clusterId === clusterId ? state.entryId : null;
}

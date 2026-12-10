import { describe, expect, it } from "vitest";
import type { RuleFilter } from "../../domain/cluster/historyApi";
import { DEFAULT_ANALYTICS_CHOICE } from "./analytics/analyticsChoice";
import { INITIAL_LIST_VIEW } from "./campaignModel";
import {
  DEFAULT_TASK_TABLE_VIEW,
  mergeStoredHistoryView,
  readTaskTableView,
  RECENT_RULE_FILTERS_KEPT,
  TASK_TABLE_VIEWS_KEPT,
  taskTableKey,
  useHistoryStore,
  withFigureGrid,
  withRecentRuleFilter,
  withTaskTableView,
  type TaskTableView,
} from "./historyStore";
import { OWN_SHIP, ruleCondition, TARGET_SHIP } from "./ruleFilter";
import { DEFAULT_STEP_TASK_QUERY } from "./useHistoryData";

const ownShipFailed: RuleFilter = { match: "all", conditions: [ruleCondition({ vessel: OWN_SHIP })] };
const targetFailed: RuleFilter = { match: "all", conditions: [ruleCondition({ vessel: TARGET_SHIP })] };

function view(page: number): TaskTableView {
  return { query: DEFAULT_STEP_TASK_QUERY, page };
}

describe("the remembered task tables", () => {
  it("keeps the newest change last and forgets the oldest beyond the limit", () => {
    let views: Record<string, TaskTableView> = {};
    for (let index = 0; index < TASK_TABLE_VIEWS_KEPT + 3; index += 1) {
      views = withTaskTableView(views, taskTableKey(`c${index}`, "simulation"), view(index));
    }
    const keys = Object.keys(views);
    expect(keys).toHaveLength(TASK_TABLE_VIEWS_KEPT);
    expect(keys[0]).toBe("c3:simulation");
    // A change moves the table to the end, so it is forgotten last
    views = withTaskTableView(views, "c3:simulation", view(9));
    expect(Object.keys(views).at(-1)).toBe("c3:simulation");
    expect(Object.keys(views)).toHaveLength(TASK_TABLE_VIEWS_KEPT);
    expect(views["c3:simulation"].page).toBe(9);
  });

  it("reads a stored view, and takes the default for what it lacks or holds in another shape", () => {
    expect(readTaskTableView(undefined)).toBe(DEFAULT_TASK_TABLE_VIEW);
    const stored = { query: { state: "failed", ruleFilter: ownShipFailed }, page: 3 } as unknown as TaskTableView;
    expect(readTaskTableView(stored)).toEqual({ query: { ...DEFAULT_STEP_TASK_QUERY, state: "failed", ruleFilter: ownShipFailed }, page: 3 });
    const broken = { query: { ruleFilter: { match: "all", conditions: [{ vessel: 1 }] } }, page: -2 } as unknown as TaskTableView;
    expect(readTaskTableView(broken)).toEqual({ query: DEFAULT_STEP_TASK_QUERY, page: 0 });
  });
});

describe("the rule filters used before", () => {
  it("puts the newest first, once, and keeps a few", () => {
    let recent: RuleFilter[] = [];
    recent = withRecentRuleFilter(recent, ownShipFailed);
    recent = withRecentRuleFilter(recent, targetFailed);
    recent = withRecentRuleFilter(recent, { ...ownShipFailed });
    expect(recent).toEqual([ownShipFailed, targetFailed]);
    // A filter without conditions is no choice to offer again
    expect(withRecentRuleFilter(recent, { match: "any", conditions: [] })).toEqual(recent);
    for (let index = 0; index < RECENT_RULE_FILTERS_KEPT + 2; index += 1) {
      recent = withRecentRuleFilter(recent, { match: "all", conditions: [ruleCondition({ vessel: `ts${index}` })] });
    }
    expect(recent).toHaveLength(RECENT_RULE_FILTERS_KEPT);
    expect(recent[0].conditions[0].vessel).toBe(`ts${RECENT_RULE_FILTERS_KEPT + 1}`);
  });
});

describe("the stored history view", () => {
  const current = useHistoryStore.getState();

  it("takes a version 1 store, which held only the open entry, with the defaults for the rest", () => {
    const merged = mergeStoredHistoryView({ clusterId: "k", entryId: "c1", step: "simulation", taskId: null }, current);
    expect(merged).toMatchObject({ clusterId: "k", entryId: "c1", step: "simulation", taskPageSize: 20, taskTableViews: {}, recentRuleFilters: [], analytics: DEFAULT_ANALYTICS_CHOICE });
    expect(merged.listView).toEqual(INITIAL_LIST_VIEW);
  });

  it("brings back what the analytics show, and changes one choice at a time", () => {
    expect(mergeStoredHistoryView({ analytics: { view: "rules", groupBy: "encounter", subject: "nobody" } }, current).analytics).toEqual({ view: "rules", groupBy: "encounter", subject: "all", scenarios: "all", ruleStep: null, leftOutRules: [] });
    useHistoryStore.getState().setAnalytics({ groupBy: "role" });
    expect(useHistoryStore.getState().analytics).toEqual({ ...DEFAULT_ANALYTICS_CHOICE, groupBy: "role" });
    useHistoryStore.getState().setAnalytics(DEFAULT_ANALYTICS_CHOICE);
  });

  it("brings back the grids of the figures, and drops what is no number of columns", () => {
    const grids = (stored: unknown) => mergeStoredHistoryView({ figureGrids: stored }, current).figureGrids;
    expect(grids({ machine_use: 2, by_group: 0, map: "3", rules: 1.5 })).toEqual({ machine_use: 2 });
    expect([undefined, null, [2], "2"].map(grids)).toEqual([{}, {}, {}, {}]);
  });

  it("keeps the grid of a figure until the figure chooses itself again", () => {
    const { setFigureGrid } = useHistoryStore.getState();
    setFigureGrid("machine_use", 2);
    setFigureGrid("by_group", 5);
    setFigureGrid("machine_use", 3);
    expect(useHistoryStore.getState().figureGrids).toEqual({ machine_use: 3, by_group: 5 });
    setFigureGrid("machine_use", null);
    expect(useHistoryStore.getState().figureGrids).toEqual({ by_group: 5 });
    expect(withFigureGrid({ by_group: 5 }, "other", null)).toEqual({ by_group: 5 });
    setFigureGrid("by_group", null);
  });

  it("brings back the rows per page, the tables and the rule filters used before, and drops what is not a filter", () => {
    const merged = mergeStoredHistoryView(
      { clusterId: null, entryId: null, step: null, taskId: null, listPageSize: 50, taskPageSize: 100, taskTableViews: { "c1:simulation": view(2) }, recentRuleFilters: [ownShipFailed, { match: "maybe" }] },
      current
    );
    expect(merged.listView).toEqual({ ...INITIAL_LIST_VIEW, pageSize: 50 });
    expect(merged.taskPageSize).toBe(100);
    expect(merged.taskTableViews).toEqual({ "c1:simulation": view(2) });
    expect(merged.recentRuleFilters).toEqual([ownShipFailed]);
    expect(mergeStoredHistoryView({ listPageSize: 0, taskPageSize: "20" }, current)).toMatchObject({ listView: INITIAL_LIST_VIEW, taskPageSize: 20 });
  });
});

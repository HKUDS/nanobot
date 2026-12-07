import { describe, expect, it } from "vitest";

import {
  EMPTY_WORKBENCH_STATE,
  MAX_WORKBENCH_PANES,
  addWorkbenchPane,
  attachWorkbenchPane,
  createWorkbenchTab,
  detachWorkbenchPane,
  dissolveWorkbenchTab,
  normalizeWorkbenchState,
  reconcileWorkbench,
  renameWorkbenchTab,
  setWorkbenchLayout,
  setWorkbenchPaneLayoutOrder,
  setWorkbenchSplitRatios,
  workbenchTab,
  workbenchTabForPane,
} from "@/components/workbench/workbench-model";

describe("workbench model", () => {
  it("derives standalone panes, persists explicit groups, and handles detach and dissolve", () => {
    const virtual = workbenchTabForPane(EMPTY_WORKBENCH_STATE, "pane-a");
    expect(virtual.tabKey).not.toBe("pane-a");
    expect(virtual.tab).toEqual({
      explicit: false,
      title: null,
      paneKeys: ["pane-a"],
      layoutPaneKeys: ["pane-a"],
      layout: "columns",
      splitRatios: [],
    });
    expect(EMPTY_WORKBENCH_STATE.tabs).toEqual({});

    const singleton = createWorkbenchTab(EMPTY_WORKBENCH_STATE, "pane-a");
    const singletonMatch = workbenchTabForPane(singleton, "pane-a");
    expect(workbenchTab(singleton, singletonMatch.tabKey)).toMatchObject({
      explicit: true,
      paneKeys: ["pane-a"],
    });
    expect(detachWorkbenchPane(singleton, singletonMatch.tabKey, "pane-a").tabs).toEqual({});

    let named = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
    const namedTabKey = workbenchTabForPane(named, "pane-a").tabKey;
    named = setWorkbenchLayout(named, namedTabKey, "main-stack");
    named = renameWorkbenchTab(named, namedTabKey, "Research");
    expect(workbenchTab(named, namedTabKey)).toEqual({
      explicit: true,
      title: "Research",
      paneKeys: ["pane-a", "pane-b"],
      layoutPaneKeys: ["pane-a", "pane-b"],
      layout: "main-stack",
      splitRatios: [],
    });

    let namedAfterDetach = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
    const detachKey = workbenchTabForPane(namedAfterDetach, "pane-a").tabKey;
    namedAfterDetach = renameWorkbenchTab(namedAfterDetach, detachKey, "Research");
    namedAfterDetach = detachWorkbenchPane(namedAfterDetach, detachKey, "pane-b");
    expect(workbenchTab(namedAfterDetach, detachKey)).toEqual({
      explicit: true,
      title: "Research",
      paneKeys: ["pane-a"],
      layoutPaneKeys: ["pane-a"],
      layout: "columns",
      splitRatios: [],
    });
    expect(normalizeWorkbenchState(namedAfterDetach)).toEqual(namedAfterDetach);
    expect(reconcileWorkbench(namedAfterDetach, new Set(["pane-a"]))).toEqual(namedAfterDetach);

    let multi = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
    const multiKey = workbenchTabForPane(multi, "pane-a").tabKey;
    multi = createWorkbenchTab(multi, "pane-a");
    multi = addWorkbenchPane(multi, "pane-a", "pane-c");
    multi = detachWorkbenchPane(multi, multiKey, "pane-a");
    expect(workbenchTab(multi, multiKey)?.paneKeys).toEqual(["pane-b", "pane-c"]);
    expect(workbenchTabForPane(multi, "pane-a").tab.paneKeys).toEqual(["pane-a"]);
    expect(Object.values(multi.tabs).some((tab) => tab.paneKeys.includes("pane-a"))).toBe(false);

    const grouped = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
    const dissolved = dissolveWorkbenchTab(grouped, workbenchTabForPane(grouped, "pane-a").tabKey);
    expect(dissolved.tabs).toEqual({});
    expect(workbenchTabForPane(dissolved, "pane-a").tab.paneKeys).toEqual(["pane-a"]);
    expect(workbenchTabForPane(dissolved, "pane-b").tab.paneKeys).toEqual(["pane-b"]);
  });

  it("moves panes symmetrically, keeps layout order independent, and caps groups at four panes", () => {
    let moved = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
    const sourceTabKey = workbenchTabForPane(moved, "pane-a").tabKey;
    moved = createWorkbenchTab(moved, "pane-c");
    const targetTabKey = workbenchTabForPane(moved, "pane-c").tabKey;
    moved = attachWorkbenchPane(moved, targetTabKey, "pane-a");
    expect(workbenchTab(moved, sourceTabKey)).toBeNull();
    expect(workbenchTab(moved, targetTabKey)?.paneKeys).toEqual(["pane-c", "pane-a"]);
    moved = attachWorkbenchPane(moved, targetTabKey, "pane-b");
    expect(workbenchTab(moved, targetTabKey)?.paneKeys).toEqual(["pane-c", "pane-a", "pane-b"]);

    let ordered = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
    ordered = addWorkbenchPane(ordered, "pane-a", "pane-c");
    const orderKey = workbenchTabForPane(ordered, "pane-a").tabKey;
    ordered = setWorkbenchPaneLayoutOrder(ordered, orderKey, ["pane-b", "pane-c", "pane-a"]);
    expect(workbenchTab(ordered, orderKey)?.paneKeys).toEqual(["pane-a", "pane-b", "pane-c"]);
    expect(workbenchTab(ordered, orderKey)?.layoutPaneKeys).toEqual(["pane-b", "pane-c", "pane-a"]);

    let capped = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-1");
    for (let index = 2; index <= MAX_WORKBENCH_PANES; index += 1) {
      capped = addWorkbenchPane(capped, "pane-a", `pane-${index}`);
    }
    expect(workbenchTab(capped, workbenchTabForPane(capped, "pane-a").tabKey)?.paneKeys).toEqual([
      "pane-a",
      "pane-1",
      "pane-2",
      "pane-3",
    ]);
  });

  it("stores resize ratios and resets them when geometry changes", () => {
    let state = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
    const tabKey = workbenchTabForPane(state, "pane-a").tabKey;
    state = setWorkbenchSplitRatios(state, tabKey, [0.35]);
    expect(workbenchTab(state, tabKey)?.splitRatios).toEqual([0.35]);
    state = setWorkbenchLayout(state, tabKey, "rows");
    expect(workbenchTab(state, tabKey)?.splitRatios).toEqual([]);
  });

  it("repairs persisted groups and keeps state sparse across thousands of standalone sessions", () => {
    const state = normalizeWorkbenchState({
      version: 1,
      tabs: {
        alpha: {
          title: "Alpha",
          paneKeys: ["pane-a", "pane-b", "pane-b", 9],
          layout: "unknown",
        },
        duplicate: {
          paneKeys: ["pane-b", "deleted"],
          layout: "grid",
        },
        invisible: {
          paneKeys: ["pane-c"],
          layout: "columns",
        },
      },
    });
    const reconciled = reconcileWorkbench(state, new Set(["pane-a", "pane-b", "pane-c"]));
    expect(workbenchTab(reconciled, "alpha")).toEqual({
      explicit: true,
      title: "Alpha",
      paneKeys: ["pane-a", "pane-b"],
      layoutPaneKeys: ["pane-a", "pane-b"],
      layout: "columns",
      splitRatios: [],
    });
    expect(Object.keys(reconciled.tabs)).toEqual(["alpha"]);
    expect(workbenchTabForPane(reconciled, "pane-c").tab.paneKeys).toEqual(["pane-c"]);

    const sessionKeys = Array.from({ length: 2_000 }, (_, index) => `pane-${index}`);
    expect(reconcileWorkbench(EMPTY_WORKBENCH_STATE, new Set(sessionKeys)).tabs).toEqual({});
  });
});

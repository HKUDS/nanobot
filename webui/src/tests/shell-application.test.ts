import { describe, expect, it } from "vitest";
import { detachActivePane, finishPaneCreation, groupPanes } from "@/application/shell/pane-commands";
import { activeScope, reduceSessionOverlay as apply, scopeDestination, sessionOverlay } from "@/application/shell/session-overlay";
import { EMPTY_WORKBENCH_STATE, workbenchTabForPane } from "@/application/shell/workbench-model";

const home = { project_path: "/home", access_mode: "full" } as const;
const project = { project_path: "/project", access_mode: "restricted" } as const;

describe("session overlay", () => {
  it("clears every visible pane, ignores repeat events, and prunes only on complete catalogs", () => {
    const initial = sessionOverlay(new Set(["a", "b", "c"]));
    const visible = apply(initial, { type: "visible", ids: new Set(["a", "b"]) });
    expect(visible.unread).toEqual(new Set(["c"]));
    expect(apply(visible, { type: "thread", id: "c", unread: true })).toBe(visible);
    const created = apply(visible, { type: "created", id: "b", scope: home });
    expect(apply(created, { type: "catalog", known: new Set(["a"]) })).toEqual(sessionOverlay(new Set()));
    expect(initial.unread.size).toBe(3);
  });

  it("keeps the last accepted scope while editing and settles only the matching pane", () => {
    let state = apply(sessionOverlay(new Set()), { type: "created", id: "a", scope: home });
    for (const id of ["a", "b"]) state = apply(state, { type: "requested", id, scope: project });
    expect(state.overrides.a).toBe(home);
    state = apply(state, { type: "ack", id: "a", scope: project });
    expect(state.overrides.a).toBe(project);
    expect(state.edits).toEqual({ b: { pending: project } });
    state = apply(state, { type: "rejected", id: "c", error: "rejected" });
    state = apply(state, { type: "disconnected", error: "closed" });
    expect(state.edits).toEqual({ b: { error: "closed" }, c: { error: "rejected" } });
  });

  it("does not inherit an unrestricted draft in a temporary pane or write to a running chat", () => {
    expect(activeScope(null, true, {}, project, home)).toMatchObject({ project_path: "/home", access_mode: "restricted" });
    expect(activeScope(null, false, {}, project, home)).toBe(project);
    expect(scopeDestination(null, false, false)).toBe("draft");
    expect(scopeDestination("a", false, true)).toBeNull();
    expect(scopeDestination("a", true, true)).toBe("temporary");
    expect(scopeDestination("a", false, false)).toBe("gateway");
  });
});

describe("workbench commands", () => {
  const [a, b, c, d] = ["websocket:a", "websocket:b", "websocket:c", "websocket:d"];
  const workbenchState = groupPanes(EMPTY_WORKBENCH_STATE, [a, b]);
  const { tabKey } = workbenchTabForPane(workbenchState, a);
  const catalog = { workbenchState, sessionsByKey: new Set([a, b]), archivedPaneKeys: new Set<string>() };

  it("does not steal focus on late creation or modify a stale, archived or full split", () => {
    const result = finishPaneCreation(a, tabKey, "c", catalog, false)!;
    expect(result.focus).toBeNull();
    expect(workbenchTabForPane(result.update(workbenchState), c).tab.paneKeys).toEqual([a, b, c]);
    expect(finishPaneCreation(a, tabKey, "c", catalog, true)?.focus).toBe(c);
    expect(finishPaneCreation(a, "stale", "c", catalog, true)).toBeNull();
    expect(finishPaneCreation(a, tabKey, "c", { ...catalog, archivedPaneKeys: new Set([a]) }, true)).toBeNull();
    const full = groupPanes(EMPTY_WORKBENCH_STATE, [a, b, c, d]);
    expect(finishPaneCreation(a, workbenchTabForPane(full, a).tabKey, "e", { ...catalog, workbenchState: full }, true)).toBeNull();
  });

  it("falls back to a listed pane on detach, dissolving a two-pane group", () => {
    const result = detachActivePane(tabKey, [a, c, b], a, a, catalog.sessionsByKey)!;
    expect(result.focus).toBe(b);
    expect(result.update(workbenchState).tabs[tabKey]).toBeUndefined();
    expect(detachActivePane(tabKey, [a, b], a, b, catalog.sessionsByKey)?.focus).toBeUndefined();
  });
});

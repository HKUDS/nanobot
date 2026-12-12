import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import * as workbenchModel from "@/components/workbench/workbench-model";
import { useSidebarState } from "@/hooks/useSidebarState";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ChatSummary, ConnectionStatus, SidebarStatePayload } from "@/lib/types";
import * as workspaceLib from "@/lib/workspace";
import { ClientProvider } from "@/providers/ClientProvider";

type SidebarWrite = {
  state: SidebarStatePayload;
  resolve: (saved?: SidebarStatePayload) => void;
  reject: (error: Error) => void;
};

async function renderLoadedSidebarState() {
  const writes: SidebarWrite[] = [];
  let status: ConnectionStatus = "open";
  let onStatus: ((status: ConnectionStatus) => void) | undefined;
  let onState: ((state: SidebarStatePayload) => void) | undefined;
  const setSidebarState = vi.fn((state: SidebarStatePayload) => new Promise<SidebarStatePayload>(
    (resolve, reject) => writes.push({ state, resolve: (saved = state) => resolve(saved), reject }),
  ));
  const client = {
    get status() { return status; },
    onStatus: (handler: (status: ConnectionStatus) => void) => {
      onStatus = handler;
      handler(status);
      return () => { onStatus = undefined; };
    },
    onSidebarStateUpdate: (handler: (state: SidebarStatePayload) => void) => {
      onState = handler;
      return () => { onState = undefined; };
    },
    setSidebarState,
  } as unknown as NanobotClient;
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
    title_overrides: { "websocket:a": "Saved title", "websocket:b": "Other title" },
  })));
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ClientProvider client={client} token="token">{children}</ClientProvider>
  );
  const hook = renderHook(() => useSidebarState([], false), { wrapper });
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return {
    ...hook,
    writes,
    setSidebarState,
    setStatus: (next: ConnectionStatus) => { status = next; onStatus?.(next); },
    receive: (state: SidebarStatePayload) => onState?.(state),
  };
}

describe("useSidebarState", () => {
  it("normalizes project paths, retries failed reads before allowing edits, and honors server pushes", async () => {
    // 1. Preserves a saved Windows project name across drive-letter normalization
    {
      const { result, receive, unmount } = await renderLoadedSidebarState();
      act(() => receive({ ...result.current.state, project_name_overrides: { "c:/work": "My project" } }));
      expect(result.current.state.project_name_overrides["C:/work"]).toBe("My project");
      unmount();
      cleanup();
    }

    // 2. Blocks writes after a failed read and retries before allowing edits
    {
      const setSidebarState = vi.fn(async (state: SidebarStatePayload) => state);
      const client = {
        status: "open",
        onStatus: () => () => {},
        onSidebarStateUpdate: () => () => {},
        setSidebarState,
      } as unknown as NanobotClient;
      const saved = {
        pinned_keys: ["websocket:old"],
        title_overrides: { "websocket:old": "Saved title" },
        tags_by_key: { "websocket:old": ["important"] },
        session_order: ["websocket:old", "websocket:archived"],
      };
      const fetch = vi.fn()
        .mockRejectedValueOnce(new Error("Gateway restarting"))
        .mockResolvedValue({ ok: true, json: async () => saved });
      vi.stubGlobal("fetch", fetch);
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ClientProvider client={client} token="token">{children}</ClientProvider>
      );
      const { result, unmount } = renderHook(() => useSidebarState([], false), { wrapper });
      await act(async () => {});
      expect(fetch).toHaveBeenCalled();
      await act(async () => {
        await expect(result.current.updateConfirmed((current) => ({ ...current, session_order: [] })))
          .rejects.toThrow("Sidebar state is not loaded");
        await expect(result.current.rename("websocket:old", "New title"))
          .rejects.toThrow("Sidebar state is not loaded");
        await result.current.update((current) => ({ ...current, pinned_keys: ["websocket:new"] }));
      });
      expect(setSidebarState).not.toHaveBeenCalled();
      expect(result.current.loading).toBe(true);
      await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 5_000 });
      expect(result.current.state).toEqual(expect.objectContaining(saved));
      await act(async () => {
        await result.current.update((current) => ({
          ...current, pinned_keys: [...current.pinned_keys, "websocket:new"],
        }));
      });
      expect(setSidebarState).toHaveBeenCalledTimes(1);
      expect(setSidebarState).toHaveBeenCalledWith(expect.objectContaining({
        ...saved, pinned_keys: ["websocket:old", "websocket:new"],
      }));
      unmount();
      cleanup();
    }

    // 3. Preserves pushed state when initial fetch fails or returns an older snapshot
    for (const { outcome, status } of [
      { outcome: "fails", status: 503 },
      { outcome: "returns an older snapshot", status: 200 },
    ]) {
      let resolveInitialFetch!: (response: Response) => void;
      const initialFetch = new Promise<Response>((resolve) => { resolveInitialFetch = resolve; });
      let receive: ((state: SidebarStatePayload) => void) | undefined;
      const setSidebarState = vi.fn(async (state: SidebarStatePayload) => state);
      const client = {
        status: "open",
        onStatus: () => () => {},
        onSidebarStateUpdate: (handler: (state: SidebarStatePayload) => void) => {
          receive = handler;
          return () => { receive = undefined; };
        },
        setSidebarState,
      } as unknown as NanobotClient;
      vi.stubGlobal("fetch", vi.fn().mockReturnValue(initialFetch));
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ClientProvider client={client} token="token">{children}</ClientProvider>
      );
      const { result, unmount } = renderHook(() => useSidebarState([], false), { wrapper });
      const pushed: SidebarStatePayload = {
        ...result.current.state,
        pinned_keys: ["websocket:saved"],
        session_order: ["websocket:saved", "websocket:archived"],
        title_overrides: { "websocket:saved": "Saved title" },
        tags_by_key: { "websocket:saved": ["saved-tag"] },
      };

      act(() => receive?.(pushed));
      expect(result.current.loading, outcome).toBe(false);
      await act(async () => { resolveInitialFetch(Response.json({}, { status })); });
      expect(result.current.state, outcome).toEqual(pushed);
      expect(setSidebarState, outcome).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.update((current) => ({
          ...current, pinned_keys: [...current.pinned_keys, "websocket:new"],
        }));
      });
      expect(setSidebarState, outcome).toHaveBeenCalledWith({
        ...pushed, pinned_keys: ["websocket:saved", "websocket:new"],
      });
      unmount();
      cleanup();
    }

    // 4. Stops a scheduled read retry once a server push supplies state
    vi.useFakeTimers();
    let unmount: (() => void) | undefined;
    try {
      let receive: ((state: SidebarStatePayload) => void) | undefined;
      const client = {
        status: "open",
        onStatus: () => () => {},
        onSidebarStateUpdate: (handler: (state: SidebarStatePayload) => void) => {
          receive = handler;
          return () => { receive = undefined; };
        },
        setSidebarState: vi.fn(async (state: SidebarStatePayload) => state),
      } as unknown as NanobotClient;
      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({}, { status: 503 }))
        .mockResolvedValue(Response.json({}));
      vi.stubGlobal("fetch", fetch);
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ClientProvider client={client} token="token">{children}</ClientProvider>
      );
      const hook = renderHook(() => useSidebarState([], false), { wrapper });
      unmount = hook.unmount;
      await act(async () => {});
      expect(hook.result.current.loading).toBe(true);
      const pushed: SidebarStatePayload = {
        ...hook.result.current.state, pinned_keys: ["websocket:saved"],
      };
      act(() => receive?.(pushed));
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(hook.result.current.loading).toBe(false);
      expect(hook.result.current.state).toEqual(pushed);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  }, 15_000);

  it("orders optimistic updates, queued renames, and drained edits around rename writes", async () => {
    // 1. Confirms each optimistic update only after its snapshot is acknowledged
    {
      const { result, writes, unmount } = await renderLoadedSidebarState();
      const finished: string[] = [];
      act(() => {
        void result.current.updateConfirmed((current) => ({ ...current, pinned_keys: ["a"] }))
          .then(() => finished.push("first"));
        void result.current.updateConfirmed((current) => ({ ...current, session_order: ["b"] }))
          .then(() => finished.push("second"));
        result.current.update((current) => ({ ...current, collapsed_groups: { c: true } }));
      });
      await result.current.updateConfirmed((current) => ({ ...current }));
      expect(result.current.state.session_order).toEqual(["b"]);
      expect(finished).toEqual([]);
      expect(writes).toHaveLength(1);
      await act(async () => { writes[0].resolve(); });
      expect(finished).toEqual(["first"]);
      expect(writes[1].state).toEqual(result.current.state);
      expect(writes[1].state.collapsed_groups).toEqual({ c: true });
      await act(async () => { writes[1].resolve(); });
      expect(finished).toEqual(["first", "second"]);
      await result.current.updateConfirmed((current) => ({ ...current }));
      expect(writes).toHaveLength(2);
      unmount();
      cleanup();
    }

    // 2. Shows queued rename titles immediately without leaking them into earlier writes
    {
      const { result, writes, setSidebarState, receive, unmount } = await renderLoadedSidebarState();
      let first!: Promise<void>;
      let second!: Promise<void>;
      const finished: string[] = [];
      act(() => {
        first = result.current.rename("websocket:a", "First requested").then(() => {
          finished.push("a");
        });
        second = result.current.rename("websocket:b", "Second requested").then(() => {
          finished.push("b");
        });
      });
      expect(setSidebarState).toHaveBeenCalledTimes(1);
      expect(writes[0].state.title_overrides["websocket:a"]).toBe("First requested");
      act(() => receive(writes[0].state));
      expect(result.current.state.title_overrides).toEqual({
        "websocket:a": "First requested", "websocket:b": "Second requested",
      });
      expect(finished).toEqual([]);

      await act(async () => {
        writes[0].resolve({
          ...writes[0].state,
          title_overrides: { "websocket:a": "First canonical", "websocket:b": "Other title" },
        });
        await first;
      });
      expect(finished).toEqual(["a"]);
      expect(result.current.state.title_overrides).toEqual({
        "websocket:a": "First canonical", "websocket:b": "Second requested",
      });
      expect(setSidebarState).toHaveBeenCalledTimes(2);
      expect(writes[1].state.title_overrides).toEqual({
        "websocket:a": "First canonical", "websocket:b": "Second requested",
      });
      await act(async () => { writes[1].resolve(); await second; });
      expect(finished).toEqual(["a", "b"]);
      expect(result.current.state.title_overrides).toEqual({
        "websocket:a": "First canonical", "websocket:b": "Second requested",
      });
      unmount();
      cleanup();
    }

    // 3. Drains optimistic writes before renaming and preserves edits made during the rename
    {
      const { result, writes, setSidebarState, receive, unmount } = await renderLoadedSidebarState();
      let rename!: Promise<void>;
      act(() => {
        void result.current.update((current) => ({ ...current, pinned_keys: ["websocket:a"] }));
        rename = result.current.rename("websocket:a", "Requested title");
        void result.current.update((current) => ({ ...current, session_order: ["websocket:b"] }));
        void result.current.update((current) => ({
          ...current, view: { ...current.view, density: "compact" },
        }));
      });
      expect(setSidebarState).toHaveBeenCalledTimes(1);
      act(() => receive(writes[0].state));
      expect(result.current.state.session_order).toEqual(["websocket:b"]);
      await act(async () => { writes[0].resolve(); });
      expect(setSidebarState).toHaveBeenCalledTimes(2);
      expect(writes[1].state).toEqual(expect.objectContaining({
        pinned_keys: ["websocket:a"],
        session_order: ["websocket:b"],
        view: expect.objectContaining({ density: "compact" }),
      }));
      expect(writes[1].state.title_overrides["websocket:a"]).toBe("Saved title");
      await act(async () => { writes[1].resolve(); });
      expect(setSidebarState).toHaveBeenCalledTimes(3);
      expect(writes[2].state).toEqual({
        ...writes[1].state,
        title_overrides: { "websocket:a": "Requested title", "websocket:b": "Other title" },
      });
      expect(result.current.state.title_overrides["websocket:a"]).toBe("Requested title");

      act(() => {
        void result.current.update((current) => ({ ...current, pinned_keys: [] }));
        void result.current.update((current) => ({
          ...current, tags_by_key: { "websocket:b": ["important"] },
        }));
        void result.current.update((current) => ({
          ...current, view: { ...current.view, density: "comfortable" },
        }));
      });
      expect(setSidebarState).toHaveBeenCalledTimes(3);
      expect(result.current.state.title_overrides["websocket:a"]).toBe("Requested title");
      await act(async () => {
        writes[2].resolve({
          ...writes[2].state,
          title_overrides: { "websocket:a": "Canonical title", "websocket:b": "Other title" },
        });
        await rename;
      });
      expect(result.current.state).toEqual(expect.objectContaining({
        pinned_keys: [],
        session_order: ["websocket:b"],
        tags_by_key: { "websocket:b": ["important"] },
        view: expect.objectContaining({ density: "comfortable" }),
        title_overrides: { "websocket:a": "Canonical title", "websocket:b": "Other title" },
      }));
      expect(setSidebarState).toHaveBeenCalledTimes(4);
      expect(writes[3].state).toEqual(result.current.state);
      await act(async () => { writes[3].resolve(); });
      expect(result.current.state.title_overrides["websocket:a"]).toBe("Canonical title");
      unmount();
    }
  });

  it("handles failed renames by keeping newer renames visible and avoiding automatic retries", async () => {
    // 1. Keeps a newer rename visible when an older write for the same key fails
    {
      const { result, writes, unmount } = await renderLoadedSidebarState();
      let first!: Promise<void>;
      let second!: Promise<void>;
      act(() => {
        first = result.current.rename("websocket:a", "First");
        second = result.current.rename("websocket:a", "Latest");
      });
      expect(result.current.state.title_overrides["websocket:a"]).toBe("Latest");
      await act(async () => {
        writes[0].reject(new Error("Offline"));
        await expect(first).rejects.toThrow("Offline");
      });
      expect(result.current.state.title_overrides["websocket:a"]).toBe("Latest");
      expect(writes[1].state.title_overrides["websocket:a"]).toBe("Latest");
      await act(async () => { writes[1].resolve(); await second; });
      unmount();
      cleanup();
    }

    // 2. Rejects a failed rename without retrying it until the user asks again
    {
      const { result, writes, setSidebarState, setStatus, unmount } = await renderLoadedSidebarState();
      let rename!: Promise<void>;
      act(() => { rename = result.current.rename("websocket:a", "Requested title"); });
      const rejected = expect(rename).rejects.toThrow("Rename failed");
      act(() => {
        void result.current.update((current) => ({ ...current, pinned_keys: ["websocket:b"] }));
      });
      expect(setSidebarState).toHaveBeenCalledTimes(1);
      await act(async () => { writes[0].reject(new Error("Rename failed")); await rejected; });
      expect(result.current.state.title_overrides["websocket:a"]).toBe("Saved title");
      expect(result.current.state.pinned_keys).toEqual(["websocket:b"]);
      expect(setSidebarState).toHaveBeenCalledTimes(2);
      expect(writes[1].state).toEqual(result.current.state);
      await act(async () => { writes[1].resolve(); });
      act(() => { setStatus("closed"); setStatus("open"); });
      expect(setSidebarState).toHaveBeenCalledTimes(2);

      act(() => { rename = result.current.rename("websocket:a", "Requested title"); });
      expect(setSidebarState).toHaveBeenCalledTimes(3);
      expect(result.current.state.title_overrides["websocket:a"]).toBe("Requested title");
      expect(writes[2].state.pinned_keys).toEqual(["websocket:b"]);
      await act(async () => { writes[2].resolve(); await rename; });
      expect(result.current.state.title_overrides["websocket:a"]).toBe("Requested title");
      unmount();
    }
  });

  it("rejects confirmations and renames on save failure or disconnect while retaining ordinary edits for retry", async () => {
    // 1. Rejects confirmations and waiting renames when a save fails
    {
      const { result, writes, setSidebarState, setStatus, unmount } = await renderLoadedSidebarState();
      await act(async () => {
        const pending = [
          result.current.updateConfirmed((current) => ({ ...current, pinned_keys: ["websocket:a"] })),
          result.current.rename("websocket:a", "First requested"),
          result.current.rename("websocket:b", "Second requested"),
          result.current.updateConfirmed((current) => ({ ...current, session_order: ["websocket:b"] })),
        ];
        result.current.update((current) => ({ ...current, tags_by_key: { "websocket:b": ["important"] } }));
        writes[0].reject(new Error("Save failed"));
        await Promise.all(pending.map((save) => expect(save).rejects.toThrow("Save failed")));
      });
      expect(setSidebarState).toHaveBeenCalledTimes(1);
      expect(result.current.state.title_overrides).toEqual({
        "websocket:a": "Saved title", "websocket:b": "Other title",
      });
      expect(result.current.state.tags_by_key).toEqual({ "websocket:b": ["important"] });
      act(() => { setStatus("closed"); setStatus("open"); });
      expect(setSidebarState).toHaveBeenCalledTimes(2);
      expect(writes[1].state).toEqual(result.current.state);
      expect(writes[1].state.pinned_keys).toEqual(["websocket:a"]);
      expect(writes[1].state.session_order).toEqual(["websocket:b"]);
      await act(async () => { writes[1].resolve(); });
      expect(setSidebarState).toHaveBeenCalledTimes(2);
      unmount();
      cleanup();
    }

    // 2. Rejects confirmations and renames on disconnect but saves ordinary offline edits on reconnect
    {
      const { result, writes, setSidebarState, setStatus, unmount } = await renderLoadedSidebarState();
      const offline = "WebUI connection is not open";
      await act(async () => {
        const active = result.current.updateConfirmed((current) => ({ ...current, pinned_keys: ["websocket:a"] }));
        const waiting = result.current.rename("websocket:a", "Requested title");
        setStatus("closed");
        await expect(active).rejects.toThrow(offline);
        await expect(waiting).rejects.toThrow(offline);
        await expect(result.current.rename("websocket:b", "Offline title")).rejects.toThrow(offline);
        await expect(result.current.updateConfirmed((current) => ({ ...current, pinned_keys: [] }))).rejects.toThrow(offline);
        result.current.update((current) => ({ ...current, session_order: ["websocket:b"] }));
        writes[0].resolve();
      });
      expect(setSidebarState).toHaveBeenCalledTimes(1);
      expect(result.current.state.title_overrides).toEqual({
        "websocket:a": "Saved title", "websocket:b": "Other title",
      });
      expect(result.current.state.session_order).toEqual(["websocket:b"]);
      expect(result.current.state.pinned_keys).toEqual(["websocket:a"]);
      act(() => setStatus("open"));
      expect(setSidebarState).toHaveBeenCalledTimes(2);
      expect(writes[1].state).toEqual(result.current.state);
      await act(async () => { writes[1].resolve(); });
      expect(setSidebarState).toHaveBeenCalledTimes(2);
      unmount();
    }
  });

  it("prunes missing sessions across catalog, remote, and concurrent-rename settles without re-pruning on local edits", async () => {
    const makeSession = (id: string): ChatSummary => ({
      key: `websocket:${id}`,
      channel: "websocket",
      chatId: id,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      preview: "",
    });
    const sessionA = makeSession("a");
    const sessionB = makeSession("b");

    // 1. Prunes missing sessions on catalog settle, session deletion, remote push, and concurrent rename deletion
    {
      const writes: SidebarWrite[] = [];
      let onState: ((state: SidebarStatePayload) => void) | undefined;
      const setSidebarState = vi.fn((state: SidebarStatePayload) => new Promise<SidebarStatePayload>(
        (resolve, reject) => writes.push({ state, resolve: (saved = state) => resolve(saved), reject }),
      ));
      const client = {
        status: "open",
        onStatus: (handler: (status: ConnectionStatus) => void) => {
          handler("open");
          return () => {};
        },
        onSidebarStateUpdate: (handler: (state: SidebarStatePayload) => void) => {
          onState = handler;
          return () => { onState = undefined; };
        },
        setSidebarState,
      } as unknown as NanobotClient;
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
        pinned_keys: ["websocket:a", "websocket:b", "websocket:deleted"],
        session_order: ["websocket:deleted", "websocket:a", "websocket:b"],
        title_overrides: {
          "websocket:a": "Title A",
          "websocket:b": "Title B",
          "websocket:deleted": "Stale title",
        },
        tags_by_key: {
          "websocket:a": ["keep"],
          "websocket:deleted": ["stale"],
        },
      })));
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ClientProvider client={client} token="token">{children}</ClientProvider>
      );
      const hook = renderHook(
        ({ sessions, catalogLoaded }: { sessions: ChatSummary[]; catalogLoaded: boolean }) =>
          useSidebarState(sessions, catalogLoaded),
        { initialProps: { sessions: [sessionA], catalogLoaded: false }, wrapper },
      );
      await waitFor(() => expect(hook.result.current.loading).toBe(false));
      expect(setSidebarState).not.toHaveBeenCalled();
      expect(hook.result.current.state.pinned_keys).toEqual(["websocket:a", "websocket:b", "websocket:deleted"]);

      // Catalog settles with A and B -> prunes "websocket:deleted"
      hook.rerender({ sessions: [sessionA, sessionB], catalogLoaded: true });
      await waitFor(() => expect(writes).toHaveLength(1));
      expect(hook.result.current.state.pinned_keys).toEqual(["websocket:a", "websocket:b"]);
      expect(hook.result.current.state.session_order).toEqual(["websocket:a", "websocket:b"]);
      expect(hook.result.current.state.title_overrides).toEqual({
        "websocket:a": "Title A",
        "websocket:b": "Title B",
      });
      expect(hook.result.current.state.tags_by_key).toEqual({ "websocket:a": ["keep"] });
      await act(async () => { writes[0].resolve(); });

      // Remote server push introduces stale session while catalogLoaded && !loading -> prunes immediately
      act(() => {
        onState?.({
          ...hook.result.current.state,
          pinned_keys: ["websocket:a", "websocket:remote-stale"],
          title_overrides: {
            "websocket:a": "Title A",
            "websocket:b": "Title B",
            "websocket:remote-stale": "Ghost",
          },
        });
      });
      expect(hook.result.current.state.pinned_keys).toEqual(["websocket:a"]);
      expect(hook.result.current.state.title_overrides).toEqual({
        "websocket:a": "Title A",
        "websocket:b": "Title B",
      });
      expect(writes).toHaveLength(2);
      expect(writes[1].state.pinned_keys).toEqual(["websocket:a"]);
      await act(async () => { writes[1].resolve(); });

      // In-flight rename on session B while B is concurrently deleted from catalog -> prunes B after rename ack
      let renameDone!: Promise<void>;
      act(() => { renameDone = hook.result.current.rename("websocket:b", "Renamed B"); });
      expect(writes).toHaveLength(3);
      hook.rerender({ sessions: [sessionA], catalogLoaded: true });
      await act(async () => {
        writes[2].resolve();
        await renameDone;
      });
      expect(writes).toHaveLength(4);
      expect(writes[3].state.title_overrides).toEqual({ "websocket:a": "Title A" });
      expect(hook.result.current.state.title_overrides).toEqual({ "websocket:a": "Title A" });
      await act(async () => { writes[3].resolve(); });
      expect(writes).toHaveLength(4);
      hook.unmount();
      cleanup();
    }

    // 2. Local edits (pins, workbench split ratios, confirmed saves, renames) do not re-trigger prune or JSON.stringify
    {
      const sessions = [sessionA, sessionB];
      const writes: SidebarWrite[] = [];
      const setSidebarState = vi.fn((state: SidebarStatePayload) => new Promise<SidebarStatePayload>(
        (resolve, reject) => writes.push({ state, resolve: (saved = state) => resolve(saved), reject }),
      ));
      const client = {
        status: "open",
        onStatus: (handler: (status: ConnectionStatus) => void) => {
          handler("open");
          return () => {};
        },
        onSidebarStateUpdate: () => () => {},
        setSidebarState,
      } as unknown as NanobotClient;
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
        pinned_keys: ["websocket:a"],
        session_order: ["websocket:a", "websocket:b"],
        title_overrides: { "websocket:a": "Title A", "websocket:b": "Title B" },
        project_name_overrides: { "/work/alpha": "Alpha" },
        tags_by_key: { "websocket:a": ["focus"] },
        workbench: {
          version: 1,
          tabs: {
            "tab:split": {
              explicit: true,
              title: "Split",
              paneKeys: ["websocket:a", "websocket:b"],
              layoutPaneKeys: ["websocket:a", "websocket:b"],
              layout: "columns",
              splitRatios: [0.5],
            },
          },
        },
      })));
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ClientProvider client={client} token="token">{children}</ClientProvider>
      );
      const hook = renderHook(() => useSidebarState(sessions, true), { wrapper });
      await waitFor(() => expect(hook.result.current.loading).toBe(false));
      await act(async () => {});

      const initialTitlesRef = hook.result.current.state.title_overrides;
      const initialProjectsRef = hook.result.current.state.project_name_overrides;
      const initialTagsRef = hook.result.current.state.tags_by_key;

      const pruneScanSpy = vi.spyOn(sessions, "map");
      const stringifySpy = vi.spyOn(JSON, "stringify");
      const workbenchNormSpy = vi.spyOn(workbenchModel, "normalizeWorkbenchState");
      const workspaceNormSpy = vi.spyOn(workspaceLib, "normalizeWorkspacePath");
      try {
        // Workbench split-ratio update
        act(() => {
          hook.result.current.update((current) => ({
            ...current,
            workbench: {
              ...current.workbench,
              tabs: {
                ...current.workbench.tabs,
                "tab:split": {
                  ...current.workbench.tabs["tab:split"],
                  splitRatios: [0.35],
                },
              },
            },
          }));
        });
        await act(async () => { writes[0].resolve(); });
        expect(hook.result.current.state.workbench.tabs["tab:split"].splitRatios).toEqual([0.35]);
        expect(hook.result.current.state.title_overrides).toBe(initialTitlesRef);
        expect(hook.result.current.state.project_name_overrides).toBe(initialProjectsRef);
        expect(hook.result.current.state.tags_by_key).toBe(initialTagsRef);
        expect(workbenchNormSpy).toHaveBeenCalledTimes(1);

        // Pin update + confirmed group collapse update
        act(() => {
          hook.result.current.update((current) => ({
            ...current,
            pinned_keys: ["websocket:a", "websocket:b"],
          }));
        });
        await act(async () => { writes[1].resolve(); });

        let confirmed!: Promise<void>;
        act(() => {
          confirmed = hook.result.current.updateConfirmed((current) => ({
            ...current,
            collapsed_groups: { "/work/alpha": true },
          }));
        });
        await act(async () => {
          writes[2].resolve();
          await confirmed;
        });

        // Workbench and workspace normalizers were not re-invoked for pin or collapsed_groups updates
        expect(workbenchNormSpy).toHaveBeenCalledTimes(1);
        expect(workspaceNormSpy).not.toHaveBeenCalled();

        // Session rename
        let renamed!: Promise<void>;
        act(() => { renamed = hook.result.current.rename("websocket:b", "Updated B"); });
        await act(async () => {
          writes[3].resolve();
          await renamed;
        });
        expect(hook.result.current.state.title_overrides["websocket:b"]).toBe("Updated B");

        // Zero post-commit pruneMissingSessions scans and zero JSON.stringify calls across all local edits
        expect(pruneScanSpy).not.toHaveBeenCalled();
        expect(stringifySpy).not.toHaveBeenCalled();
      } finally {
        pruneScanSpy.mockRestore();
        stringifySpy.mockRestore();
        workbenchNormSpy.mockRestore();
        workspaceNormSpy.mockRestore();
      }
      hook.unmount();
      cleanup();
    }
  });
});

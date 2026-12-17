import {
  scenario, connectSpy, setSidebarStateSpy, statusHandlers, sessionUpdateHandlers,
  queryDrawerButton, getDrawerButton, findDrawerButton, jsonResponse, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useSessions } from "@/hooks/useSessions";
import { ReloadCache } from "@/lib/reload-cache";
import type { ChatSummary } from "@/lib/types";
import App from "@/App";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("recovers failed sidebar and session reads without losing saved metadata or panes", async () => {
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      scenario.mockArchivedKeys = ["websocket:chat-a"];
      const initialState = {
        schema_version: 1,
        pinned_keys: ["websocket:chat-b"],
        title_overrides: { "websocket:chat-b": "Roadmap" },
        tags_by_key: {},
        collapsed_groups: {},
        view: {
          density: "comfortable",
          show_archived: false,
          sort: "updated_desc",
        },
        updated_at: null,
      };
      let sidebarReads = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(async (url: string | URL | Request) => {
          const href = String(url);
          if (href === "/api/webui/sidebar-state") {
            if (++sidebarReads === 1) throw new Error("Gateway restarting");
            return { ok: true, json: async () => initialState };
          }
          return { ok: false, status: 404 };
        }),
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => {
        statusHandlers.forEach((handler) => handler("open"));
      });
      const drawer = await openOverview();
      expect(within(drawer).getByText("Loading")).toBeInTheDocument();
      expect(setSidebarStateSpy).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(getDrawerButton(drawer, "Roadmap")).toBeInTheDocument(),
        { timeout: 5_000 },
      );
      expect(queryDrawerButton(drawer, "First chat")).not.toBeInTheDocument();

      fireEvent.pointerDown(within(drawer).getByTestId("mission-control-more-menu"), { button: 0 });
      fireEvent.click(await screen.findByTestId("mission-control-archived-toggle"));
      const overview = await screen.findByTestId("mission-control-view");
      expect(await within(overview).findByText("First chat")).toBeInTheDocument();
    }

    for (const cached of [false, true]) {
      await resetAppScenario();
      const actual = await vi.importActual<typeof import("@/hooks/useSessions")>("@/hooks/useSessions");
      vi.mocked(useSessions).mockImplementation(actual.useSessions);
      const sessions: ChatSummary[] = ["a", "b"].map((id) => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`,
        createdAt: null, updatedAt: null, preview: "",
      }));
      if (cached) {
        new ReloadCache("ws://test/").write("activeSessions", sessions.slice(0, 1));
      }
      const saved = {
        schema_version: 1,
        pinned_keys: ["websocket:chat-b", "websocket:deleted"],
        session_order: ["websocket:chat-a", "websocket:chat-b", "websocket:deleted"],
        title_overrides: {
          "websocket:chat-a": "Saved A", "websocket:chat-b": "Saved B", "websocket:deleted": "Old topic",
        },
        project_name_overrides: {},
        tags_by_key: { "websocket:chat-b": ["important"], "websocket:deleted": ["old"] },
        collapsed_groups: {},
        workbench: {
          version: 1,
          tabs: {
            "tab:saved": {
              explicit: true, title: "Saved group",
              paneKeys: ["websocket:chat-a", "websocket:chat-b", "websocket:unsent", "websocket:deleted"],
              layoutPaneKeys: ["websocket:chat-b", "websocket:chat-a", "websocket:unsent", "websocket:deleted"],
              layout: "columns", splitRatios: [0.4, 0.6],
            },
          },
        },
        view: {
          density: "comfortable", show_archived: false, sort: "updated_desc",
        },
        updated_at: null,
      };
      let sidebarReads = 0;
      let sessionsFail = true;
      let serverSessions = sessions;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/sessions?view=workbench-keys") {
          // Another window still owns the empty pane; only the gateway knows that it exists.
          return jsonResponse({ keys: serverSessions.length ? [...serverSessions.map(row => row.key), "websocket:unsent"] : [] });
        }
        if (String(input).split("?")[0] === "/api/sessions") {
          return sessionsFail
            ? Response.json({}, { status: 503 })
            : jsonResponse({ sessions: serverSessions });
        }
        if (String(input) === "/api/webui/sidebar-state") {
          return ++sidebarReads === 1
            ? Response.json({}, { status: 503 })
            : jsonResponse(saved);
        }
        return Response.json({}, { status: 404 });
      }));

      const markersKey = "nanobot-webui.sidebar.session-updates.v1";
      localStorage.setItem(markersKey, JSON.stringify(["chat-b", "deleted"]));
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      act(() => statusHandlers.forEach((handler) => handler("open")));
      const drawer = await openOverview();
      expect(within(drawer).getByText("Loading")).toBeInTheDocument();
      await waitFor(() => expect(sidebarReads).toBe(2), { timeout: 5_000 });
      await act(async () => {});
      expect(within(drawer).queryByText("Loading")).not.toBeInTheDocument();
      expect(setSidebarStateSpy).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(markersKey)!)).toEqual(["chat-b", "deleted"]);

      // A successful full list can authorize removal; the failed read and cache cannot.
      sessionsFail = false;
      act(() => sessionUpdateHandlers.forEach((handler) => handler("chat-a")));
      expect(await findDrawerButton(drawer, "Saved B")).toBeInTheDocument();
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenLastCalledWith({
        ...saved,
        view: expect.objectContaining(saved.view),
        pinned_keys: ["websocket:chat-b"],
        session_order: ["websocket:chat-a", "websocket:chat-b"],
        title_overrides: { "websocket:chat-a": "Saved A", "websocket:chat-b": "Saved B" },
        tags_by_key: { "websocket:chat-b": ["important"] },
        workbench: {
          version: 1,
          tabs: {
            "tab:saved": {
              ...saved.workbench.tabs["tab:saved"],
              paneKeys: ["websocket:chat-a", "websocket:chat-b", "websocket:unsent"],
              layoutPaneKeys: ["websocket:chat-b", "websocket:chat-a", "websocket:unsent"],
              splitRatios: [],
            },
          },
        },
      }));

      expect(JSON.parse(localStorage.getItem(markersKey)!)).toEqual(["chat-b"]);
      serverSessions = [];
      act(() => sessionUpdateHandlers.forEach((handler) => handler("chat-a")));
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenLastCalledWith({
        ...saved, view: expect.objectContaining(saved.view),
        pinned_keys: [], session_order: [],
        title_overrides: {}, tags_by_key: {}, workbench: { version: 1, tabs: {} },
      }));
      expect(JSON.parse(localStorage.getItem(markersKey)!)).toEqual([]);
    }

    // Bare `/` and Overview suppress false empty states and toast Retry when /api/sessions fails.
    await resetAppScenario();
    {
      const actual = await vi.importActual<typeof import("@/hooks/useSessions")>("@/hooks/useSessions");
      vi.mocked(useSessions).mockImplementation(actual.useSessions);
      let failSessions = true;
      const recoveredSession: ChatSummary = {
        key: "websocket:recovered-1",
        channel: "websocket",
        chatId: "recovered-1",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        title: "Recovered topic",
        preview: "Recovered topic",
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).split("?")[0] === "/api/sessions") {
          return failSessions
            ? Response.json({}, { status: 500 })
            : jsonResponse({ sessions: [recoveredSession] });
        }
        if (String(input) === "/api/webui/sidebar-state") {
          return jsonResponse({});
        }
        return Response.json({}, { status: 404 });
      }));

      render(<App />);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not load topics.");
      expect(screen.queryByRole("heading", { level: 1, name: "New topic" })).not.toBeInTheDocument();

      failSessions = false;
      fireEvent.click(within(alert.closest("[data-toast-tone]") as HTMLElement).getByRole("button", { name: "Retry" }));
      expect(await screen.findByTestId("mission-control-view")).toBeVisible();
      expect(await screen.findByText("Recovered topic")).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    }

    await resetAppScenario();
    {
      const actual = await vi.importActual<typeof import("@/hooks/useSessions")>("@/hooks/useSessions");
      vi.mocked(useSessions).mockImplementation(actual.useSessions);
      window.history.replaceState(null, "", "#/overview");
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).split("?")[0] === "/api/sessions") {
          return Response.json({}, { status: 500 });
        }
        if (String(input) === "/api/webui/sidebar-state") {
          return jsonResponse({});
        }
        return Response.json({}, { status: 404 });
      }));

      render(<App />);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not load topics.");
      await waitFor(() => {
        const overview = screen.getByTestId("mission-control-view");
        expect(overview.closest('[aria-hidden="true"]')).not.toBeNull();
      });
    }
  }, 30_000);
});

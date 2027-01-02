import { scenario, connectSpy, createChatSpy, sendSystemCommandSpy, statusHandlers, readyHandlers, getTopBar, mockFetchRoutes, baseSettingsPayload, resetAppScenario, setSidebarStateSpy, sessionUpdateHandlers, queryDrawerButton, getDrawerButton, findDrawerButton, jsonResponse, setRunning, clickTopBarMenuItem } from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";
import { useSessions } from "@/hooks/useSessions";
import { ReloadCache } from "@/lib/reload-cache";
import type { ChatSummary } from "@/lib/types";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("announces one automatic recovery batch even across page reloads and reconnects", async () => {
    const batch = { id: "startup", count: 5, expiresAt: Date.now() + 60_000 };
    for (const initial of [true, false]) {
      scenario.mockClientStatus = "open";
      scenario.mockDefaultChatId = "ready";
      scenario.startupRecovery = batch;
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      const view = render(<App />);
      await waitFor(() => expect(readyHandlers.size).toBeGreaterThan(0));
      act(() => readyHandlers.forEach(handler => handler()));
      expect(screen.queryAllByText("Gateway restarted. Resumed 5 tasks")).toHaveLength(initial ? 1 : 0);
      if (initial) view.unmount();
    }
    scenario.startupRecovery = { ...batch, id: "old", expiresAt: Date.now() - 1000 };
    act(() => readyHandlers.forEach(handler => handler()));
    expect(screen.queryByText(/Resumed/)).not.toBeInTheDocument();
    scenario.startupRecovery = { ...batch, id: "new", count: 1 };
    act(() => readyHandlers.forEach(handler => handler()));
    expect(screen.getByText("Gateway restarted. Resumed 1 task")).toBeInTheDocument();
    expect(sendSystemCommandSpy).not.toHaveBeenCalled();
  });

  it("recovers restart routes, cross-tab restart markers, and post-restart settings refresh", async () => {
    {
      localStorage.setItem("nanobot-webui.restartStartedAt", String(Date.now()));
      localStorage.setItem("nanobot-webui.restartRoute", "#/settings?section=channels");
      window.history.replaceState(null, "", "/#/new");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/nanobot-features": {
          features: [{
            name: "websocket",
            display_name: "Websocket",
            type: "channel",
            enabled: true,
            installed: true,
            ready: true,
            status: "enabled",
            install_supported: true,
            requires_restart: true,
          }],
          enabled_count: 1,
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(
        await screen.findByRole("heading", { name: "Apps" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Channels" })).toHaveAttribute("aria-pressed", "true");
      expect(within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Channels");
      expect(window.location.hash).toBe("#/settings?section=channels");
    }

    for (const clearWhen of ["before disconnect", "after disconnect"]) {
      await resetAppScenario();
      scenario.mockDefaultChatId = "restart-fixture";
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
      expect(sendSystemCommandSpy).toHaveBeenCalledWith("restart-fixture", "/restart");
      expect(screen.getByRole("button", { name: "Restarting" })).toBeDisabled();
      act(() => {
        if (clearWhen === "before disconnect") localStorage.removeItem("nanobot-webui.restartStartedAt");
        for (const handler of statusHandlers) handler("reconnecting");
        localStorage.removeItem("nanobot-webui.restartStartedAt");
        for (const handler of statusHandlers) handler("open");
        for (const handler of readyHandlers) handler();
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled());
      expect(createChatSpy).not.toHaveBeenCalled();
    }

    await resetAppScenario();
    {
      scenario.mockDefaultChatId = "restart-fixture";
      sendSystemCommandSpy
        .mockRejectedValueOnce(new Error("Restart rejected"))
        .mockResolvedValueOnce(undefined);
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not restart nanobot.");
      expect(alert).toHaveTextContent("Restart rejected");
      expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
      expect(localStorage.getItem("nanobot-webui.restartStartedAt")).toBeNull();
      expect(localStorage.getItem("nanobot-webui.restartRoute")).toBeNull();

      act(() => setRunning(true));
      fireEvent.click(within(alert.closest("[data-toast-tone]") as HTMLElement).getByRole("button", { name: "Retry" }));
      expect(sendSystemCommandSpy).toHaveBeenCalledTimes(1);
      const confirmation = await screen.findByRole("alertdialog", { name: "Restart nanobot now?" });
      fireEvent.click(within(confirmation).getByRole("button", { name: "Restart" }));
      await waitFor(() => expect(sendSystemCommandSpy).toHaveBeenCalledTimes(2));
    }

    await resetAppScenario();
    {
      scenario.mockDefaultChatId = null;
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));

      expect(sendSystemCommandSpy).not.toHaveBeenCalled();
      expect(await screen.findByRole("alert")).toHaveTextContent("Could not restart nanobot.");
      expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
    }

    await resetAppScenario();
    {
      let restartCompleted = false;
      let refreshedSettingsRequests = 0;
      let releaseRefreshedSettings!: () => void;
      const refreshedSettingsReady = new Promise<void>((resolve) => {
        releaseRefreshedSettings = resolve;
      });
      const pendingSettings = {
        ...baseSettingsPayload(),
        requires_restart: true,
        restart_required_sections: ["runtime"],
      };
      const refreshedSettings = {
        ...baseSettingsPayload(),
        requires_restart: false,
        restart_required_sections: [],
      };
      localStorage.setItem("nanobot-webui.restartStartedAt", String(Date.now() - 2_000));
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({
        "/api/settings": () => {
          if (!restartCompleted) return pendingSettings;
          refreshedSettingsRequests += 1;
          if (refreshedSettingsRequests === 1) throw new Error("gateway is still starting");
          return refreshedSettingsReady.then(() => refreshedSettings);
        },
      });

      render(<App />);

      await waitFor(() => {
        expect(screen.getAllByText("Changes take effect after restart").length).toBeGreaterThan(0);
      }, { timeout: 10_000 });

      restartCompleted = true;
      act(() => {
        for (const handler of statusHandlers) handler("reconnecting");
        for (const handler of statusHandlers) handler("open");
        for (const handler of readyHandlers) handler();
      });

      await waitFor(() => expect(refreshedSettingsRequests).toBeGreaterThan(1));
      await act(async () => {
        releaseRefreshedSettings();
        await refreshedSettingsReady;
      });
      fireEvent.click(within(getTopBar()).getByTestId("topbar-back-to-chat"));
      await waitFor(() => expect(window.location.hash).toBe("#/new"));
      expect(await screen.findByRole("heading", { level: 1, name: "New topic" }, { timeout: 10_000 })).toBeInTheDocument();
    }
  }, 30_000);

  it("guards Restart with confirmation when active turns or temporary chats exist and guards Sign out", async () => {
    {
      scenario.mockDefaultChatId = "restart-fixture";
      scenario.mockClientStatus = "open";
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      setRunning(true);
      render(<App />);

      const restartButton = await screen.findByRole("button", { name: "Restart" });
      fireEvent.click(restartButton);
      const activeDialog = await screen.findByRole("alertdialog", { name: "Restart nanobot now?" });
      expect(activeDialog).toHaveAccessibleDescription("Restarting will interrupt active turns in progress.");
      expect(sendSystemCommandSpy).not.toHaveBeenCalled();

      fireEvent.click(within(activeDialog).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(sendSystemCommandSpy).not.toHaveBeenCalled();

      fireEvent.click(restartButton);
      fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Restart nanobot now?" })).getByRole("button", { name: "Restart" }));
      expect(sendSystemCommandSpy).toHaveBeenCalledWith("restart-fixture", "/restart");
    }

    await resetAppScenario();
    {
      scenario.mockDefaultChatId = "restart-fixture";
      scenario.mockClientStatus = "open";
      window.history.replaceState(null, "", "/#/new");
      const base = baseSettingsPayload();
      mockFetchRoutes({
        "/api/settings": {
          ...base,
          agent: { ...base.agent, provider: "openai", resolved_provider: "openai" },
          model_presets: [{ ...base.model_presets[0], provider: "openai", resolved_provider: "openai" }],
          providers: [{ name: "openai", label: "OpenAI", configured: true }],
        },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => {
        statusHandlers.forEach((handler) => handler("open"));
      });
      fireEvent.click(await screen.findByRole("button", { name: "Temporary chat" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "Private scratchpad" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\//));
      const tempChatId = window.location.hash.split("/").at(-1)!;

      await clickTopBarMenuItem(/^Settings/);
      const restartButton = await screen.findByRole("button", { name: "Restart" });
      fireEvent.click(restartButton);
      const tempDialog = await screen.findByRole("alertdialog", { name: "Restart nanobot now?" });
      expect(tempDialog).toHaveAccessibleDescription("Restarting will disconnect and clear temporary chats.");
      expect(sendSystemCommandSpy).not.toHaveBeenCalled();
      fireEvent.click(within(tempDialog).getByRole("button", { name: "Cancel" }));

      act(() => setRunning(true));
      fireEvent.click(restartButton);
      const bothDialog = await screen.findByRole("alertdialog", { name: "Restart nanobot now?" });
      expect(bothDialog).toHaveAccessibleDescription("Restarting will interrupt active turns and clear temporary chats.");
      fireEvent.click(within(bothDialog).getByRole("button", { name: "Restart" }));
      expect(sendSystemCommandSpy).toHaveBeenCalledWith(tempChatId, "/restart");
    }

    await resetAppScenario();
    {
      scenario.mockClientStatus = "open";
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      const signOutButton = await screen.findByRole("button", { name: "Sign out" });
      fireEvent.click(signOutButton);
      const logoutDialog = await screen.findByRole("alertdialog", { name: "Sign out of nanobot?" });
      expect(logoutDialog).toHaveAccessibleDescription(
        "Signing out clears all local unsent drafts and closes all temporary chats in this browser.",
      );
      fireEvent.click(within(logoutDialog).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByLabelText("WebUI password")).not.toBeInTheDocument();

      fireEvent.click(signOutButton);
      fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Sign out of nanobot?" })).getByRole("button", { name: "Sign out" }));
      expect(await screen.findByLabelText("WebUI password")).toBeInTheDocument();
    }
  }, 30_000);
});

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

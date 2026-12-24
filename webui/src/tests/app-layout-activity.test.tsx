import {
  scenario, connectSpy, attachSpy, statusHandlers, activeDialogueHandlers, mockFetchRoutes,
  updateActiveDialogueSpy, setRunning, readStateHandlers, clickTopBarMenuItem,
  queryDrawerButton, getDrawerButton, findDrawerButton, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";
import { useSessions } from "@/hooks/useSessions";
import { openOverview } from "./open-overview";

async function useServerSessionRows() {
  const actual = await vi.importActual<typeof import("@/hooks/useSessions")>("@/hooks/useSessions");
  vi.mocked(useSessions).mockImplementation(actual.useSessions);
  const list = () => ({ sessions: scenario.mockSessions.map(row => ({
    key: row.key, created_at: row.createdAt, updated_at: row.updatedAt, title: row.title,
    preview: row.preview, run_started_at: row.runStartedAt, read_state: row.readState,
  })) });
  mockFetchRoutes({ "/api/sessions": list, "/api/sessions?archived=false": list });
}

describe("App layout", () => {
  it("tracks session activity indicators, Active topics panel pinning, lifecycle replay, and hash restore", async () => {
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Working chat",
          readState: { generation: "g", latest: 1, read: 1 },
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Quiet chat",
        },
      ];

      await useServerSessionRows();
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "Working chat");

      act(() => setRunning(true));
      expect(within(drawer).getByRole("img", { name: "Agent running" })).toBeInTheDocument();

      act(() => {
        setRunning(false);
        readStateHandlers.forEach(handler => handler("chat-a", { generation: "g", latest: 2, read: 1 }));
      });
      expect(within(drawer).queryByRole("img", { name: "Agent running" }))
        .not.toBeInTheDocument();
      expect(within(drawer).getByRole("img", { name: "New activity" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(getDrawerButton(drawer, "Working chat"));
      });
      const afterSelection = await openOverview();
      expect(within(afterSelection).getByRole("img", { name: "New activity" })).toBeInTheDocument();
      act(() => readStateHandlers.forEach(handler => handler("chat-a", { generation: "g", latest: 2, read: 2 })));
      expect(within(afterSelection).queryByRole("img", { name: "New activity" }))
        .not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Active work",
          readState: { generation: "g", latest: 2, read: 2 },
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Other chat",
        },
      ];

      await useServerSessionRows();
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "Active work");

      await act(async () => {
        fireEvent.click(getDrawerButton(drawer, "Active work"));
      });
      await waitFor(() => expect(document.title).toContain("Active work"));

      const open = await openOverview();
      act(() => setRunning(true));
      expect(within(open).getByRole("img", { name: "Agent running" })).toBeInTheDocument();

      act(() => {
        setRunning(false);
        readStateHandlers.forEach(handler => handler("chat-a", { generation: "g", latest: 3, read: 2 }));
      });
      expect(within(open).queryByRole("img", { name: "Agent running" }))
        .not.toBeInTheDocument();
      expect(within(open).getByRole("img", { name: "New activity" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(getDrawerButton(open, "Active work"));
      });
      act(() => readStateHandlers.forEach(handler => handler("chat-a", { generation: "g", latest: 3, read: 3 })));
      expect(within(await openOverview()).queryByRole("img", { name: "New activity" }))
        .not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Open chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Scheduled update target",
          readState: { generation: "g", latest: 0, read: 0 },
        },
      ];

      await useServerSessionRows();
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await act(async () => {
        fireEvent.click(await findDrawerButton(drawer, "Open chat"));
      });

      act(() => { statusHandlers.forEach(handler => handler("open")); });
      act(() => readStateHandlers.forEach(handler => handler("chat-b", { generation: "g", latest: 1, read: 0 })));
      act(() => readStateHandlers.forEach(handler => handler("chat-b", { generation: "g", latest: 1, read: 0 })));

      const reopened = await openOverview();
      expect(within(reopened).getByRole("img", { name: "New activity" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(getDrawerButton(reopened, "Scheduled update target"));
      });

      act(() => readStateHandlers.forEach(handler => handler("chat-b", { generation: "g", latest: 1, read: 1 })));
      const afterReading = await openOverview();
      expect(within(afterReading).queryByRole("img", { name: "New activity" })).not.toBeInTheDocument();
      await act(async () => { fireEvent.click(getDrawerButton(afterReading, "Open chat")); });
      expect(updateActiveDialogueSpy.mock.calls).toEqual([
        ["websocket:chat-a", { viewed: true, unread: false }],
        ["websocket:chat-b", { unread: true }],
        ["websocket:chat-b", { viewed: true, unread: false }],
        ["websocket:chat-a", { viewed: true, unread: false }],
      ]);
      act(() => activeDialogueHandlers.forEach(handler => handler([{
        key: "websocket:chat-b", sequence: 2, viewed_until_ms: Date.now() + 60_000, active_until_ms: 0,
        running: false, queued: false, recovery: false, unread: false, pinned: false,
      }])));
      expect(screen.queryByRole("region", { name: "Active topics" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("live-pulse-trigger"));
      const activePanel = screen.getByRole("dialog", { name: "Active topics" });
      const activeRow = within(activePanel).getByRole("button", { name: /Scheduled update target/ });
      expect(activeRow).toBeVisible();
      expect(within(activeRow).queryByRole("img")).toBeNull();
      fireEvent.click(within(activePanel).getByTestId("active-dialogue-pin-websocket:chat-b"));
      expect(updateActiveDialogueSpy).toHaveBeenLastCalledWith("websocket:chat-b", { pinned: true });
    }

    await resetAppScenario();
    {
      vi.stubGlobal("innerWidth", 1440);
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Open chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Background chat",
        },
      ];
      try {
        render(<App />);
        await waitFor(() => expect(connectSpy).toHaveBeenCalled());
        const drawer = await openOverview();
        await act(async () => {
          fireEvent.click(await findDrawerButton(drawer, "Open chat"));
        });
        act(() => activeDialogueHandlers.forEach(handler => handler([{
          key: "websocket:chat-b", sequence: 1, viewed_until_ms: Date.now() + 60_000, active_until_ms: 0,
          running: true, queued: false, recovery: false, unread: false, pinned: false,
        }])));
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();

        await openOverview();
        expect(screen.queryByRole("region", { name: "Active topics" })).not.toBeInTheDocument();
        expect(screen.getByTestId("live-pulse-trigger")).toBeVisible();

        await clickTopBarMenuItem(/^Settings/);
        expect(screen.queryByRole("region", { name: "Active topics" })).not.toBeInTheDocument();
        expect(screen.getByTestId("live-pulse-trigger")).toBeVisible();

        fireEvent.click(screen.getByTestId("live-pulse-trigger"));
        fireEvent.click(screen.getByRole("button", { name: "Pin panel" }));
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();

        await openOverview();
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
        fireEvent.click(within(screen.getByRole("region", { name: "Active topics" })).getByRole("button", { name: /Background chat/ }));
        await waitFor(() => expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument());
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
      } finally {
        localStorage.removeItem("nanobot-webui.active-dialogues-panel");
        vi.unstubAllGlobals();
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Running after reload",
          runStartedAt: 12_345,
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Completed after reload",
          readState: { generation: "g", latest: 1, read: 0 },
        },
      ];

      const { rerender } = render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await waitFor(() => expect(attachSpy).toHaveBeenCalledWith("chat-a"));
      expect(within(drawer).queryByRole("img", { name: "Agent running" })).not.toBeInTheDocument();
      act(() => setRunning(true));
      expect(within(drawer).getByRole("img", { name: "Agent running" })).toBeInTheDocument();
      expect(within(drawer).getByRole("img", { name: "New activity" })).toBeInTheDocument();
      act(() => setRunning(false));
      scenario.mockSessions = scenario.mockSessions.map((session) => ({ ...session }));
      rerender(<App />);
      expect(within(drawer).queryByRole("img", { name: "Agent running" })).not.toBeInTheDocument();
    }

    for (const archived of [false, true]) {
      await resetAppScenario();
      if (archived) scenario.mockArchivedKeys = ["websocket:chat-a"];
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Active after reload",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Other chat",
        },
      ];
      window.history.replaceState(
        null,
        "",
        `/#/chat/${encodeURIComponent("websocket:chat-a")}`,
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await waitFor(() => expect(document.title).toBe("Active after reload"));
      expect(window.location.hash).toBe(
        `#/chat/${encodeURIComponent("websocket:chat-a")}`,
      );
      const drawer = await openOverview();
      expect(Boolean(queryDrawerButton(drawer, "Active after reload"))).toBe(!archived);
    }
  }, 30_000);
});

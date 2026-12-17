import {
  scenario, connectSpy, setSidebarStateSpy, sendMessageSpy, statusHandlers, getTopBar,
  queryDrawerButton, getDrawerButton, findDrawerButton, mockFetchRoutes, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ChatSummary, SidebarStatePayload } from "@/lib/types";
import App from "@/App";
import { openOverview } from "./open-overview";
import { mockBrowserFocus } from "./browser-focus";

describe("App layout", () => {
  it("handles mobile drawer navigation, action menus, inline rename, and session mention titles", async () => {
    {
      scenario.restoreBrowserFocus = mockBrowserFocus();
      const user = userEvent.setup();
      scenario.mockSessions = ["First", "Second"].map((title, index) => ({
        key: `websocket:mobile-${index}`,
        channel: "websocket",
        chatId: `mobile-${index}`,
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: `${title} mobile chat`,
      }));
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })));

      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      for (const title of ["First", "First", "Second"]) {
        await user.click(screen.getByTestId("topbar-overview-button"));
        const overview = await screen.findByTestId("mission-control-view");
        expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
        await user.click(await findDrawerButton(overview, `${title} mobile chat`));
        await waitFor(() => expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument());
        await waitFor(() => expect(document.title).toBe(`${title} mobile chat`));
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
          preview: "Existing chat",
        },
      ];
      vi.stubGlobal(
        "matchMedia",
        vi.fn().mockImplementation((query: string) => ({
          matches: !query.includes("1024px"),
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "Existing chat");

      fireEvent.pointerDown(
        within(drawer).getByLabelText("Topic actions for Existing chat"),
        { button: 0 },
      );

      const deleteItem = await screen.findByRole("menuitem", {
        name: "Delete",
      });
      expect(deleteItem).toBeInTheDocument();

      fireEvent.click(deleteItem);
      expect(await screen.findByRole("button", { name: "Undo" })).toBeVisible();
      expect(queryDrawerButton(drawer, "Existing chat")).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      scenario.restoreBrowserFocus = mockBrowserFocus();
      const user = userEvent.setup();
      scenario.mockSessions = [{
        key: "websocket:chat-a", channel: "websocket", chatId: "chat-a",
        createdAt: null, updatedAt: null, title: "Existing chat", preview: "",
      }];
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      const persisted: { state?: SidebarStatePayload } = {};
      mockFetchRoutes({ "/api/webui/sidebar-state": () => persisted.state ?? {} });
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persisted.state = state;
        return state;
      });
      const firstRender = render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => statusHandlers.forEach((handler) => handler("open")));
      const drawer = await openOverview();
      const route = window.location.hash;
      const startRename = async () => {
        fireEvent.pointerDown(within(drawer).getByRole("button", { name: "Topic actions for Existing chat" }), { button: 0 });
        await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
        return within(drawer).getByRole("textbox", { name: "Topic name" });
      };
      const firstInput = await startRename();
      fireEvent.compositionStart(firstInput);
      fireEvent.keyDown(firstInput, { key: "Escape" });
      expect(firstInput).toBeInTheDocument();
      expect(drawer).not.toHaveAttribute("aria-hidden", "true");
      fireEvent.compositionEnd(firstInput);
      fireEvent.keyDown(firstInput, { key: "Escape" });
      expect(within(drawer).queryByRole("textbox")).not.toBeInTheDocument();
      expect(drawer).not.toHaveAttribute("aria-hidden", "true");

      const input = await startRename();
      await user.clear(input);
      await user.type(input, "Renamed topic");
      let failRename!: (error: Error) => void;
      setSidebarStateSpy.mockImplementationOnce(() => new Promise((_, reject) => { failRename = reject; }));
      await user.keyboard("{Enter}");
      expect(input).not.toBeInTheDocument();
      expect(getDrawerButton(drawer, "Renamed topic")).toBeVisible();
      expect(persisted.state?.title_overrides["websocket:chat-a"]).toBeUndefined();
      await act(async () => { failRename(new Error("Disk full")); });
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't save the name. Try again.");
      expect(getDrawerButton(drawer, "Existing chat")).toBeVisible();
      setSidebarStateSpy.mockRejectedValueOnce(new Error("Still full"));
      await user.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Renamed topic");
      const replacement = await startRename();
      await user.clear(replacement);
      await user.type(replacement, "Final title{Enter}");
      await waitFor(() => expect(persisted.state?.title_overrides["websocket:chat-a"]).toBe("Final title"));
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe(route);
      expect(drawer).not.toHaveAttribute("aria-hidden", "true");
      firstRender.unmount();
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(await findDrawerButton(await openOverview(), "Final title")).toBeInTheDocument();
    }

    for (const split of [false, true]) {
      await resetAppScenario();
      scenario.restoreBrowserFocus = mockBrowserFocus();
      const user = userEvent.setup();
      const target: ChatSummary = {
        key: "websocket:target", channel: "websocket", chatId: "target",
        createdAt: null, updatedAt: null, title: "Generated title", preview: "Original question",
        handle: { id: "handle_0123456789abcdef0123456789abcdef", name: "gane" },
      };
      scenario.mockSessions = [
        { ...target, key: "websocket:source", chatId: "source", title: "Source", handle: undefined },
        { ...target, key: "websocket:second", chatId: "second", title: "Second", handle: undefined },
        target,
      ];
      window.history.replaceState(null, "", split ? "/#/chat/websocket%3Asource" : "/#/new");
      let persisted = {
        workbench: { version: 1, tabs: split ? {
          "tab:websocket:source": {
            explicit: true, title: "Workspace", paneKeys: ["websocket:source", "websocket:second"],
            layout: "columns",
          },
        } : {} },
      } as Partial<SidebarStatePayload>;
      mockFetchRoutes({ "/api/webui/sidebar-state": () => persisted });
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persisted = state;
        return state;
      });
      const firstRender = render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => statusHandlers.forEach((handler) => handler("open")));
      const drawer = await openOverview();
      fireEvent.pointerDown(await within(drawer).findByRole("button", { name: "Topic actions for Generated title" }), { button: 0 });
      await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const name = within(drawer).getByRole("textbox", { name: "Topic name" });
      await user.clear(name);
      await user.type(name, "会话编辑{Enter}");
      await within(drawer).findByText("会话编辑");
      expect(persisted.title_overrides?.[target.key]).toBe("会话编辑");
      if (split) {
        await user.click(await findDrawerButton(drawer, "Source"));
      } else {
        fireEvent.click(within(getTopBar()).getByTestId("topbar-new-chat-button"));
      }

      const input = await screen.findByRole("textbox", { name: /^Message / });
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      expect(screen.getByRole("option", { name: /@gane/ })).toHaveTextContent("会话编辑");
      fireEvent.change(input, { target: { value: "@会话", selectionStart: 3 } });
      expect(screen.getByRole("option", { name: /@gane/ })).toHaveTextContent("会话编辑");
      fireEvent.keyDown(input, { key: "Tab" });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(input).toHaveValue("@gane ");
      expect(screen.getByTestId("composer-session-mention-gane")).toHaveAttribute("title", "Session: 会话编辑");
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalled());
      expect(sendMessageSpy.mock.calls.at(-1)?.[3]?.sessionMentions).toEqual([{
        id: target.handle?.id, name: "gane", session_key: target.key, title: "会话编辑",
      }]);

      firstRender.unmount();
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const restoredOverview = await openOverview();
      await findDrawerButton(restoredOverview, "会话编辑");
      if (split) {
        await user.click(await findDrawerButton(restoredOverview, "Source"));
      } else {
        fireEvent.click(within(getTopBar()).getByTestId("topbar-new-chat-button"));
      }
      const restoredInput = await screen.findByRole("textbox", { name: /^Message / });
      fireEvent.change(restoredInput, { target: { value: "@gane", selectionStart: 5 } });
      expect(await screen.findByRole("option", { name: /@gane/ })).toHaveTextContent("会话编辑");
    }

    await resetAppScenario();
    {
      scenario.restoreBrowserFocus = mockBrowserFocus();
      const preview = `Review notes ${"alpha ".repeat(10)}orangeunique`;
      scenario.mockSessions = [{
        key: "websocket:target", channel: "websocket", chatId: "target",
        createdAt: null, updatedAt: null, title: "", preview,
        handle: { id: "handle_0123456789abcdef0123456789abcdef", name: "gane" },
      }];
      window.history.replaceState(null, "", "/#/new");
      render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => statusHandlers.forEach((handler) => handler("open")));
      const input = screen.getByRole("textbox", { name: /^Message / });
      fireEvent.change(input, { target: { value: "@orangeunique", selectionStart: 13 } });
      expect(screen.getByRole("option", { name: /@gane/ })).toHaveTextContent("orangeunique");
    }
  }, 30_000);
});

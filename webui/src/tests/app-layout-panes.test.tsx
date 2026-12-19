import {
  scenario, connectSpy, createChatSpy, deleteChatSpy, setSidebarStateSpy, sendMessageSpy,
  statusHandlers, clickDeleteAction, getTopBar, getDrawerButton, findDrawerButton,
  mockFetchRoutes, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { SidebarStatePayload } from "@/lib/types";
import App from "@/App";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("manages workbench panes, mobile single-pane mode, view transitions, and group persistence", async () => {
    {
      scenario.mockSessions = [
        {
          key: "websocket:alpha",
          channel: "websocket",
          chatId: "alpha",
          createdAt: "2026-08-01T10:00:00Z",
          updatedAt: "2026-08-01T10:00:00Z",
          title: "Alpha tab",
          preview: "",
        },
        {
          key: "websocket:alpha-child",
          channel: "websocket",
          chatId: "alpha-child",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Alpha child",
          preview: "",
        },
        {
          key: "websocket:beta",
          channel: "websocket",
          chatId: "beta",
          createdAt: "2026-08-04T10:00:00Z",
          updatedAt: "2026-08-04T10:00:00Z",
          title: "Beta tab",
          preview: "",
        },
      ];
      scenario.mockArchivedKeys = ["websocket:alpha-child"];
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => ({
              workbench: {
                version: 1,
                tabs: {
                  "tab:websocket:alpha": {
                    explicit: true,
                    title: "Alpha tab",
                    paneKeys: ["websocket:alpha", "websocket:alpha-child"],
                    layout: "columns",
                  },
                  "tab:websocket:beta": {
                    explicit: false,
                    title: null,
                    paneKeys: ["websocket:beta"],
                    layout: "columns",
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      }));

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const overview = await screen.findByTestId("mission-control-view");
      const splitChip = (await within(overview).findAllByRole("button", { name: /Alpha tab/ }))[0];
      expect(splitChip).toBeInTheDocument();
      fireEvent.click(splitChip);
      const grid = await screen.findByTestId("pane-grid", {}, { timeout: 5_000 });
      expect(Array.from(grid.children).map((pane) => pane.getAttribute("aria-label")))
        .toEqual(["Alpha tab", "Alpha child"]);
    }

    await resetAppScenario();
    {
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: query.includes("max-width: 767px"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })));
      scenario.mockSessions = [
        {
          key: "websocket:alpha",
          channel: "websocket",
          chatId: "alpha",
          createdAt: "2026-08-01T10:00:00Z",
          updatedAt: "2026-08-01T10:00:00Z",
          title: "Alpha tab",
          preview: "",
        },
        {
          key: "websocket:alpha-child",
          channel: "websocket",
          chatId: "alpha-child",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Alpha child",
          preview: "",
        },
      ];
      window.history.replaceState(
        null,
        "",
        "/#/chat/websocket%3Aalpha-child",
      );
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => ({
              workbench: {
                version: 1,
                tabs: {
                  "tab:websocket:alpha": {
                    explicit: true,
                    title: "Alpha tab",
                    paneKeys: ["websocket:alpha", "websocket:alpha-child"],
                    layout: "bsp",
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      }));

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const grid = await screen.findByTestId("pane-grid");
      await waitFor(() => expect(Array.from(grid.children).map(
        (pane) => pane.getAttribute("aria-label"),
      )).toEqual(["Alpha child"]));
      expect(screen.queryByRole("button", { name: "Layout" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Add pane" })).not.toBeInTheDocument();

      const drawer = await openOverview();
      fireEvent.pointerDown(within(drawer).getByRole("button", {
        name: "Topic actions for Alpha child",
      }), { button: 0, ctrlKey: false });
      expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Create group" })).not.toBeInTheDocument();
    }

    for (const mobile of [false, true]) {
      await resetAppScenario();
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: mobile && query.includes("max-width: 767px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      scenario.mockSessions = ["alpha", "child", "other"].map(chatId => ({
        key: `websocket:${chatId}`, channel: "websocket", chatId,
        createdAt: null, updatedAt: null, title: `${chatId} topic`, preview: "",
      }));
      window.history.replaceState(null, "", "/#/chat/websocket%3Aalpha");
      mockFetchRoutes({ "/api/webui/sidebar-state": { workbench: { version: 1, tabs: {
        "tab:alpha": { explicit: true, title: "Group", paneKeys: ["websocket:alpha", "websocket:child"], layout: "columns" },
      } } } });
      render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      await screen.findByTestId("workbench-pane-websocket:alpha");
      const descriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition");
      const capture = vi.fn((update: () => void) => {
        update();
        return { ready: Promise.resolve(), finished: Promise.resolve(), skipTransition: vi.fn() };
      });
      Object.defineProperty(document, "startViewTransition", { configurable: true, value: capture });
      try {
        if (mobile) {
          fireEvent.click(within(getTopBar()).getByTestId("topbar-search-button"));
          const search = await screen.findByRole("dialog", { name: "Search" });
          const childOption = within(search).getByRole("button", { name: /child topic/ });
          await waitFor(() => expect(childOption).toBeEnabled());
          fireEvent.click(childOption);
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument());
        } else {
          const breadcrumb = within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" });
          await userEvent.setup().click(within(breadcrumb).getByRole("button", { name: "child topic" }));
          await waitFor(() => expect(screen.getByRole("textbox", { name: "Message child topic" })).toHaveFocus());
        }
        await waitFor(() => expect(screen.getByTestId("workbench-pane-websocket:child")).toHaveAttribute("data-active", "true"));
        expect(capture).toHaveBeenCalledTimes(mobile ? 1 : 0);
        fireEvent.click(within(getTopBar()).getByTestId("topbar-search-button"));
        const dialog = await screen.findByRole("dialog", { name: "Search" });
        const otherOption = within(dialog).getByRole("button", { name: /other topic/ });
        await waitFor(() => expect(otherOption).toBeEnabled());
        fireEvent.click(otherOption);
        await screen.findByTestId("workbench-pane-websocket:other", undefined, { timeout: 3000 });
        expect(capture).toHaveBeenCalledTimes(mobile ? 2 : 1);
      } finally {
        if (descriptor) Object.defineProperty(document, "startViewTransition", descriptor);
        else Reflect.deleteProperty(document, "startViewTransition");
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:solo",
          channel: "websocket",
          chatId: "solo",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Solo pane",
          preview: "",
        },
        {
          key: "websocket:other",
          channel: "websocket",
          chatId: "other",
          createdAt: "2026-08-04T10:00:00Z",
          updatedAt: "2026-08-04T10:00:00Z",
          title: "Other pane",
          preview: "",
        },
      ];
      let persistedState: SidebarStatePayload | null = null;
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => persistedState ?? {},
          };
        }
        return { ok: false, status: 404 };
      }));
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persistedState = state;
        return state;
      });

      const firstRender = render(<App />);
      await screen.findByTestId("workspace-top-bar");
      act(() => {
        statusHandlers.forEach((handler) => handler("open"));
      });
      const firstDrawer = await openOverview();
      await findDrawerButton(firstDrawer, "Solo pane");
      setSidebarStateSpy.mockClear();

      fireEvent.pointerDown(within(firstDrawer).getByRole("button", {
        name: "Topic actions for Solo pane",
      }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Open in split" }));
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          workbench: expect.objectContaining({
            tabs: expect.objectContaining({
              "tab:websocket:solo": expect.objectContaining({
                paneKeys: expect.arrayContaining(["websocket:solo", "websocket:chat-1"]),
              }),
            }),
          }),
        }),
      ));
      await waitFor(() => expect(persistedState?.workbench.tabs["tab:websocket:solo"])
        .toEqual(expect.objectContaining({
          paneKeys: expect.arrayContaining(["websocket:solo", "websocket:chat-1"]),
        })));

      firstRender.unmount();
      connectSpy.mockClear();

      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const overview = await openOverview();
      expect((await within(overview).findAllByRole("button", { name: /Solo pane/ })).length)
        .toBeGreaterThanOrEqual(1);
    }

    await resetAppScenario();
    {
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })));
      createChatSpy.mockResolvedValueOnce("chat-pane");
      scenario.mockSessions = [
        {
          key: "websocket:chat-alpha",
          channel: "websocket",
          chatId: "chat-alpha",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          title: "Alpha",
          preview: "Alpha notes",
        },
        {
          key: "websocket:chat-beta",
          channel: "websocket",
          chatId: "chat-beta",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          title: "Beta",
          preview: "Beta notes",
        },
      ];
      window.history.replaceState(
        null,
        "",
        "/#/chat/websocket%3Achat-alpha",
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const grid = await screen.findByTestId("pane-grid");
      expect(Array.from(grid.children).map((pane) => pane.getAttribute("aria-label")))
        .toEqual(["Alpha"]);
      expect(screen.queryByRole("button", { name: "Layout" }))
        .not.toBeInTheDocument();
      const alphaInput = screen.getByRole("textbox", { name: "Message Alpha" });
      expect(screen.getByTestId("workbench-pane-websocket:chat-alpha")).toContainElement(alphaInput);
      fireEvent.change(alphaInput, { target: { value: "keep this Alpha draft" } });
      fireEvent.change(alphaInput.closest(".thread-composer-surface")!.querySelector('input[type="file"]')!, {
        target: { files: [new File(["notes"], "alpha-notes.txt", { type: "text/plain" })] },
      });
      expect(within(await screen.findByTestId("composer-chip")).getByRole("button", { name: "alpha-notes.txt" })).toBeVisible();

      fireEvent.pointerDown(screen.getByRole("button", { name: "Add pane" }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: "New blank pane" }));
      expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument();
      await waitFor(() => expect(createChatSpy).toHaveBeenCalledTimes(1));

      await waitFor(() => expect(grid.children).toHaveLength(2));
      expect(screen.getByRole("button", { name: "Layout" })).toBeInTheDocument();
      expect(window.location.hash).toBe("#/chat/websocket%3Achat-pane");
      expect(Array.from(grid.children).map((pane) => pane.getAttribute("aria-label")))
        .toEqual(["Alpha", "New topic"]);

      const activeComposer = screen.getByTestId("active-pane-composer");
      const paneInput = within(activeComposer).getByRole("textbox", {
        name: "Message New topic",
      });
      expect(paneInput).toHaveClass("min-h-[50px]");
      fireEvent.change(paneInput, { target: { value: "route this to the new pane" } });
      fireEvent.keyDown(paneInput, { key: "Enter" });
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalled());
      expect(sendMessageSpy.mock.calls.at(-1)?.[0]).toBe("chat-pane");

      fireEvent.pointerDown(screen.getByRole("button", { name: "Layout" }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Rows" }));
      expect(grid).toHaveAttribute("data-layout", "rows");

      fireEvent.click(getDrawerButton(await openOverview(), "Beta"));
      await waitFor(() => {
        const nextGrid = screen.getByTestId("pane-grid");
        expect(Array.from(nextGrid.children).map((pane) => pane.getAttribute("aria-label")))
          .toEqual(["Beta"]);
        expect(nextGrid).toHaveAttribute("data-layout", "columns");
      });

      fireEvent.click(getDrawerButton(await openOverview(), "Alpha"));
      await waitFor(() => {
        const restoredGrid = screen.getByTestId("pane-grid");
        expect(Array.from(restoredGrid.children).map((pane) => pane.getAttribute("aria-label")))
          .toEqual(["Alpha", "New topic"]);
        expect(restoredGrid).toHaveAttribute("data-layout", "rows");
      });

      const breadcrumb = within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" });
      fireEvent.click(within(breadcrumb).getByRole("button", { name: "Alpha" }));
      const restoredInput = await screen.findByRole("textbox", { name: "Message Alpha" });
      expect(restoredInput).toHaveValue("keep this Alpha draft");
      expect(within(await screen.findByTestId("composer-chip")).getByRole("button", { name: "alpha-notes.txt" })).toBeVisible();
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:new-pane",
          channel: "websocket",
          chatId: "new-pane",
          createdAt: "2026-08-05T12:00:00Z",
          updatedAt: "2026-08-05T12:00:00Z",
          title: "New topic",
          preview: "",
        },
        {
          key: "websocket:unrelated",
          channel: "websocket",
          chatId: "unrelated",
          createdAt: "2026-08-05T11:00:00Z",
          updatedAt: "2026-08-05T11:00:00Z",
          title: "Unrelated",
          preview: "",
        },
        {
          key: "websocket:alpha",
          channel: "websocket",
          chatId: "alpha",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Alpha",
          preview: "",
        },
      ];
      window.history.replaceState(null, "", "/#/chat/websocket%3Anew-pane");
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => ({
              workbench: {
                version: 1,
                tabs: {
                  "tab:websocket:alpha": {
                    explicit: false,
                    title: "Research",
                    paneKeys: ["websocket:alpha", "websocket:new-pane"],
                    layoutPaneKeys: ["websocket:alpha", "websocket:new-pane"],
                    layout: "columns",
                    splitRatios: [],
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      }));

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect((await screen.findByTestId("pane-grid", {}, { timeout: 5_000 })).children).toHaveLength(2);
      const drawer = await openOverview();
      fireEvent.pointerDown(within(drawer).getByRole("button", {
        name: "Topic actions for New topic",
      }), { button: 0, ctrlKey: false });
      const deletePane = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deletePane);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      } finally {
        vi.useRealTimers();
      }
      expect(deleteChatSpy).toHaveBeenCalledWith("websocket:new-pane");
      fireEvent.click(getDrawerButton(drawer, "Alpha"));
      await waitFor(() => expect(window.location.hash).toBe("#/chat/websocket%3Aalpha"));
      expect((await screen.findByTestId("pane-grid")).children).toHaveLength(1);
      expect(screen.getByTestId("pane-grid").firstElementChild)
        .toHaveAttribute("aria-label", "Alpha");
    }
  }, 30_000);
});

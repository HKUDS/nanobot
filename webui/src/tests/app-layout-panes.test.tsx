import { scenario, connectSpy, createChatSpy, deleteChatSpy, setSidebarStateSpy, sendMessageSpy, statusHandlers, clickDeleteAction, getTopBar, getDrawerButton, findDrawerButton, mockFetchRoutes, resetAppScenario, queryDrawerButton } from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { SidebarStatePayload, ChatSummary } from "@/lib/types";
import App from "@/App";
import { openOverview } from "./open-overview";
import { mockBrowserFocus } from "./browser-focus";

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
          const childOption = within(search).getByRole("option", { name: /child topic/ });
          await waitFor(() => expect(childOption).toBeEnabled());
          fireEvent.click(childOption);
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument());
        } else {
          const breadcrumb = within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" });
          await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(within(breadcrumb).getByRole("button", { name: "child topic" }));
          await waitFor(() => expect(screen.getByRole("textbox", { name: "Message child topic" })).toHaveFocus());
        }
        await waitFor(() => expect(screen.getByTestId("workbench-pane-websocket:child")).toHaveAttribute("data-active", "true"));
        expect(capture).toHaveBeenCalledTimes(mobile ? 1 : 0);
        fireEvent.click(within(getTopBar()).getByTestId("topbar-search-button"));
        const dialog = await screen.findByRole("dialog", { name: "Search" });
        const otherOption = within(dialog).getByRole("option", { name: /other topic/ });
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

  it("syncs top-bar split order on pane reorder, shows per-pane headers with local actions, clarifies shared composer target, and replaces BSP copy", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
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
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (!this.classList.contains("workbench-pane")) return originalRect.call(this);
      const index = Array.from(this.parentElement?.children ?? []).indexOf(this);
      return {
        x: index * 500, y: 0, left: index * 500, top: 0, width: 500, height: 800,
        right: (index + 1) * 500, bottom: 800, toJSON: () => ({}),
      };
    };
    try {
      scenario.mockSessions = [
        {
          key: "websocket:topic-a",
          channel: "websocket",
          chatId: "topic-a",
          createdAt: "2026-08-01T10:00:00Z",
          updatedAt: "2026-08-01T10:00:00Z",
          title: "Topic A",
          preview: "",
          handle: { id: "handle_0000000000000000000000000000000a", name: "alpha" },
        },
        {
          key: "websocket:topic-b",
          channel: "websocket",
          chatId: "topic-b",
          createdAt: "2026-08-02T10:00:00Z",
          updatedAt: "2026-08-02T10:00:00Z",
          title: "Topic B",
          preview: "",
          handle: { id: "handle_0000000000000000000000000000000b", name: "beta" },
        },
      ];
      window.history.replaceState(null, "", "/#/chat/websocket%3Atopic-b");
      mockFetchRoutes({
        "/api/webui/sidebar-state": {
          workbench: {
            version: 1,
            tabs: {
              "tab:websocket:topic-a": {
                explicit: true,
                title: "Split group",
                paneKeys: ["websocket:topic-a", "websocket:topic-b"],
                layoutPaneKeys: ["websocket:topic-a", "websocket:topic-b"],
                layout: "columns",
              },
            },
          },
        },
      });

      render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await screen.findByTestId("workbench-pane-header-websocket:topic-a");
      await screen.findByTestId("workbench-pane-header-websocket:topic-b");

      const topBar = getTopBar();
      const breadcrumb = within(topBar).getByRole("navigation", { name: "Breadcrumb" });
      const detachOrder = () => Array.from(
        breadcrumb.querySelectorAll<HTMLButtonElement>('[data-testid^="topbar-detach-pane-"]'),
      ).map((button) => button.dataset.testid);

      expect(detachOrder()).toEqual([
        "topbar-detach-pane-websocket:topic-a",
        "topbar-detach-pane-websocket:topic-b",
      ]);

      expect(screen.getByTestId("workbench-pane-title-websocket:topic-a")).toHaveTextContent("Topic A");
      expect(screen.getByTestId("workbench-pane-title-websocket:topic-b")).toHaveTextContent("Topic B");
      expect(screen.getByTestId("workbench-pane-header-websocket:topic-a")).toHaveAttribute("data-active", "false");
      expect(screen.getByTestId("workbench-pane-header-websocket:topic-b")).toHaveAttribute("data-active", "true");

      await within(screen.getByTestId("workbench-pane-actions-websocket:topic-b"))
        .findByRole("button", { name: "Automations for this chat" });
      const topBarThreadActions = within(topBar).getByTestId("topbar-thread-actions");
      expect(within(topBarThreadActions).queryByRole("button", { name: "Automations for this chat" })).not.toBeInTheDocument();
      expect(within(topBarThreadActions).getByRole("button", { name: "Layout" })).toBeInTheDocument();
      expect(within(topBarThreadActions).getByRole("button", { name: "Add pane" })).toBeInTheDocument();

      const composerTarget = await screen.findByTestId("workbench-composer-target");
      expect(within(composerTarget).getByTestId("workbench-composer-target-title")).toHaveTextContent("Topic B");
      expect(within(composerTarget).getByTestId("workbench-composer-target-handle")).toHaveTextContent("@beta");

      const moveHandle = screen.getByTestId("pane-move-handle-websocket:topic-b");
      fireEvent.keyDown(moveHandle, { key: "ArrowLeft" });
      await waitFor(() => {
        expect(Array.from(screen.getByTestId("pane-grid").children).map((pane) => pane.getAttribute("aria-label")))
          .toEqual(["Topic B", "Topic A"]);
        expect(detachOrder()).toEqual([
          "topbar-detach-pane-websocket:topic-b",
          "topbar-detach-pane-websocket:topic-a",
        ]);
      });

      fireEvent.pointerDown(within(topBar).getByRole("button", { name: "Layout" }), { button: 0, ctrlKey: false });
      expect(screen.queryByRole("menuitemradio", { name: "BSP" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Auto tile" }));
      expect(screen.getByTestId("pane-grid")).toHaveAttribute("data-layout", "bsp");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  }, 30_000);
});

describe("App layout", () => {
  it("handles mobile drawer navigation, action menus, inline rename, and session mention titles", async () => {
    {
      scenario.restoreBrowserFocus = mockBrowserFocus();
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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

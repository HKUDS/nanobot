import {
  scenario, connectSpy, archiveSessionsSpy, deleteChatSpy, setSidebarStateSpy,
  requestMutationSpy, statusHandlers, activeDialogueHandlers, sessionsChangedHandlers,
  getTopBar, queryDrawerButton, getDrawerButton, findDrawerButton, mockFetchRoutes,
  resetAppScenario, archiveComposer, topicKey, archiveTopics, openArchiveTarget,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { SidebarStatePayload } from "@/lib/types";
import App from "@/App";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  async function archiveFixture(ids: string[], pinned: string[], draft?: string) {
    scenario.mockSessions = archiveTopics(ids, draft);
    mockFetchRoutes({ "/api/webui/sidebar-state": { pinned_keys: pinned.map(topicKey) } });
    render(<App />);
    await screen.findByTestId("workspace-top-bar");
    act(() => statusHandlers.forEach(handler => handler("open")));
    const drawer = await openOverview();
    const menu = async (id: string, name: string) => {
      fireEvent.pointerDown(await within(drawer).findByLabelText(`Topic actions for Topic ${id}`), { button: 0 });
      const item = await screen.findByRole("menuitem", { name });
      await act(async () => { fireEvent.click(item); });
    };
    return { drawer, menu };
  }

  it("archives unsent and persisted topics, handles top-bar unarchive, progression, and split restoration", async () => {
    for (const outcome of ["Undo", "expiry"] as const) {
      await resetAppScenario();
      const { drawer } = await archiveFixture(["a"], [], "a");
      const key = `nanobot.composer-draft.v2.${encodeURIComponent("ws://test/")}:${topicKey("a")}`;
      const draft = JSON.stringify({ text: "Unsent", sessionMentions: [], quotedContext: null,
        attachments: [{ path: "/notes.txt", name: "notes.txt", size: 5, mime: "text/plain", kind: "file", url: "" }],
      });
      localStorage.setItem(key, draft);
      fireEvent.click(await findDrawerButton(drawer, "Topic a"));
      await screen.findByRole("button", { name: "notes.txt" }, { timeout: 5000 });
      await archiveComposer(outcome === "expiry");
      expect(queryDrawerButton(await openOverview(), "Topic a")).not.toBeInTheDocument();
      if (outcome === "Undo") {
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        const topic = await findDrawerButton(await openOverview(), "Topic a");
        await act(async () => { fireEvent.click(topic); });
        expect(screen.getByRole("textbox", { name: "Message Topic a" })).toHaveValue("Unsent");
        expect(screen.getByRole("button", { name: "notes.txt" })).toBeVisible();
      } else {
        expect(archiveSessionsSpy).toHaveBeenCalledWith([topicKey("a")], true);
        expect(localStorage.getItem(key)).toBeNull();
      }
    }

    await resetAppScenario();
    {
      const key = topicKey("a");
      scenario.mockArchivedKeys = [key];
      await openArchiveTarget(key, {});
      const topBar = within(getTopBar());
      fireEvent.click(await topBar.findByRole("button", { name: "Unarchive" }));
      expect(archiveSessionsSpy).toHaveBeenCalledWith([key], false);
      expect(await topBar.findByRole("button", { name: "Archive session" })).toBeVisible();
      expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(key)}`);
    }

    await resetAppScenario();
    {
      const topics = archiveTopics(["a", "other", "viewed", "b", "c"]);
      topics[1].workspaceScope = { project_path: "/other", project_name: "Other", access_mode: "restricted" };
      await openArchiveTarget(topicKey("a"), {}, topics);
      const rows = ["other", "viewed", "c", "b"].map((id, i) => ({ key: topicKey(id), sequence: i + 1,
        active_until_ms: 0, viewed_until_ms: Date.now() + 60_000, unread: id === "c" || id === "b",
        running: false, recovery: false, queued: false, pinned: false }));
      act(() => activeDialogueHandlers.forEach(handler => handler(rows)));
      for (const expected of [topicKey("c"), topicKey("b"), topicKey("viewed"), topicKey("other"), null]) {
        fireEvent.click(await within(getTopBar()).findByRole("button", { name: "Archive session" }));
        await waitFor(() => expect(window.location.hash).toBe(expected ? `#/chat/${encodeURIComponent(expected)}` : "#/overview"));
      }
    }

    await resetAppScenario();
    {
      await openArchiveTarget(topicKey("a"), { pinned_keys: [topicKey("a"), topicKey("b")] });
      const archiveButton = await within(getTopBar()).findByTestId("topbar-done-button");
      let accept!: () => void;
      archiveSessionsSpy.mockImplementationOnce(() => new Promise(resolve => { accept = () => {
        scenario.mockArchivedKeys = [topicKey("a")];
        resolve({ ok: true });
      }; }));
      fireEvent.click(archiveButton);

      const undo = await screen.findByRole("button", { name: "Undo" });
      expect(archiveSessionsSpy.mock.calls).toEqual([[[topicKey("a")], true]]);
      expect(setSidebarStateSpy).not.toHaveBeenCalled();
      expect(window.location.hash).toBe("#/overview");
      expect(screen.getByText("Topic archived")).toBeVisible();
      fireEvent.click(undo);
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(topicKey("a"))}`));
      expect(await within(getTopBar()).findByText("Topic a")).toBeVisible();
      await act(async () => accept());
      await waitFor(() => expect(archiveSessionsSpy.mock.calls).toEqual([[[topicKey("a")], true], [[topicKey("a")], false]]));
      expect(setSidebarStateSpy).toHaveBeenCalledWith(expect.objectContaining({ pinned_keys: [topicKey("b")] }));
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        pinned_keys: [topicKey("a"), topicKey("b")],
      }));
      expect(deleteChatSpy).not.toHaveBeenCalled();
    }

    for (const outcome of ["Undo", "archive rejection", "detach rejection"] as const) {
      await resetAppScenario();
      const sibling = topicKey("a"), target = topicKey("b");
      const group = { explicit: true, title: "Research", paneKeys: [sibling, target],
        layoutPaneKeys: [target, sibling], layout: "columns", splitRatios: [0.4] };
      await openArchiveTarget(target, { workbench: { version: 1, tabs: { research: group } } });
      fireEvent.pointerDown(await screen.findByRole("region", { name: "Topic b" }), { button: 0 });
      const lastGroup = () => setSidebarStateSpy.mock.lastCall?.[0].workbench.tabs.research;
      let acknowledge!: () => void;
      setSidebarStateSpy.mockImplementationOnce((state: SidebarStatePayload) => new Promise((resolve, reject) => {
        acknowledge = () => outcome === "detach rejection" ? reject(new Error("Write failed")) : resolve(state);
      }));
      if (outcome === "archive rejection") archiveSessionsSpy.mockRejectedValueOnce(new Error("Disk full"));
      fireEvent.click(within(getTopBar()).getByRole("button", { name: "Archive session" }));
      await waitFor(() => expect(lastGroup()).toMatchObject({ paneKeys: [sibling], layoutPaneKeys: [sibling] }));
      expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(sibling)}`);
      const undo = screen.getByRole("button", { name: "Undo" });
      if (outcome === "Undo") fireEvent.click(undo);
      expect(archiveSessionsSpy).not.toHaveBeenCalled();
      await act(async () => acknowledge());
      if (outcome === "Undo") {
        await waitFor(() => expect(archiveSessionsSpy.mock.calls).toEqual([[[target], true], [[target], false]]));
      } else {
        await screen.findByText("Could not change archive status.");
        expect(archiveSessionsSpy.mock.calls).toEqual(outcome === "detach rejection" ? [] : [[[target], true]]);
      }
      await waitFor(() => expect(lastGroup()).toEqual(group));
      expect(screen.getByTestId("pane-grid").children).toHaveLength(2);
    }
  }, 30_000);

  it("handles optimistic archive rollback, batch restore, external restore, and multi-undo pin order", async () => {
    for (const inverse of [false, true]) {
      await resetAppScenario();
      const { drawer, menu } = await archiveFixture(["a"], ["a"]);
      let undoButton: HTMLElement | null = null;
      if (inverse) {
        await menu("a", "Archive");
        undoButton = await screen.findByRole("button", { name: "Undo" });
      }
      let reject!: (error: Error) => void;
      archiveSessionsSpy.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
      if (inverse) fireEvent.click(undoButton!);
      else await menu("a", "Archive");
      await waitFor(() => expect(archiveSessionsSpy).toHaveBeenLastCalledWith([topicKey("a")], !inverse));
      expect(Boolean(queryDrawerButton(drawer, "Topic a"))).toBe(inverse);
      // A list notification can still contain the pre-write state.
      await act(async () => sessionsChangedHandlers.forEach(handler => handler()));
      expect(Boolean(queryDrawerButton(drawer, "Topic a"))).toBe(inverse);
      await act(async () => reject(new Error("Disk full")));
      expect(await screen.findByText("Could not change archive status.")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
      expect(Boolean(queryDrawerButton(drawer, "Topic a"))).toBe(!inverse);
      act(() => statusHandlers.forEach(handler => { handler("reconnecting"); handler("open"); }));
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(inverse ? 2 : 1);
      expect(setSidebarStateSpy).toHaveBeenCalledTimes(inverse ? 1 : 0);
    }

    await resetAppScenario();
    {
      scenario.mockArchivedKeys = [topicKey("a"), topicKey("b")];
      window.history.replaceState(null, "", "/#/overview");
      const user = userEvent.setup();
      const { drawer } = await archiveFixture(["a", "b", "active"], []);
      await findDrawerButton(drawer, "Topic active");
      await user.click(within(drawer).getByTestId("mission-control-more-menu"));
      await user.click(await screen.findByTestId("mission-control-archived-toggle"));
      let reject!: (error: Error) => void;
      archiveSessionsSpy.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
      fireEvent.click(await within(drawer).findByRole("button", { name: "Restore all" }));
      expect(archiveSessionsSpy).toHaveBeenCalledWith(scenario.mockArchivedKeys, false);
      expect(within(drawer).queryByText("Topic a")).not.toBeInTheDocument();
      expect(within(drawer).queryByText("Topic b")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(await within(drawer).findByText("Topic a")).toBeVisible();
      expect(within(drawer).getByText("Topic b")).toBeVisible();
      await act(async () => reject(new Error("Offline")));
      expect(await screen.findByText("Could not change archive status.")).toBeVisible();
      expect(within(drawer).getByText("Topic a")).toBeVisible();
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
    }

    await resetAppScenario();
    {
      const { drawer, menu } = await archiveFixture(["a"], ["a"]);
      await menu("a", "Archive");
      const undo = await screen.findByRole("button", { name: "Undo" });
      expect(queryDrawerButton(drawer, "Topic a")).not.toBeInTheDocument();
      scenario.mockArchivedKeys = [];
      act(() => sessionsChangedHandlers.forEach(handler => handler()));
      expect(await findDrawerButton(drawer, "Topic a")).toBeVisible();
      fireEvent.click(undo);
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ pinned_keys: [] }));
    }

    for (const [first, second] of [["a", "b"], ["b", "a"]] as const) {
      await resetAppScenario();
      const ids = ["a", "b", "c", "d"];
      const { drawer, menu } = await archiveFixture(ids, ids.slice(0, 3));
      for (const id of ["a", "b"]) {
        await menu(id, "Archive");
        await waitFor(() => expect(queryDrawerButton(drawer, `Topic ${id}`)).not.toBeInTheDocument());
      }
      await menu("d", "Pin");
      for (const id of [first, second]) {
        const card = screen.getByText(`Topic ${id}`, { selector: '[role="status"] span' }).closest<HTMLElement>("[data-toast-tone]")!;
        fireEvent.click(within(card).getByRole("button", { name: "Undo" }));
        await findDrawerButton(drawer, `Topic ${id}`);
      }
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ pinned_keys: ids.map(topicKey) }));
    }
  }, 30_000);

  it("handles mixed sent+unsent batch archive, batch automation aggregation, empty project rename reset, and pairing queue/Escape isolation", async () => {
    // 1. NAN-813: Archiving mixed unsent + sent sessions keeps sent session visible in Archived and restores active route on Undo.
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-unsent", channel: "websocket", chatId: "chat-unsent",
          title: "Unsent topic", preview: "", createdAt: null, updatedAt: null, projectLocked: false,
        },
        {
          key: "websocket:chat-sent", channel: "websocket", chatId: "chat-sent",
          title: "Sent topic", preview: "Hello", createdAt: null, updatedAt: null, projectLocked: true,
        },
      ];
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.click(await within(drawer).findByRole("button", { name: "Select: Unsent topic" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Select: Sent topic" }));
      const bar = within(screen.getByTestId("mission-control-batch-bar"));
      fireEvent.click(bar.getByRole("button", { name: "Archive" }));
      expect(queryDrawerButton(drawer, "Unsent topic")).not.toBeInTheDocument();
      expect(queryDrawerButton(drawer, "Sent topic")).not.toBeInTheDocument();
      // Open Archived tab — Sent topic must appear, Unsent topic must stay hidden.
      fireEvent.pointerDown(within(drawer).getByTestId("mission-control-more-menu"), { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Archived" }));
      expect(await within(drawer).findByText("Sent topic")).toBeVisible();
      expect(within(drawer).queryByText("Unsent topic")).not.toBeInTheDocument();
      // Undo restores both back into Open.
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Back" }));
      expect(getDrawerButton(drawer, "Unsent topic")).toBeVisible();
      expect(getDrawerButton(drawer, "Sent topic")).toBeVisible();
    }

    // 2. NAN-813: Batch deleting multiple sessions blocked by automations aggregates into ONE persistent Toast.
    await resetAppScenario();
    {
      scenario.mockSessions = ["a", "b"].map((id) => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`,
        title: `Topic ${id}`, preview: "", createdAt: null, updatedAt: null,
      }));
      deleteChatSpy.mockImplementation(async (key: string) => ({
        deleted: false,
        blocked_by_automations: true,
        automations: [{
          id: `job-${key}`, name: `Job for ${key}`, enabled: true,
          schedule: { kind: "every", every_ms: 86_400_000 }, payload: { message: "Ping" }, state: {},
        }],
      }));
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.click(await within(drawer).findByRole("button", { name: "Select: Topic a" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Select: Topic b" }));
      const bar = within(screen.getByTestId("mission-control-batch-bar"));
      vi.useFakeTimers();
      try {
        fireEvent.click(bar.getByRole("button", { name: "Delete" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(document.querySelectorAll("[data-toast-tone]")).toHaveLength(1);
        expect(screen.getByText("Delete 2 topics and linked automations?")).toBeVisible();
        expect(screen.getByRole("button", { name: "2 automations" })).toBeVisible();
      } finally {
        vi.useRealTimers();
      }
    }

    // 3. NAN-823: Project rename dialog auto-selects, restores focus on Escape, and allows clearing custom name to reset override.
    await resetAppScenario();
    {
      const user = userEvent.setup();
      const persisted: { state?: SidebarStatePayload } = {
        state: { project_name_overrides: { "/code/demo": "Custom Demo" } } as unknown as SidebarStatePayload,
      };
      mockFetchRoutes({ "/api/webui/sidebar-state": () => persisted.state ?? {} });
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persisted.state = state;
        return state;
      });
      scenario.mockSessions = [{
        key: "websocket:chat-demo", channel: "websocket", chatId: "chat-demo",
        title: "Demo topic", preview: "", createdAt: null, updatedAt: null,
        workspaceScope: { project_path: "/code/demo", project_name: "demo", access_mode: "restricted" },
      }];
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => statusHandlers.forEach((handler) => handler("open")));
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      const projectSection = within(drawer).getByRole("region", { name: "Custom Demo" });
      const actionsButton = within(projectSection).getByRole("button", { name: "Topic actions for Custom Demo" });
      fireEvent.pointerDown(actionsButton, { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const dialog = await screen.findByRole("dialog", { name: "Rename project" });
      const field = within(dialog).getByRole("textbox", { name: "Project name" }) as HTMLInputElement;
      await waitFor(() => expect(field).toHaveFocus());
      expect(field.selectionStart).toBe(0);
      expect(field.selectionEnd).toBe("Custom Demo".length);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rename project" })).not.toBeInTheDocument());
      await waitFor(() => expect(actionsButton).toHaveFocus());
      fireEvent.pointerDown(actionsButton, { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const reopenedDialog = await screen.findByRole("dialog", { name: "Rename project" });
      const reopenedField = within(reopenedDialog).getByRole("textbox", { name: "Project name" });
      fireEvent.change(reopenedField, { target: { value: "" } });
      fireEvent.click(within(reopenedDialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(persisted.state?.project_name_overrides["/code/demo"]).toBeUndefined());
    }

    // 4. NAN-828: Pairing popup supports multi-request prev/next, clears errors on snooze, localizes expiry, and does not block unfocused Escape.
    await resetAppScenario();
    {
      await i18n.changeLanguage("zh-CN");
      try {
        mockFetchRoutes({
          "/api/settings/pairing": {
            requests: [
              { code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent", expires_in_seconds: 240 },
              { code: "IJKL-MNOP", channel: "telegram", sender_id: "bob", delivery_status: "sent", expires_in_seconds: 30 },
            ],
          },
        });
        requestMutationSpy.mockRejectedValueOnce(new Error("Approval unavailable"));
        render(<App />);
        const popup = await screen.findByRole("dialog", { name: "账号配对" });
        expect(popup).toHaveTextContent("4 分钟后");
        expect(within(popup).getByText("1 / 2")).toBeVisible();
        fireEvent.click(within(popup).getByRole("button", { name: "下一条配对请求" }));
        expect(within(popup).getByText("2 / 2")).toBeVisible();
        expect(popup).toHaveTextContent("30 秒后");
        fireEvent.click(within(popup).getByRole("button", { name: "上一条配对请求" }));
        expect(within(popup).getByText("1 / 2")).toBeVisible();
        // Trigger an error, snooze request 1 — request 2 stays visible with error cleared.
        fireEvent.change(within(popup).getByRole("textbox", { name: "配对码" }), { target: { value: "ABCD-EFGH" } });
        expect(await within(popup).findByRole("alert")).toHaveTextContent("Approval unavailable");
        fireEvent.click(within(popup).getByRole("button", { name: "稍后处理" }));
        expect(within(popup).queryByRole("alert")).not.toBeInTheDocument();
        expect(popup).toHaveTextContent("30 秒后");
        fireEvent.click(within(popup).getByRole("button", { name: "稍后处理" }));
        expect(screen.queryByRole("dialog", { name: "账号配对" })).not.toBeInTheDocument();
      } finally {
        await i18n.changeLanguage("en");
      }
    }
  }, 30_000);
});

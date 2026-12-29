import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import App, { MissionControlView } from "@/App";
import { SettingsView } from "@/components/shell/useShellNavigation";
import { LazyThreadShell } from "@/components/thread/lazy-thread-shell";
import { preloadThreadShellSubtrees } from "@/components/thread/ThreadShell";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import { openOverview } from "./open-overview";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { FilePreviewStore } from "@/hooks/useFilePreviewState";
import type { InboundEvent, Outbound } from "@/lib/types";
import { fetchBootstrap } from "@/lib/bootstrap";
import { canonicalThreadPayload } from "./thread-test-payload";

let groupedTopics = false;
let withFiles = false;
let withPairing = false;
const previewFile = (path: string) => ({
  path: `/workspace/${path}`, display_path: path, project_path: "/workspace",
  language: "text", content: `Preview of ${path}`, size: 20, truncated: false,
});

vi.mock("@/lib/bootstrap", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/bootstrap")>(),
  fetchBootstrap: vi.fn(async () => ({ token: "test", api_token: "test", ws_path: "/" })),
  deriveWsUrl: () => "ws://test",
}));

class TestSocket {
  static current: TestSocket;
  readyState = 0;
  sent: Outbound[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  private nextChat = 0;

  constructor() {
    TestSocket.current = this;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }

  receive(event: InboundEvent) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
  }

  send(data: string) {
    const frame = JSON.parse(data) as Outbound;
    this.sent.push(frame);
    if (frame.type === "new_temporary_chat") {
      const chatId = `00000000-0000-4000-8000-${String(++this.nextChat).padStart(12, "0")}`;
      queueMicrotask(() => this.receive({ event: "attached", chat_id: chatId, temporary: true, request_id: frame.request_id }));
    } else if (frame.type === "set_sidebar_state") {
      queueMicrotask(() => this.receive({ event: "sidebar_state_updated", state: frame.state }));
    } else if (frame.type === "webui_request" && frame.action === "temporary_chat.file_preview") {
      queueMicrotask(() => this.receive({
        event: "webui_response", request_id: frame.request_id, ok: true,
        result: frame.payload.metadata
          ? { path: `/workspace/${String(frame.payload.path)}`, relative_path: frame.payload.path }
          : frame.payload.probe ? { available: true } : previewFile(String(frame.payload.path)),
      }));
    }
  }
}

async function openNewTopic() {
  if (!screen.queryByRole("button", { name: "Temporary chat" })) {
    const newTopic = screen.queryByTestId("topbar-new-chat-button");
    if (newTopic) fireEvent.click(newTopic);
  }
  await screen.findByRole("button", { name: "Temporary chat" });
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ensureSwitcherOpen() {
  if (!screen.queryByTestId("topbar-session-switcher-popover")) {
    fireEvent.pointerDown(screen.getByTestId("topbar-session-switcher"), { button: 0 });
  }
  return screen.getByTestId("topbar-session-switcher-popover");
}

function findTopicButton(container: HTMLElement, name: string) {
  const exact = within(container).queryAllByRole("button", { name });
  if (exact.length > 0) return exact[exact.length - 1];
  const exactMenu = within(container).queryAllByRole("menuitem", { name });
  if (exactMenu.length > 0) return exactMenu[exactMenu.length - 1];
  const pattern = new RegExp(`^${escapeRegExp(name)}(?:\\b|\\s|$)`);
  const prefixed = within(container).queryAllByRole("button", { name: pattern });
  if (prefixed.length > 0) return prefixed[prefixed.length - 1];
  const prefixedMenu = within(container).getAllByRole("menuitem", { name: pattern });
  return prefixedMenu[prefixedMenu.length - 1];
}

async function startTemporaryChat(text: string) {
  await openNewTopic();
  fireEvent.click(await screen.findByRole("button", { name: "Temporary chat" }));
  fireEvent.change(screen.getByLabelText("Message input"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\//));
  const chatId = window.location.hash.split("/").at(-1)!;
  await waitFor(() => expect(
    within(screen.getByTestId("thread-message-region")).getByText(text),
  ).toBeInTheDocument());
  await waitFor(() => expect(TestSocket.current.sent).toContainEqual(expect.objectContaining({
    type: "message", chat_id: chatId, content: text,
  })));
  const frame = TestSocket.current.sent.find((frame) => frame.type === "message" && frame.chat_id === chatId);
  if (frame?.type !== "message") throw new Error("Missing submitted turn");
  act(() => TestSocket.current.receive({
    event: "goal_status", chat_id: chatId, turn_id: frame.turn_id,
    status: "running", started_at: Date.now() / 1000,
  }));
  return chatId;
}

async function selectTopic(name: string) {
  if (name === "New topic") {
    const newTopic = screen.queryByTestId("topbar-new-chat-button");
    if (newTopic) fireEvent.click(newTopic);
    return;
  }
  const activeClose = within(screen.getByTestId("workspace-top-bar")).queryByRole("button", { name });
  if (name.startsWith("Close temporary chat:") && activeClose) {
    fireEvent.click(activeClose);
    return;
  }
  if (name.startsWith("Close temporary chat:") && screen.queryByTestId("topbar-session-switcher")) {
    const popover = ensureSwitcherOpen();
    fireEvent.click(findTopicButton(popover, name));
    return;
  }
  const overview = await openOverview();
  const rows = Array.from(overview.querySelectorAll<HTMLButtonElement>("button[data-mission-session-row]"));
  const row = rows.find((node) => within(node).queryByText(name, { exact: true }));
  fireEvent.click(row ?? findTopicButton(overview, name));
}

function setupScenario() {
  vi.mocked(fetchBootstrap).mockReset().mockResolvedValue({ token: "test", api_token: "test", ws_path: "/" });
  groupedTopics = false;
  withFiles = false;
  withPairing = false;
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("WebSocket", TestSocket);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/settings/pairing") {
      return Response.json({ requests: withPairing ? [{ code: "ABCD-EFGH", channel: "telegram", sender_id: "1" }] : [] });
    }
    if (path.split("?")[0] === "/api/sessions") {
      return Response.json({
        sessions: ["regular", ...(groupedTopics ? ["child"] : [])].map((id) => ({
          key: `websocket:${id}`,
          title: id === "regular" ? "Regular topic" : "Second pane",
          created_at: "2026-09-01T00:00:00Z",
          updated_at: "2026-09-01T00:00:00Z",
        })),
      });
    }
    if (path === "/api/webui/sidebar-state") {
      if (!groupedTopics) return Response.json({});
      return Response.json({
        workbench: {
          version: 1,
          tabs: {
            "tab:websocket:regular": {
              explicit: true, title: "Regular topic",
              paneKeys: ["websocket:regular", "websocket:child"], layout: "columns",
            },
          },
        },
      });
    }
    if (path.includes("/file-preview?")) {
      const query = new URL(path, "http://test").searchParams;
      if (query.has("metadata")) return Response.json({ path: `/workspace/${query.get("path")}`, relative_path: query.get("path") });
      return Response.json(query.has("probe") ? { available: true } : previewFile(query.get("path")!));
    }
    if (withFiles && path.includes("/webui-thread")) {
      return Response.json(canonicalThreadPayload({
        schemaVersion: 3,
        messages: [{
          id: "file-reply", role: "assistant", createdAt: 1,
          content: "Files: [notes.txt](notes.txt) and [second.txt](second.txt). [Website](https://example.com/demo)",
        }],
      }));
    }
    return new Response(null, { status: 404 });
  }));
}

function teardownScenario() {
  cleanup();
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

function resetScenario() {
  teardownScenario();
  setupScenario();
}

describe("temporary chat navigation", { timeout: 15_000 }, () => {
  beforeAll(async () => {
    await Promise.all([
      SettingsView.preload(),
      MissionControlView.preload(),
      LazyThreadShell.preload(),
      preloadThreadShellSubtrees(),
      import("@/components/SessionSearchDialog"),
    ]);
  });

  beforeEach(setupScenario);
  afterEach(teardownScenario);

  it("opens standalone views directly without mounting chat and lets users start a chat while loading", async () => {
    for (const [view, canonicalHash] of [
      ["settings", "#/settings"],
      ["apps", "#/apps"],
      ["automations", "#/automations"],
      ["skills", "#/apps?section=skills"],
      ["channels", "#/apps?section=channels"],
    ] as const) {
      window.history.replaceState(null, "", `/#/${view}?chat=websocket%3Aregular`);
      render(<App />);
      if (view === "settings") {
        await screen.findByRole("navigation", { name: "Settings sections" });
      } else {
        await screen.findByRole("button", { name: "Back to chat" });
      }
      act(() => TestSocket.current.open());
      await waitFor(() => expect(window.location.hash, view).toBe(canonicalHash));
      expect(window.history.state.nanobotReturnChat.key, view).toBe("websocket:regular");
      expect(screen.queryByTestId("thread-message-region"), view).not.toBeInTheDocument();
      const requests = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
      expect(requests.filter((url) => url.includes("/webui-thread") || url === "/api/commands"), view).toEqual([]);
      resetScenario();
    }

    const original = vi.mocked(fetch).getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).split("?")[0] === "/api/sessions") await gate;
      return original(...args);
    }));
    render(<App />);
    await screen.findByTestId("workspace-top-bar");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "Commands" }));
    fireEvent.click(await screen.findByRole("option", { name: "New topic" }));
    await screen.findByLabelText("Message input");
    await act(async () => { release(); });
    expect(window.location.hash).toBe("#/new");
    expect(screen.getByLabelText("Message input")).toBeInTheDocument();
  });

  it("restores return destinations from settings for regular refreshes and temporary chats", async () => {
    const first = render(<App />);
    await screen.findByTestId("workspace-top-bar");
    act(() => TestSocket.current.open());
    await selectTopic("Regular topic");
    fireEvent.pointerDown(screen.getByTestId("topbar-global-menu"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
    await screen.findByRole("navigation", { name: "Settings sections" });
    expect(window.location.hash).toBe("#/settings");
    first.unmount();
    vi.mocked(fetch).mockClear();
    render(<App />);
    await screen.findByRole("navigation", { name: "Settings sections" });
    act(() => TestSocket.current.open());
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/webui-thread"))).toEqual([]);
    fireEvent.click(screen.getByTestId("topbar-back-to-chat"));
    await waitFor(() => expect(window.location.hash).toBe("#/chat/websocket%3Aregular"));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/webui-thread"))).toBe(true));
    resetScenario();

    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    const chatId = await startTemporaryChat("Temporary navigation check");
    fireEvent.pointerDown(screen.getByTestId("topbar-global-menu"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
    await screen.findByRole("navigation", { name: "Settings sections" });
    expect(window.location.hash).toBe("#/settings");
    act(() => TestSocket.current.receive({ event: "message", chat_id: chatId, text: "Reply while in settings" }));
    fireEvent.click(screen.getByTestId("topbar-back-to-chat"));
    await waitFor(() => expect(window.location.hash).toBe(`#/temporary/${chatId}`));
    await screen.findByText("Reply while in settings");
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes(chatId))).toEqual([]);
  });

  it("keeps the preview resource stable across bootstrap token refresh", async () => {
    withFiles = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(fetchBootstrap)
      .mockResolvedValueOnce({ token: "old", api_token: "old", ws_path: "/", expires_in: 30 })
      .mockResolvedValue({ token: "renewed", api_token: "renewed", ws_path: "/", expires_in: 300 });
    render(<App />);
    await screen.findByTestId("workspace-top-bar");
    act(() => TestSocket.current.open());
    await selectTopic("Regular topic");
    fireEvent.click(await screen.findByRole("button", { name: "notes.txt" }));
    await screen.findByText("Preview of notes.txt");
    const panel = screen.getByTestId("file-preview-panel");
    const fullPreviewRequests = () => vi.mocked(fetch).mock.calls.filter(([url]) =>
      String(url).includes("/file-preview?path=") && !String(url).includes("probe=") && !String(url).includes("metadata="));
    expect(fullPreviewRequests()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(fetchBootstrap).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("file-preview-panel")).toBe(panel);
    expect(screen.getByText("Preview of notes.txt")).toBeInTheDocument();
    expect(fullPreviewRequests()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "second.txt" }));
    await screen.findByText("Preview of second.txt");
    expect(new Headers(fullPreviewRequests().at(-1)?.[1]?.headers).get("Authorization")).toBe("Bearer renewed");
  });

  async function verifyFilePreviewRestoration(temporary: boolean) {
    withFiles = true;
    groupedTopics = true;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 767px"), media: query,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    if (temporary) {
      const chatId = await startTemporaryChat("Show example files");
      act(() => TestSocket.current.receive({
        event: "message", chat_id: chatId,
        text: "Files: [notes.txt](notes.txt) and [second.txt](second.txt)",
      }));
    } else {
      await selectTopic("Regular topic");
    }
    fireEvent.contextMenu(await screen.findByRole("button", { name: "notes.txt" }));
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).not.toHaveAttribute("data-disabled"));
    if (temporary) {
      expect(TestSocket.current.sent).toContainEqual(expect.objectContaining({
        type: "webui_request", action: "temporary_chat.file_preview",
        payload: expect.objectContaining({ path: "notes.txt", metadata: true }),
      }));
    } else {
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("path=notes.txt&metadata=1"))).toBe(true);
    }
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "notes.txt" }));
    await screen.findByText("Preview of notes.txt");
    fireEvent.click(screen.getByRole("button", { name: "second.txt" }));
    await screen.findByText("Preview of second.txt");
    const pane = screen.getByTestId("preview-pane");
    expect(within(pane).getAllByText("second.txt")).toHaveLength(1);
    expect(within(pane).queryByRole("navigation", { name: "File path" })).not.toBeInTheDocument();
    expect(within(pane).queryByRole("button", { name: /File actions/ })).not.toBeInTheDocument();
    fireEvent.contextMenu(within(pane).getByRole("tab", { name: "second.txt" }));
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).not.toHaveAttribute("data-disabled"));
    if (temporary) {
      expect(TestSocket.current.sent).toContainEqual(expect.objectContaining({
        type: "webui_request", action: "temporary_chat.file_preview",
        payload: expect.objectContaining({ path: "second.txt", metadata: true }),
      }));
    } else {
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("path=second.txt&metadata=1"))).toBe(true);
    }
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(screen.getByTestId("preview-pane")).toBe(pane);
    const previewRequestCount = () => temporary
      ? TestSocket.current.sent.filter((frame) => frame.type === "webui_request" && frame.action === "temporary_chat.file_preview"
        && frame.payload?.path === "notes.txt" && !frame.payload?.metadata && !frame.payload?.probe).length
      : vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/file-preview?path=notes.txt")
        && !String(url).includes("metadata=") && !String(url).includes("probe=")).length;
    const beforeReturn = previewRequestCount();
    fireEvent.click(screen.getByRole("tab", { name: "notes.txt" }));
    expect(screen.getByText("Preview of notes.txt")).toBeInTheDocument();
    expect(previewRequestCount()).toBe(beforeReturn);
    await selectTopic("Second pane");
    expect(screen.queryByTestId("file-preview-panel")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "second.txt" }));
    await screen.findByText("Preview of second.txt");
    await selectTopic(temporary ? "Show example files" : "Regular topic");
    await screen.findByText("Preview of notes.txt");
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "notes.txt" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText("Preview of second.txt")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close preview pane" }));
    await selectTopic("Second pane");
    await selectTopic(temporary ? "Show example files" : "Regular topic");
    expect(screen.queryByTestId("file-preview-panel")).not.toBeInTheDocument();

    if (temporary) {
      const requests = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
      expect(requests.some((url) => url.includes("00000000-"))).toBe(false);
    }
    for (const storage of [localStorage, sessionStorage]) {
      const values = Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i)!));
      expect(JSON.stringify(values)).not.toContain("/workspace/notes.txt");
      expect(JSON.stringify(values)).not.toContain("Preview of notes.txt");
    }
  }

  it("restores file previews across regular pane navigation", async () => {
    await verifyFilePreviewRestoration(false);
  });

  it("restores file previews across temporary pane navigation", async () => {
    await verifyFilePreviewRestoration(true);
  });

  it("manages preview tabs, Escape priority below dialogs, resize drag, and cleanup on close or disconnect", async () => {
    withFiles = true;
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    await selectTopic("Regular topic");
    fireEvent.click(await screen.findByRole("button", { name: "notes.txt" }));
    await screen.findByText("Preview of notes.txt");
    fireEvent.click(screen.getByRole("button", { name: "second.txt" }));
    await screen.findByText("Preview of second.txt");
    const pane = screen.getByTestId("preview-pane");
    fireEvent.click(screen.getByRole("button", { name: "second.txt" }));
    expect(screen.getByTestId("preview-pane")).toBe(pane);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "second.txt" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("button", { name: "Close second.txt" }));
    await screen.findByText("Preview of notes.txt");
    expect(screen.getByTestId("preview-pane")).toBe(pane);
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "notes.txt" }));
    await screen.findByText("Preview of notes.txt");
    withPairing = true;
    act(() => TestSocket.current.receive({ event: "pairing_changed" }));
    const dialog = await screen.findByRole("dialog", { name: "Pair account" });
    fireEvent.keyDown(within(dialog).getByRole("textbox", { name: "Pairing code" }), { key: "Escape" });
    expect(screen.getByTestId("file-preview-panel")).toBeInTheDocument();
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    fireEvent.keyDown(screen.getByRole("button", { name: "notes.txt" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("file-preview-panel")).not.toBeInTheDocument());
    resetScenario();

    withFiles = true;
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    await selectTopic("Regular topic");
    fireEvent.click(await screen.findByRole("button", { name: "notes.txt" }));
    await screen.findByText("Preview of notes.txt");
    const resizePanel = screen.getByTestId("preview-pane");
    vi.spyOn(resizePanel.parentElement!, "getBoundingClientRect")
      .mockReturnValue(DOMRect.fromRect({ width: 1_200 }));
    fireEvent(window, new Event("resize"));
    const handle = screen.getByRole("separator", { name: "Resize file preview" });
    const { cursor, userSelect } = document.body.style;
    fireEvent.pointerDown(handle, { clientX: 700 });
    expect(document.body.style.cursor).toBe("col-resize");
    fireEvent.pointerMove(window, { clientX: 570 });
    fireEvent.pointerUp(window);
    expect(resizePanel.style.getPropertyValue("--file-preview-width")).toBe("630px");
    expect(document.body.style.cursor).toBe(cursor);

    fireEvent.pointerDown(handle, { clientX: 600 });
    fireEvent.click(screen.getByRole("button", { name: "Close notes.txt" }));
    expect(document.body.style.cursor).toBe(cursor);
    expect(document.body.style.userSelect).toBe(userSelect);
    await waitFor(() => expect(resizePanel).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "notes.txt" }));
    expect(screen.getByTestId("preview-pane").style.getPropertyValue("--file-preview-width")).toBe("630px");
    resetScenario();

    const update = vi.spyOn(FilePreviewStore.prototype, "open");
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    const chatId = await startTemporaryChat("Show example files");
    act(() => TestSocket.current.receive({ event: "message", chat_id: chatId, text: "[notes.txt](notes.txt)" }));
    fireEvent.click(await screen.findByRole("button", { name: "notes.txt" }));
    await screen.findByText("Preview of notes.txt");
    const store = update.mock.contexts.find((value): value is FilePreviewStore =>
      value instanceof FilePreviewStore && value.get(`websocket:${chatId}`).tabs.length > 0,
    )!;
    expect(store.get(`websocket:${chatId}`).activeId).toBe("file:notes.txt");
    vi.useFakeTimers();
    await selectTopic("Close temporary chat: Show example files");
    expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
    expect(store.get(`websocket:${chatId}`).tabs).toEqual([]);
    act(() => store.open("websocket:regular", "notes.txt"));
    act(() => TestSocket.current.close());
    expect(store.get("websocket:regular").tabs).toEqual([]);
  });

  it("preserves temporary messages across workbench navigation and compact unmounts", async () => {
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    const chatId = await startTemporaryChat("Count from one to three");
    await selectTopic("Regular topic");
    await waitFor(() => expect(window.location.hash).toBe("#/chat/websocket%3Aregular"));
    await selectTopic("Count from one to three");
    await waitFor(() => expect(window.location.hash).toBe(`#/temporary/${chatId}`));
    expect(TestSocket.current.sent.filter((frame) => frame.type === "update_active_dialogue")).toEqual([
      { type: "update_active_dialogue", key: "websocket:regular", viewed: true, unread: false },
    ]);
    expect(within(screen.getByTestId("thread-message-region")).getByText("Count from one to three")).toBeInTheDocument();
    expect(screen.queryByTestId("thread-empty-region")).not.toBeInTheDocument();
    resetScenario();

    groupedTopics = true;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 767px"), media: query,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    await startTemporaryChat("Count from one to three");
    await selectTopic("Second pane");
    expect(screen.queryByTestId("workbench-pane-websocket:regular")).not.toBeInTheDocument();
    await selectTopic("Count from one to three");
    expect(within(screen.getByTestId("thread-message-region")).getByText("Count from one to three")).toBeInTheDocument();
  });

  it("keeps the image failure preset action available after toggling search", async () => {
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    const chatId = await startTemporaryChat("Describe the image");
    const socket = TestSocket.current;
    const turnId = socket.sent.find(frame => frame.type === "message")?.turn_id;
    act(() => socket.receive({
      event: "turn_end", chat_id: chatId, turn_id: turnId, outcome: "failed",
      failure_kind: "model", failure_error_kind: "unsupported_image",
    }));
    act(() => socket.receive({
      event: "recovery_state", chat_id: chatId, recovery_id: "image-attempt",
      status: "recovered", reason: "input_rejected", failure_error_kind: "unsupported_image",
    }));
    const action = await screen.findByRole("button", { name: "View preset" });

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const search = await screen.findByRole("dialog", { name: "Search" });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => expect(search).not.toBeInTheDocument());

    await waitFor(() => expect(action).toBeVisible());
    fireEvent.click(action);
    await waitFor(() => expect(window.location.hash).toContain("focus=image-input%3Adefault"));
  });

  it("preserves streamed output across navigation regardless of turn completion timing", async () => {
    for (const completion of ["before leaving", "while away", "after returning"] as const) {
      render(<App />);
      await openNewTopic();
      act(() => TestSocket.current.open());
      const chatId = await startTemporaryChat("Count from one to three");
      const socket = TestSocket.current;
      const turnId = socket.sent.find((frame) => frame.type === "message")?.turn_id;
      const emit = (event: InboundEvent) => act(() => socket.receive(event));
      const finish = () => {
        emit({ event: "delta", chat_id: chatId, turn_id: turnId, text: "wo three" });
        emit({ event: "stream_end", chat_id: chatId, turn_id: turnId });
        emit({ event: "turn_end", chat_id: chatId, turn_id: turnId });
      };
      // Split a word so separate assistant rows cannot look equivalent to one resumed stream.
      emit({ event: "delta", chat_id: chatId, turn_id: turnId, text: "one t" });
      await screen.findByText("one t");
      if (completion === "before leaving") finish();

      await selectTopic("Regular topic");
      if (completion === "while away") finish();
      await selectTopic("Count from one to three");
      if (completion === "after returning") {
        expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
        finish();
      }

      await waitFor(() => expect(within(screen.getByTestId("thread-message-region"))
        .getAllByText("one two three"), completion).toHaveLength(1));
      expect(within(screen.getByTestId("thread-message-region"))
        .getAllByText("Count from one to three"), completion).toHaveLength(1);
      expect(screen.queryByRole("button", { name: "Stop response" }), completion).not.toBeInTheDocument();
      resetScenario();
    }
  });

  it("does not truncate a temporary reply that keeps streaming while away", async () => {
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    const chatId = await startTemporaryChat("Count from one to three");
    const turnId = TestSocket.current.sent.find((frame) => frame.type === "message")?.turn_id;
    await selectTopic("Regular topic");
    const chunks = Array.from({ length: 2_010 }, (_, i) => `word${i} `);
    act(() => {
      for (const text of chunks) {
        TestSocket.current.receive({ event: "delta", chat_id: chatId, turn_id: turnId, text });
      }
      TestSocket.current.receive({ event: "turn_end", chat_id: chatId, turn_id: turnId });
    });
    await selectTopic("Count from one to three");
    await waitFor(() => expect(within(screen.getByTestId("thread-message-region"))
      .getAllByText(chunks.join("").trim())).toHaveLength(1));
  });

  it("retains deltas received just before switching away, before the next paint", async () => {
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    const deltaChatId = await startTemporaryChat("Count from one to three");
    const deltaTurnId = TestSocket.current.sent.find((frame) => frame.type === "message")?.turn_id;
    const deltaPopover = ensureSwitcherOpen();
    act(() => {
      TestSocket.current.receive({ event: "delta", chat_id: deltaChatId, turn_id: deltaTurnId, text: "one" });
      fireEvent.click(findTopicButton(deltaPopover, "Regular topic"));
    });
    await selectTopic("Count from one to three");
    await waitFor(() => expect(within(screen.getByTestId("thread-message-region"))
      .getAllByText("one")).toHaveLength(1));
  });

  it("retains terminal events when navigation unmounts the pane before React commits", async () => {
    for (const event of ["stream_end", "turn_end", "message"] as const) {
      groupedTopics = true;
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query.includes("max-width: 767px"), media: query,
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
      }));
      render(<App />);
      await openNewTopic();
      act(() => TestSocket.current.open());
      const chatId = await startTemporaryChat("Count from one to three");
      const turnId = TestSocket.current.sent.find((frame) => frame.type === "message")?.turn_id;
      const popover = ensureSwitcherOpen();
      act(() => {
        if (event !== "message") {
          TestSocket.current.receive({ event: "delta", chat_id: chatId, turn_id: turnId, text: "one two three" });
        }
        TestSocket.current.receive({ event, chat_id: chatId, turn_id: turnId, text: "one two three" });
        fireEvent.click(findTopicButton(popover, "Second pane"));
      });
      expect(screen.queryByTestId("workbench-pane-websocket:regular"), event).not.toBeInTheDocument();
      await selectTopic("Count from one to three");
      const region = screen.getByTestId("thread-message-region");
      expect(region.textContent, event).toContain("one two three");
      expect(within(region).getAllByText("one two three"), event).toHaveLength(1);
      expect(within(region).getAllByText("Count from one to three"), event).toHaveLength(1);
      if (event === "turn_end") {
        expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      }
      resetScenario();
    }
  });

  it("isolates multiple temporary chats and clears caches on explicit close or disconnect", async () => {
    const deleteCache = vi.spyOn(ThreadMessageCache.prototype, "delete");
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    const firstChatId = await startTemporaryChat("Count from one to three");
    const firstTurnId = TestSocket.current.sent.find((frame) => frame.type === "message")?.turn_id;
    await selectTopic("New topic");
    const secondChatId = await startTemporaryChat("List three colors");
    act(() => {
      TestSocket.current.receive({ event: "delta", chat_id: firstChatId, turn_id: firstTurnId, text: "one two three" });
      TestSocket.current.receive({ event: "turn_end", chat_id: firstChatId, turn_id: firstTurnId });
    });
    expect(screen.queryByText("one two three")).not.toBeInTheDocument();
    await selectTopic("Regular topic");
    await selectTopic("Count from one to three");
    await waitFor(() => expect(within(screen.getByTestId("thread-message-region"))
      .getAllByText("one two three")).toHaveLength(1));
    expect(within(screen.getByTestId("thread-message-region")).queryByText("List three colors")).not.toBeInTheDocument();
    await selectTopic("List three colors");
    expect(within(screen.getByTestId("thread-message-region")).getAllByText("List three colors")).toHaveLength(1);

    deleteCache.mockClear();
    vi.useFakeTimers();
    try {
      await selectTopic("Close temporary chat: Count from one to three");
      expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
      expect(deleteCache).not.toHaveBeenCalledWith(firstChatId);
      expect(TestSocket.current.sent).not.toContainEqual({ type: "discard_temporary_chat", chat_id: firstChatId });
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      expect(deleteCache).not.toHaveBeenCalledWith(firstChatId);
      expect(TestSocket.current.sent).not.toContainEqual({ type: "discard_temporary_chat", chat_id: firstChatId });

      await selectTopic("Close temporary chat: Count from one to three");
      await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      expect(deleteCache).toHaveBeenCalledWith(firstChatId);
      expect(TestSocket.current.sent).toContainEqual({ type: "discard_temporary_chat", chat_id: firstChatId });
      expect(window.location.hash).toBe(`#/temporary/${secondChatId}`);
      await selectTopic("Close temporary chat: List three colors");
      await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      expect(deleteCache).toHaveBeenCalledWith(secondChatId);
    } finally {
      vi.useRealTimers();
    }
    expect(await screen.findByRole("heading", { level: 1, name: "New topic" })).toBeInTheDocument();
    for (const cache of deleteCache.mock.contexts) {
      if (!(cache instanceof ThreadMessageCache)) throw new Error("Expected thread message cache");
      expect(cache.get(firstChatId)).toBeUndefined();
      expect(cache.get(secondChatId)).toBeUndefined();
    }

    const requests = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    for (const chatId of [firstChatId, secondChatId]) {
      expect(requests.some((url) => url.includes(chatId))).toBe(false);
      expect(JSON.stringify(TestSocket.current.sent.filter((frame) => frame.type === "set_sidebar_state")))
        .not.toContain(chatId);
    }
    for (const storage of [localStorage, sessionStorage]) {
      const values = Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i)!));
      expect(JSON.stringify(values)).not.toMatch(/Count from one to three|List three colors|one two three/);
    }
    resetScenario();

    const disconnectDelete = vi.spyOn(ThreadMessageCache.prototype, "delete");
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    const chatId = await startTemporaryChat("Count from one to three");
    await selectTopic("Regular topic");
    disconnectDelete.mockClear();
    vi.useFakeTimers();
    try {
      await act(async () => TestSocket.current.close());
      expect(disconnectDelete).not.toHaveBeenCalledWith(chatId);
      expect(screen.getByText(
        "Connection interrupted. Temporary chat kept read-only so you can copy content.",
      )).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
    const reconnected = TestSocket.current;
    act(() => reconnected.open());
    await selectTopic("Count from one to three");
    await waitFor(() => expect(window.location.hash).toBe(`#/temporary/${chatId}`));
    expect(within(screen.getByTestId("thread-message-region")).getByText("Count from one to three")).toBeInTheDocument();
    expect(screen.getByLabelText("Message input")).toBeDisabled();
    expect(reconnected.sent).not.toContainEqual(expect.objectContaining({ type: "attach", chat_id: chatId }));

    disconnectDelete.mockClear();
    vi.useFakeTimers();
    try {
      await selectTopic("Close temporary chat: Count from one to three");
      await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      expect(disconnectDelete).toHaveBeenCalledWith(chatId);
      for (const cache of disconnectDelete.mock.contexts) {
        if (!(cache instanceof ThreadMessageCache)) throw new Error("Expected thread message cache");
        expect(cache.get(chatId)).toBeUndefined();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("reopens a temporary chat from its cached reply via Ctrl+K without sending its ID to history search", async () => {
    render(<App />);
    await openNewTopic();
    act(() => TestSocket.current.open());
    const chatId = await startTemporaryChat("Scratchpad release notes");
    const turnId = TestSocket.current.sent.find(frame => frame.type === "message")?.turn_id;
    act(() => {
      TestSocket.current.receive({ event: "delta", chat_id: chatId, turn_id: turnId, text: "Draft notes ready" });
      TestSocket.current.receive({ event: "turn_end", chat_id: chatId, turn_id: turnId });
    });

    await selectTopic("Regular topic");
    await waitFor(() => expect(window.location.hash).toBe("#/chat/websocket%3Aregular"));

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await screen.findByRole("combobox", { name: "Search" });
    fireEvent.change(input, { target: { value: "Draft notes ready" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(window.location.hash).toBe(`#/temporary/${chatId}`));
    await waitFor(() => expect(within(screen.getByTestId("thread-message-region"))
      .getByText("Draft notes ready")).toBeInTheDocument());
    const requests = vi.mocked(fetch).mock.calls.map(([url, init]) => `${String(url)} ${String(init?.body ?? "")}`);
    expect(requests.some((entry) => entry.includes(chatId))).toBe(false);
  });
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import App from "@/App";
import i18n from "@/i18n";
import { clearReloadCache } from "@/lib/reload-cache";
import { normalizeSessionHandle } from "@/lib/session-handle";
import { ThreadTranscript } from "@/lib/thread-transcript";
import type { InboundEvent, Outbound, ThreadProjectionEvent } from "@/lib/types";
import { webuiThreadCache } from "@/lib/webui-thread-cache";

vi.mock("@/lib/bootstrap", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/bootstrap")>(),
  fetchBootstrap: vi.fn(async () => ({ token: "test", api_token: "test", ws_path: "/" })),
  deriveWsUrl: () => "ws://test",
}));

const NATIVE_ID = "123:topic:5"; // Deliberately shares the raw address suffix of the first topic.
const NATIVE_KEY = `websocket:${NATIVE_ID}`;
const CATS = { key: "telegram:123:topic:5", id: "channel.dGVsZWdyYW06MTIzOnRvcGljOjU", handle: "cats", title: "Cat topic prompt" };
const DOGS = { key: "telegram:123:topic:6", id: "channel.dGVsZWdyYW06MTIzOnRvcGljOjY", handle: "dogs", title: "Dog topic prompt" };
const DM = { key: "telegram.secondary:456", id: "channel.dGVsZWdyYW0uc2Vjb25kYXJ5OjQ1Ng", handle: "note", title: "Direct message" };
const WORK = { key: "discord:123", id: "channel.ZGlzY29yZDoxMjM", handle: "work", title: "Work prompt" };
const telegram = { name: "Telegram" };
const discord = { name: "Discord" };
const timestamp = "2026-09-01T00:00:00Z";

class TestSocket {
  static current: TestSocket;
  readyState = 0;
  sent: Outbound[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor() { TestSocket.current = this; }
  open() { this.readyState = 1; this.onopen?.(); }
  close() { this.readyState = 3; this.onclose?.(); }
  receive(event: InboundEvent) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
  send(data: string) {
    const frame = JSON.parse(data) as Outbound;
    this.sent.push(frame);
    if (frame.type === "attach") {
      queueMicrotask(() => this.receive({ event: "attached", chat_id: frame.chat_id }));
    }
  }
}

function channelTurn(chatId: string, id: string, input: string, answer: string, withTurnMetadata = false): ThreadProjectionEvent[] {
  // Channel history is built from stored input/output records, not live deltas.
  const inputId = `user:${id}`;
  return [
    { chat_id: chatId, event: "user_message", text: input, starts_turn: true, input_id: inputId,
      projection_id: `${id}:input`, ...(withTurnMetadata ? { turn_id: id, turn_phase: "user" } : {}) },
    { chat_id: chatId, event: "message", text: answer, response_input_ids: [inputId],
      projection_id: `${id}:answer`, ...(withTurnMetadata ? { turn_id: id, turn_phase: "answer" } : {}) },
  ];
}

function post(...frames: InboundEvent[]) {
  act(() => { for (const frame of frames) TestSocket.current.receive(frame); });
}

const thread = () => within(screen.getByTestId("thread-message-region"));

async function openOverview() {
  await userEvent.click(await screen.findByTestId("topbar-overview-button"));
  return within(await screen.findByTestId("mission-control-view"));
}

async function openChannel(name: string) {
  const overview = await openOverview();
  await userEvent.click(await overview.findByRole("button", { name }));
}
const historyPath = (key: string) => `/api/sessions/${encodeURIComponent(key)}/webui-thread`;
const workspaceScope = { project_path: "/code/shared", project_name: "Shared", access_mode: "restricted", restrict_to_workspace: true };
const nativeRow = { key: NATIVE_KEY, title: "Native topic", archived: false, created_at: timestamp, updated_at: timestamp, workspace_scope: workspaceScope };
const generalRow = { ...nativeRow, key: "websocket:general", title: "General topic", workspace_scope: { ...workspaceScope, project_path: "" } };
function makeCatalog() {
  return [nativeRow, ...[CATS, DOGS, WORK, DM].map((session, index) => ({
    key: session.key, kind: "channel", channel_platform_enabled: true, chat_id: session.id, archived: false, title: session.title,
    handle: { id: `handle_${String(index).padStart(32, "0")}`, name: session.handle },
    created_at: timestamp, updated_at: timestamp, workspace_scope: workspaceScope,
  }))];
}
let catalog: ReturnType<typeof makeCatalog>;
let recorded: Map<string, ThreadProjectionEvent[]>;
let historyReads: string[];

beforeAll(async () => { await import("@/components/thread/ThreadShell"); });
beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", `/#/chat/${encodeURIComponent(NATIVE_KEY)}`);
  vi.stubGlobal("WebSocket", TestSocket);
  catalog = makeCatalog();
  historyReads = [];
  recorded = new Map([
    [NATIVE_KEY, [{ chat_id: NATIVE_ID, event: "message", text: "Native answer" }]],
    [CATS.key, [
      ...channelTurn(CATS.id, "legacy-turn", "An old prompt", "An old, unlabeled answer"),
      ...channelTurn(CATS.id, "cats-turn", "Cat topic prompt", "Cat topic answer"),
    ]],
    [DOGS.key, channelTurn(DOGS.id, "dogs-turn", "Dog topic prompt", "Dog topic answer")],
    [WORK.key, channelTurn(WORK.id, "work-turn", "Work prompt", "Work answer")],
    [DM.key, channelTurn(DM.id, "dm-turn", DM.title, "DM answer")],
  ]);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input).split("?")[0];
    if (path === "/api/sessions") {
      const archived = new URL(String(input), window.location.origin).searchParams.get("archived");
      return Response.json({ sessions: catalog.filter(row => archived === null || row.archived === (archived === "true")) });
    }
    if (path === "/api/webui/sidebar-state") return Response.json({});
    for (const [key, events] of recorded) {
      if (path !== historyPath(key)) continue;
      historyReads.push(key);
      return Response.json({ schemaVersion: 3, projection: "events", sessionKey: key, events,
        has_pending_tool_calls: false,
        completed_turn_ids: events.flatMap((event) => event.event === "message" && event.turn_id ? [event.turn_id] : []),
      });
    }
    return new Response(null, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  clearReloadCache();
  webuiThreadCache.clear();
  vi.unstubAllGlobals();
});

it("keeps the sidebar's first-message fallback out of desktop notifications", async () => {
  const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("WebKit nanobot-window/overlay-left");
  const show = vi.fn();
  vi.stubGlobal("nanobotNotifications", { postMessage: async (request: { action: string }) => {
    if (request.action === "show") { show(request); return { result: "submitted" }; }
    return { permission: "granted", enabled: true, preview: true };
  } });
  try {
    const untitled = { ...nativeRow, title: "", preview: "First user question" };
    catalog[0] = untitled;
    render(<App />);
    await screen.findByText("Native answer");
    expect(screen.getAllByText("First user question").length).toBeGreaterThan(0);
    act(() => TestSocket.current.open());
    const turn = { chat_id: NATIVE_ID, turn_id: "complete", stream_id: "answer" };
    post({ ...turn, event: "delta", turn_seq: 3, text: "Mounted reply." },
      { ...turn, event: "stream_end", text_from_seq: 3, turn_seq: 4 },
      { ...turn, event: "turn_end", outcome: "completed" });
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({
      title: "nanobot", body: "Mounted reply.", preview: true,
    })));
  } finally { ua.mockRestore(); }
});

it("opens existing topics and DMs by their full keys from the platform filter, switcher, and search", async () => {
  render(<App />);
  await screen.findByText("Native answer");
  act(() => TestSocket.current.open());
  const overview = await openOverview();
  await userEvent.click(await overview.findByRole("tab", telegram));
  await userEvent.click(overview.getByRole("button", { name: "Dog topic prompt" }));
  expect(await thread().findByText("Dog topic answer")).toBeInTheDocument();
  expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(DOGS.key)}`);
  await userEvent.click(screen.getByTestId("topbar-session-switcher"));
  const menu = within(await screen.findByRole("menu"));
  expect(menu.queryByRole("menuitem", { name: "New topic" })).not.toBeInTheDocument();
  expect(menu.getByRole("menuitem", { name: /@cats Cat topic prompt/ })).toBeInTheDocument();
  expect(menu.queryByRole("menuitem", { name: /Work prompt|Native topic/ })).not.toBeInTheDocument();
  await userEvent.click(menu.getByRole("menuitem", { name: /@note Direct message/ }));
  expect(await thread().findByText("DM answer")).toBeInTheDocument();
  expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(DM.key)}`);
  await userEvent.click(screen.getByTestId("topbar-search-button"));
  const results = within(await screen.findByTestId("session-search-scroll"));
  const search = screen.getByRole("textbox", { name: "Search" });
  await userEvent.type(search, "@cats");
  await waitFor(() => expect(results.getAllByRole("button")).toHaveLength(1));
  await userEvent.keyboard("{Enter}");
  expect(await thread().findByText("Cat topic answer")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Rename: Cat topic prompt" })).not.toBeInTheDocument();
  expect(thread().getByText("An old, unlabeled answer")).toBeInTheDocument();
  expect(thread().queryByText("Telegram")).not.toBeInTheDocument();
  expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(CATS.key)}`);
  expect(historyReads).toEqual(expect.arrayContaining([NATIVE_KEY, CATS.key, DOGS.key, DM.key]));
  expect(TestSocket.current.sent).toEqual(expect.arrayContaining([
    { type: "attach", chat_id: CATS.id }, { type: "attach", chat_id: DOGS.id }, { type: "attach", chat_id: DM.id },
  ]));
});

it("streams WebUI sends by alias and reloads channel-origin turns under the canonical key", async () => {
  window.history.replaceState(null, "", `/#/chat/${encodeURIComponent(CATS.key)}`);
  const app = render(<App />);
  await screen.findByText("Cat topic answer");
  act(() => TestSocket.current.open());
  const text = "Compare @dogs with @cats";
  fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: text } });
  await userEvent.click(screen.getByRole("button", { name: "Send message" }));
  const sent = TestSocket.current.sent.find((frame) => frame.type === "message" && frame.content === text);
  expect(sent).toMatchObject({ type: "message", chat_id: CATS.id, content: text,
    session_mentions: [{ session_key: DOGS.key, title: "Dog topic prompt", name: "dogs" }] });
  expect(sent).not.toHaveProperty("workspace_scope");
  if (sent?.type !== "message" || !sent.turn_id) throw new Error("Missing WebUI turn");
  const web = { chat_id: CATS.id, turn_id: sent.turn_id };
  post(
    { ...web, event: "user_message", starts_turn: true, text, turn_seq: 0, input_id: `user:${sent.turn_id}` },
    { ...web, event: "delta", text: "Live WebUI answer", turn_seq: 1 },
  );
  expect(await thread().findByText("Live WebUI answer")).toBeInTheDocument();
  expect(thread().queryByText("WebUI")).not.toBeInTheDocument();
  post({ ...web, event: "turn_end", turn_seq: 2 });
  recorded.get(CATS.key)!.push(...channelTurn(CATS.id, sent.turn_id, text, "Live WebUI answer", true));

  post({ event: "goal_status", chat_id: CATS.id, status: "running", started_at: Date.now() / 1000 });
  expect(await screen.findByRole("button", { name: "Stop response" })).toBeEnabled();
  recorded.get(CATS.key)!.push(...channelTurn(CATS.id, "from-telegram", "From Telegram", "Reloaded Telegram answer"));
  post(
    { event: "goal_status", chat_id: CATS.id, status: "idle" },
    { event: "session_updated", chat_id: CATS.id, scope: "thread" },
  );
  expect(await thread().findByText("Reloaded Telegram answer")).toBeInTheDocument();
  expect(thread().getAllByText("Live WebUI answer")).toHaveLength(1);

  post({ event: "goal_status", chat_id: CATS.id, status: "running", started_at: Date.now() / 1000 });
  await userEvent.click(await screen.findByRole("button", { name: "Stop response" }));
  expect(TestSocket.current.sent).toContainEqual({ type: "message", chat_id: CATS.id, content: "/stop", webui: true, locale: "en" });

  app.unmount();
  const readsBeforeReload = historyReads.length;
  render(<App />);
  expect(await screen.findByText("Reloaded Telegram answer")).toBeInTheDocument();
  await waitFor(() => expect(historyReads.slice(readsBeforeReload)).toContain(CATS.key));
  expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(CATS.key)}`);
});

it("groups channel chats by platform and preserves native project filters and creation", async () => {
  catalog.push(generalRow);
  const user = userEvent.setup();
  render(<App />);
  await screen.findByText("Native answer");
  act(() => TestSocket.current.open());
  post({ event: "goal_status", chat_id: CATS.id, status: "running", started_at: Date.now() / 1000 });
  const overview = await openOverview();
  const project = { name: "Shared" };
  const cats = { name: /^Cat topic prompt/ };
  const telegramRegion = within(await overview.findByRole("region", telegram));
  const discordRegion = within(overview.getByRole("region", discord));
  const live = within(overview.getByRole("region", { name: "Active" }));
  expect(live.getByRole("button", cats)).toBeInTheDocument();
  expect(live.getByRole("img", { name: "Agent running" })).toBeInTheDocument();
  expect(telegramRegion.getByRole("button", { name: "Dog topic prompt" })).toBeInTheDocument();
  expect(telegramRegion.getByRole("button", { name: DM.title })).toBeInTheDocument();
  expect(discordRegion.getByRole("button", { name: "Work prompt" })).toBeInTheDocument();
  for (const region of [telegramRegion, discordRegion]) {
    expect(region.queryByRole("button", { name: /new topic/i })).not.toBeInTheDocument();
  }
  expect(overview.getAllByRole("button", cats)).toHaveLength(1);
  expect(within(overview.getByRole("region", project)).getByText("Native topic")).toBeInTheDocument();
  const topics = { name: "Topics" };
  const topicRows = () => within(overview.getByRole("region", topics)).getAllByRole("listitem");
  expect(topicRows()).toHaveLength(1);
  expect(topicRows()[0]).toHaveTextContent(generalRow.title);
  await user.click(overview.getByRole("tab", topics));
  expect(overview.getAllByRole("region")).toHaveLength(1);
  expect(topicRows()[0]).toHaveTextContent(generalRow.title);

  await user.click(overview.getByRole("tab", telegram));
  expect(overview.getByRole("tab", { ...telegram, selected: true })).toBeInTheDocument();
  expect(within(overview.getByRole("region", telegram)).getByRole("button", cats)).toBeInTheDocument();
  expect(overview.queryByText("Work prompt")).not.toBeInTheDocument();
  expect(screen.queryByTestId("topbar-new-chat-button")).not.toBeInTheDocument();
  expect(overview.queryByText("Native topic")).not.toBeInTheDocument();
  expect(overview.queryByText("No active sessions")).not.toBeInTheDocument();

  await user.click(overview.getByRole("tab", project));
  expect(overview.getByText("Native topic")).toBeInTheDocument();
  expect(overview.getByRole("button", { name: "Start a new topic in Shared" })).toBeInTheDocument();
  expect(screen.getByTestId("topbar-new-chat-button")).toBeInTheDocument();
  expect(overview.queryByRole("region", telegram)).not.toBeInTheDocument();
  expect(overview.queryByRole("button", { name: /^(Cat topic|Dog topic|Work) prompt/ })).not.toBeInTheDocument();
});

it("keeps an enabled archive-only channel filter across views and falls back to All when disabled", async () => {
  const user = userEvent.setup();
  const archivedNative = { ...generalRow, archived: true, title: "Archived native" };
  catalog = [nativeRow, archivedNative, ...catalog.filter(row => row.key === CATS.key).map(row => ({ ...row, archived: true }))];
  render(<App />);
  await screen.findByText("Native answer");
  act(() => TestSocket.current.open());
  const overview = await openOverview();
  expect(overview.queryByRole("region", telegram)).not.toBeInTheDocument();
  await user.click(await overview.findByRole("tab", telegram));
  expect(overview.getByText("No active sessions")).toBeInTheDocument();
  expect(overview.getByText("Start a new conversation in the chat app to continue it here.")).toBeInTheDocument();
  expect(overview.queryByRole("button", { name: /new topic/i })).not.toBeInTheDocument();
  expect(overview.queryByText("Native topic")).not.toBeInTheDocument();

  await user.click(overview.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Archived" }));
  expect(overview.getByRole("tab", { ...telegram, selected: true })).toBeInTheDocument();
  expect(overview.getByRole("button", { name: /^Cat topic prompt/ })).toBeInTheDocument();
  expect(overview.queryByText("Archived native")).not.toBeInTheDocument();
  const topics = overview.getByRole("tab", { name: "Topics" });
  await user.click(topics);
  await user.click(topics);
  expect(topics).toHaveAttribute("aria-selected", "true");
  expect(overview.getByText("Archived native")).toBeInTheDocument();
  expect(overview.queryByRole("button", { name: /^Cat topic prompt/ })).not.toBeInTheDocument();
  await user.click(overview.getByRole("tab", telegram));
  await user.click(overview.getByRole("button", { name: "Back" }));
  expect(overview.getByRole("tab", { ...telegram, selected: true })).toBeInTheDocument();
  expect(overview.getByText("No active sessions")).toBeInTheDocument();

  catalog = catalog.map(row => row.key === CATS.key ? { ...row, channel_platform_enabled: false } : row);
  post({ event: "sessions_changed" });
  await waitFor(() => expect(overview.queryByRole("tab", telegram)).not.toBeInTheDocument());
  expect(overview.getByRole("tab", { name: "All", selected: true })).toBeInTheDocument();
  expect(overview.getByText("Native topic")).toBeInTheDocument();
});

it("selects channel and native topics together for archiving, without deleting the original channel chat", async () => {
  const user = userEvent.setup();
  render(<App />);
  await screen.findByText("Native answer");
  const overview = await openOverview();
  const cats = await overview.findByRole("button", { name: "Cat topic prompt" });
  const catRow = cats.closest("li")!;
  await user.click(within(catRow).getByRole("button", { name: "Topic actions for Cat topic prompt" }));
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(["Pin", "Archive"]);
  await user.keyboard("{Escape}");
  const nativeSelection = overview.getByRole("button", { name: "Select: Native topic" });
  await user.click(nativeSelection);
  expect(nativeSelection).toHaveAttribute("aria-pressed", "true");
  await user.click(cats);
  expect(within(catRow).getByRole("button", { name: "Select: Cat topic prompt" })).toHaveAttribute("aria-pressed", "true");
  const batch = within(screen.getByTestId("mission-control-batch-bar"));
  expect(batch.getByRole("button", { name: "Archive" })).toBeEnabled();
  expect(batch.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
});

it("reattaches an inactive channel by alias and reconciles its missed history under the canonical key", async () => {
  render(<App />);
  await screen.findByText("Native answer");
  act(() => TestSocket.current.open());
  await openChannel("Cat topic prompt");
  await screen.findByText("Cat topic answer");
  post({ event: "goal_status", chat_id: CATS.id, status: "running", started_at: Date.now() / 1000 });
  await screen.findByRole("button", { name: "Stop response" });
  await openChannel("Dog topic prompt");
  await screen.findByText("Dog topic answer");

  const disconnected = TestSocket.current;
  act(() => disconnected.close());
  recorded.get(CATS.key)!.push(...channelTurn(CATS.id, "during-outage", "Outage prompt", "Outage answer"));
  const readsBeforeReconnect = historyReads.length;
  await waitFor(() => expect(TestSocket.current).not.toBe(disconnected));
  act(() => TestSocket.current.open());
  expect(TestSocket.current.sent).toContainEqual({ type: "attach", chat_id: CATS.id });
  await waitFor(() => expect(historyReads.slice(readsBeforeReconnect)).toContain(CATS.key));
  expect(thread().getByText("Dog topic answer")).toBeInTheDocument();
  await openChannel("Cat topic prompt");
  expect(await thread().findByText("Outage answer")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
});

it("avoids attaching sliced keys on channel deep links, accepts 6-char handles, skips file-preview probes, and reconciles live tool activity without duplicates", async () => {
  expect(normalizeSessionHandle({ id: "handle_00000000000000000000000000000001", name: "banana" }, true)).toEqual({
    id: "handle_00000000000000000000000000000001",
    name: "banana",
  });
  expect(normalizeSessionHandle({ id: "handle_00000000000000000000000000000001", name: "abc" }, true)).toBeNull();

  // Live tool_hint + answer from a WebUI turn must not duplicate when canonical channel history reloads.
  const transcript = new ThreadTranscript();
  let seq = 0;
  const projectLive = (event: ThreadProjectionEvent) => transcript.project(event, { createId: () => `live-${++seq}`, now: seq });
  projectLive({ chat_id: CATS.id, event: "user_message", starts_turn: true, text: "Check README", turn_id: "web-tool", turn_seq: 0, input_id: "user:web-tool" });
  projectLive({
    chat_id: CATS.id, event: "message", kind: "tool_hint", text: "", turn_id: "web-tool", turn_seq: 1,
    tool_events: [{ name: "read_file", call_id: "call-1", phase: "end" }],
  });
  projectLive({ chat_id: CATS.id, event: "delta", text: "Checked README.", turn_id: "web-tool", turn_seq: 2 });
  projectLive({ chat_id: CATS.id, event: "stream_end", text: "Checked README.", turn_id: "web-tool", turn_seq: 3 });
  projectLive({ chat_id: CATS.id, event: "turn_end", turn_id: "web-tool", turn_seq: 4 });

  const read = transcript.begin("latest");
  const canonicalEvents: ThreadProjectionEvent[] = [
    { chat_id: CATS.id, event: "user_message", starts_turn: true, text: "Check README", input_id: "user:web-tool", turn_id: "web-tool", turn_phase: "user", projection_id: "canonical:0" },
    {
      chat_id: CATS.id, event: "message", kind: "tool_hint", text: "", turn_id: "web-tool", turn_phase: "activity",
      tool_events: [{ name: "read_file", call_id: "call-1", phase: "end" }], projection_id: "canonical:1",
    },
    { chat_id: CATS.id, event: "message", text: "Checked README.", response_input_ids: ["user:web-tool"], turn_id: "web-tool", turn_phase: "answer", projection_id: "canonical:3" },
  ];
  expect(transcript.accept({
    schemaVersion: 3, sessionKey: CATS.key, projection: "events", events: canonicalEvents,
    completed_turn_ids: ["web-tool"], has_pending_tool_calls: false,
  }, read)).toBe(true);
  expect(transcript.messages.filter((row) => row.kind === "trace")).toHaveLength(1);
  expect(transcript.messages.filter((row) => row.role === "assistant" && !row.kind)).toHaveLength(1);

  // Deep-linking to a channel key before /api/sessions resolves must not attach a sliced key, nor probe file-preview.
  const requestedUrls: string[] = [];
  let releaseSessions!: () => void;
  const sessionsGate = new Promise<void>((resolve) => { releaseSessions = resolve; });
  recorded.set(CATS.key, channelTurn(CATS.id, "cats-file", "Inspect README.md", "See `src/app.ts` for details."));
  const origFetch = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.split("?")[0] === "/api/sessions") await sessionsGate;
    return origFetch(input, init);
  }));
  window.history.replaceState(null, "", `/#/chat/${encodeURIComponent(CATS.key)}`);
  render(<App />);
  await waitFor(() => expect(requestedUrls.some((url) => url.startsWith("/api/sessions"))).toBe(true));
  act(() => TestSocket.current.open());
  expect(TestSocket.current.sent.filter((frame) => frame.type === "attach")).toEqual([]);
  releaseSessions();
  await screen.findByText(/See/);
  await waitFor(() => expect(TestSocket.current.sent).toContainEqual({ type: "attach", chat_id: CATS.id }));
  const attachedIds = new Set(TestSocket.current.sent.filter((frame) => frame.type === "attach").map((frame) => frame.chat_id));
  expect(attachedIds).toEqual(new Set([CATS.id]));
  expect(requestedUrls.some((url) => url.includes("/file-preview"))).toBe(false);
});

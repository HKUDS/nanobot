import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/App";
import { LazyThreadShell } from "@/components/thread/lazy-thread-shell";
import { preloadThreadShellSubtrees } from "@/components/thread/ThreadShell";
import type { InboundEvent, Outbound } from "@/lib/types";
import { canonicalThreadPayload } from "./thread-test-payload";

vi.mock("@/lib/bootstrap", async (original) => ({
  ...await original<typeof import("@/lib/bootstrap")>(),
  fetchBootstrap: async () => ({ token: "test", api_token: "test", ws_path: "/" }),
  deriveWsUrl: () => "ws://test",
}));

// Keep creation frames in flight until the test supplies the matching gateway reply.
class Socket {
  static current: Socket;
  readyState = 0;
  frames: Outbound[] = [];
  onopen?: () => void;
  onmessage?: (event: MessageEvent) => void;
  constructor() { Socket.current = this; }
  send(data: string) {
    const frame = JSON.parse(data) as Outbound;
    this.frames.push(frame);
    if (frame.type === "webui_request" && frame.action === "sidebar.update") queueMicrotask(() => this.receive({
      event: "webui_response", request_id: frame.request_id, ok: true, result: frame.payload.state,
    }));
  }
  close() { this.readyState = 3; }
  receive(event: InboundEvent) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) })); }
}

const projectScope = { project_path: "/projects/notes", project_name: "notes", access_mode: "restricted", restrict_to_workspace: true };
const regularRoute = "#/chat/websocket%3Aregular";
const createdId = "00000000-0000-4000-8000-000000000001";
async function open(route: string) {
  window.history.replaceState(null, "", `/${route}`);
  render(<App />);
  await screen.findByTestId("workspace-top-bar");
  const socket = Socket.current;
  act(() => { socket.readyState = 1; socket.onopen?.(); });
  return socket;
}
async function creationRequest(socket: Socket, type: "new_chat" | "new_temporary_chat" | "fork_chat") {
  return waitFor(() => {
    const frame = socket.frames.find(frame => frame.type === type);
    if (!frame || !("request_id" in frame) || !frame.request_id) throw new Error(`Waiting for ${type}`);
    return frame.request_id;
  });
}

describe("creation feedback before the gateway assigns a topic", () => {
  beforeAll(async () => {
    await Promise.all([
      LazyThreadShell.preload(),
      preloadThreadShellSubtrees(),
    ]);
  });
  beforeEach(() => {
    localStorage.clear(); sessionStorage.clear();
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const path = String(url).split("?")[0];
      if (path === "/api/workspaces") return Response.json({ default_scope: { ...projectScope, project_path: "/default", project_name: "default" }, controls: { can_change_project: true } });
      if (path === "/api/sessions") return Response.json({ sessions: [{ key: "websocket:regular", title: "Regular topic", workspace_scope: projectScope }] });
      if (path === "/api/webui/sidebar-state") return Response.json({});
      if (path.endsWith("/webui-thread")) return Response.json(canonicalThreadPayload({ schemaVersion: 3,
        messages: path.includes("regular") ? [
          { id: "q", createdAt: 1, role: "user", content: "Prior question" },
          { id: "a", createdAt: 2, role: "assistant", content: "Prior answer" },
        ] : [],
      }));
      return new Response(null, { status: 404 });
    }));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it.each([false, true])("shows the submitted prompt before attachment and sends once to the assigned ID (temporary=%s)", async temporary => {
    const socket = await open("#/new");
    if (temporary) fireEvent.click(await screen.findByRole("button", { name: "Temporary chat" }));
    const input = await screen.findByLabelText("Message input");
    fireEvent.change(input, { target: { value: "Show this immediately" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const request_id = await creationRequest(socket, temporary ? "new_temporary_chat" : "new_chat");
    const thread = within(screen.getByTestId("thread-message-region"));
    const prompt = thread.getByText("Show this immediately");
    expect(prompt).toBeVisible();
    expect(thread.getByRole("status", { name: /^Thinking\b/ })).toBeVisible();
    expect(screen.queryByText("Opening a new topic")).not.toBeInTheDocument();
    expect(input).toHaveValue("");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(window.location.hash).toBe("#/new");
    expect(socket.frames.filter(f => f.type === "message")).toEqual([]);
    await act(async () => socket.receive({ event: "attached", request_id, chat_id: createdId, temporary }));
    await waitFor(() => expect(socket.frames.filter(f => f.type === "message")).toEqual([
      expect.objectContaining({ chat_id: createdId, content: "Show this immediately" }),
    ]));
    // Attaching must not replay the bubble's entrance animation.
    expect(within(screen.getByTestId("thread-message-region")).getByText("Show this immediately")).toBe(prompt);
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  });

  it.each([false, true])("keeps the draft and does not redirect or send a late first message after leaving (temporary=%s)", async temporary => {
    const socket = await open("#/new");
    if (temporary) fireEvent.click(await screen.findByRole("button", { name: "Temporary chat" }));
    const input = await screen.findByLabelText("Message input");
    fireEvent.change(input, { target: { value: "Saved for retry" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const request_id = await creationRequest(socket, temporary ? "new_temporary_chat" : "new_chat");
    fireEvent.click(screen.getByTestId("topbar-overview-button"));
    const overview = await screen.findByTestId("mission-control-view");
    fireEvent.click((await within(overview).findByText("Regular topic")).closest("button")!);
    await waitFor(() => expect(window.location.hash).toBe(regularRoute));
    await act(async () => socket.receive({ event: "attached", request_id, chat_id: createdId, temporary }));
    expect(window.location.hash).toBe(regularRoute);
    expect(socket.frames.filter(f => f.type === "message")).toEqual([]);
    fireEvent.click(screen.getByTestId("topbar-new-chat-button"));
    if (temporary) fireEvent.click(await screen.findByRole("button", { name: "Temporary chat" }));
    expect(await screen.findByLabelText("Message input")).toHaveValue("Saved for retry");
  });

  it("restores the editable first draft on rejection and cancellation without resubmitting", async () => {
    const socket = await open("#/new");
    const input = await screen.findByLabelText("Message input");
    fireEvent.change(input, { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const request_id = await creationRequest(socket, "new_chat");
    await act(async () => socket.receive({ event: "error", request_id, detail: "creation rejected" }));
    expect(await screen.findByText("creation rejected")).toBeVisible();
    expect(input).toBeEnabled();
    expect(input).toHaveValue("Keep this draft");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Cancel" })); });
    expect(input).toBeEnabled();
    expect(input).toHaveValue("Keep this draft");
    expect(socket.frames.filter(f => f.type === "new_chat")).toHaveLength(2);
    expect(window.location.hash).toBe("#/new");
  });

  it.each(["Add pane", "New chat from here"])("opens the gateway-assigned topic after %s on its originating view", async label => {
    const socket = await open(regularRoute);
    fireEvent.click(await screen.findByRole("button", { name: label }));
    const request_id = await creationRequest(socket, label === "Add pane" ? "new_chat" : "fork_chat");
    await act(async () => socket.receive({ event: "attached", request_id, chat_id: createdId }));
    await waitFor(() => expect(window.location.hash).toBe(`#/chat/websocket%3A${createdId}`));
    if (label === "Add pane") {
      expect(socket.frames).toContainEqual({ type: "new_chat", request_id, workspace_scope: projectScope });
      expect(screen.getByTestId("pane-grid").children).toHaveLength(2);
      const composer = within(screen.getByTestId("active-pane-composer"));
      expect(await composer.findByRole("button", { name: "Workspace access mode: Workspace only" })).toBeVisible();
      expect(composer.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
    }
  });

  it.each(["Add pane", "New chat from here"])("shows pending and retryable failure for %s, without navigating on a later reply", async label => {
    const socket = await open(regularRoute);
    const type = label === "Add pane" ? "new_chat" : "fork_chat";
    const start = async () => fireEvent.click(await screen.findByRole("button", { name: label }));
    await start();
    const request_id = await creationRequest(socket, type);
    expect(screen.getAllByRole("status").some(node => node.textContent === label)).toBe(true);
    expect(window.location.hash).toBe(regularRoute);
    await act(async () => socket.receive({ event: "error", request_id, detail: "gateway rejected operation" }));
    expect(await screen.findByText("gateway rejected operation")).toBeVisible();
    socket.frames = [];
    await start();
    const retry = await creationRequest(socket, type);
    fireEvent.click(screen.getByTestId("topbar-new-chat-button"));
    await waitFor(() => expect(window.location.hash).toBe("#/new"));
    await act(async () => socket.receive({ event: "attached", chat_id: createdId, request_id: retry }));
    expect(window.location.hash).toBe("#/new");
    expect(await screen.findByLabelText("Message input")).toBeVisible();
    if (label === "Add pane") expect(socket.frames).toContainEqual(expect.objectContaining({
      type: "webui_request", action: "sidebar.update", payload: { state: expect.objectContaining({
        workbench: expect.objectContaining({ tabs: expect.objectContaining({
          "tab:websocket:regular": expect.objectContaining({ paneKeys: ["websocket:regular", `websocket:${createdId}`] }),
        }) }),
      }) },
    }));
  });
});

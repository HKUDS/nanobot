import type { GatewayEvents, GatewaySocket } from "../../../packages/client-core/gateway-connection";
import type { RuntimeCapabilities, RuntimeSurface } from "./types";

export interface RuntimeHost {
  surface: RuntimeSurface;
  capabilities: RuntimeCapabilities;
  restartEngine?: () => Promise<void>;
  openLogs?: () => Promise<void>;
  exportDiagnostics?: () => Promise<string>;
}

interface HostRuntimeInfo {
  surface: "native";
  app_version: string;
  engine_status: "starting" | "ready" | "restarting" | "stopped" | "crashed";
  data_dir: string;
  logs_dir: string;
  config_path: string;
  workspace_path: string;
  python: string;
  api_base?: string;
  engine_transport?: "unix_socket";
}

interface NanobotHostApi {
  getRuntimeInfo?(): Promise<HostRuntimeInfo>;
  restartEngine?(): Promise<void>;
  openLogs?(): Promise<void>;
  exportDiagnostics?(): Promise<string>;
  openSocket?(url: string): Promise<string>;
  sendSocket?(id: string, data: string): Promise<void>;
  closeSocket?(id: string): Promise<void>;
  onSocketEvent?(
    listener: (event: HostSocketEvent) => void,
  ): () => void;
  onRuntimeStatus?(
    listener: (status: HostRuntimeInfo["engine_status"]) => void,
  ): () => void;
}

type HostSocketEvent =
  | { id: string; type: "open" }
  | { data: string; id: string; type: "message" }
  | { id: string; message: string; type: "error" }
  | { code?: number; id: string; reason?: string; type: "close" };

type HostSocketBridge = Required<Pick<
  NanobotHostApi,
  "closeSocket" | "onSocketEvent" | "openSocket" | "sendSocket"
>>;

declare global {
  interface Window {
    nanobotHost?: NanobotHostApi;
    chrome?: { webview?: { postMessage(message: { nanobotDocument: string }): void } };
    webkit?: { messageHandlers?: {
      nanobotTitlebarDrag?: { postMessage(value: null): void };
      nanobotDocument?: { postMessage(ticket: string): Promise<boolean> };
    } };
  }
}

function getHostApi(): NanobotHostApi | null {
  if (typeof window === "undefined") return null;
  return window.nanobotHost ?? null;
}

export function toRuntimeSurface(surface: string | null | undefined): RuntimeSurface {
  return surface === "native" ? "native" : "browser";
}

export function createRuntimeHost(
  surface: RuntimeSurface,
  capabilities?: Partial<RuntimeCapabilities> | null,
): RuntimeHost {
  const api = getHostApi();
  const mergedCapabilities = {
    can_export_diagnostics: false,
    can_open_logs: false,
    can_restart_engine: false,
    ...(capabilities ?? {}),
  };
  return {
    surface,
    capabilities: mergedCapabilities,
    restartEngine: api?.restartEngine?.bind(api),
    openLogs: api?.openLogs?.bind(api),
    exportDiagnostics: api?.exportDiagnostics?.bind(api),
  };
}

export function getRuntimeHost(
  surface?: string | null,
  capabilities?: Partial<RuntimeCapabilities> | null,
): RuntimeHost {
  const runtimeSurface =
    surface == null ? (isNativeRuntime() ? "native" : "browser") : toRuntimeSurface(surface);
  return createRuntimeHost(runtimeSurface, capabilities);
}

export function isNativeRuntime(surface?: string | null): boolean {
  return getHostApi() !== null || toRuntimeSurface(surface) === "native";
}

/** A presentation hint for the local window, not the gateway's authentication policy. */
export function isManagedDesktopWindow(): boolean {
  if (typeof window === "undefined" || window.top !== window) return false;
  return getHostApi() !== null || window.navigator.userAgent.split(" ").some(token => token.startsWith("nanobot-window/"));
}

/** WebKit replies to the request. WebView2 owns the result, including failure UI. */
export function localDocumentOpener() {
  if (typeof window === "undefined" || window.top !== window) return;
  const handler = window.webkit?.messageHandlers?.nanobotDocument;
  if (handler) return (ticket: string) => handler.postMessage(ticket);
  const webview = window.chrome?.webview;
  if (webview && navigator.userAgent.split(" ").includes("nanobot-documents/1")) {
    return async (ticket: string) => {
      webview.postMessage({ nanobotDocument: ticket });
      return true;
    };
  }
}

export function openGatewaySocket(url: string, events: GatewayEvents, factory?: (url: string) => WebSocket): GatewaySocket {
  const api = !factory && getHostSocketBridge();
  if (api) return openNativeSocket(api, url, events);
  if (!factory && url.startsWith("nanobot-host://")) throw new Error("Host WebSocket bridge is not available");
  const socket = factory ? factory(url) : new WebSocket(url);
  socket.onopen = events.opened;
  socket.onmessage = event => { if (typeof event.data === "string") events.message(event.data); };
  socket.onerror = events.error;
  socket.onclose = event => events.closed(event?.code);
  return {
    get writable() { return socket.readyState === 1; },
    send: data => socket.send(data),
    close: () => socket.close(),
  };
}

function getHostSocketBridge(): HostSocketBridge | null {
  const api = getHostApi();
  const { closeSocket, onSocketEvent, openSocket, sendSocket } = api ?? {};
  if (
    !openSocket
    || !sendSocket
    || !closeSocket
    || !onSocketEvent
  ) {
    return null;
  }
  return {
    closeSocket: (id) => closeSocket.call(api, id),
    onSocketEvent: (listener) => onSocketEvent.call(api, listener),
    openSocket: (url) => openSocket.call(api, url),
    sendSocket: (id, data) => sendSocket.call(api, id, data),
  };
}

// While the ID is outstanding this listener also sees unrelated sockets.
const MAX_EARLY_EVENTS = 128;

function openNativeSocket(api: HostSocketBridge, url: string, events: GatewayEvents): GatewaySocket {
  let id: string | undefined;
  let closed = false;
  // The bridge can publish open and ready before openSocket resolves its ID.
  const early: HostSocketEvent[] = [];
  const release = (owned: string) => { void api.closeSocket(owned).catch(() => {}); };
  function receive(event: HostSocketEvent) {
    if (closed) return;
    if (id === undefined) {
      if (early.length < MAX_EARLY_EVENTS) early.push(event);
      else if (early.length === MAX_EARLY_EVENTS) {
        // A partial prefix is unsafe to replay. Defer until the listener is installed.
        early.push(event);
        queueMicrotask(fail);
      }
      return;
    }
    if (event.id !== id) return;
    switch (event.type) {
      case "open": events.opened(); break;
      case "message": events.message(event.data); break;
      case "error": events.error(); break;
      case "close":
        closed = true;
        unsubscribe();
        events.closed(event.code);
    }
  }
  const unsubscribe = api.onSocketEvent(receive);
  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    early.length = 0;
    if (id !== undefined) release(id);
  };
  function fail() {
    if (closed) return;
    close();
    events.error();
    events.closed();
  }
  try {
    void api.openSocket(url).then(owned => {
      if (closed) return release(owned);
      id = owned;
      if (early.length > MAX_EARLY_EVENTS) return fail();
      for (const event of early) receive(event);
      early.length = 0;
    }, fail);
  } catch (error) {
    close();
    throw error;
  }
  return {
    get writable() { return !closed && id !== undefined; },
    send(data) {
      if (closed || id === undefined) throw new Error("Host socket is not open");
      return api.sendSocket(id, data);
    },
    close,
  };
}

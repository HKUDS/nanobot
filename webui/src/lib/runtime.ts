import type { GatewayEvents, GatewaySocket } from "../../../packages/client-core/gateway-connection";
import type { RuntimeCapabilities, RuntimeSurface } from "./types";

interface RuntimeHost extends Pick<NanobotHostApi, "restartEngine" | "openLogs" | "exportDiagnostics"> {
  surface: RuntimeSurface;
  capabilities: RuntimeCapabilities;
}

interface NanobotHostApi extends Partial<HostSocketBridge> {
  restartEngine?(): Promise<void>;
  openLogs?(): Promise<void>;
  exportDiagnostics?(): Promise<string>;
}

interface HostSocketBridge {
  openSocket(url: string): Promise<string>;
  sendSocket(id: string, data: string): Promise<void>;
  closeSocket(id: string): Promise<void>;
  onSocketEvent(listener: (event: HostSocketEvent) => void): () => void;
}

type HostSocketEvent =
  | { id: string; type: "open" }
  | { data: string; id: string; type: "message" }
  | { id: string; message: string; type: "error" }
  | { code?: number; id: string; reason?: string; type: "close" };

export type DesktopWindowAction = "minimize" | "toggleMaximize" | "close";

export interface DesktopWindowControlsBridge {
  perform(action: DesktopWindowAction): void;
  syncTheme(theme: "light" | "dark"): void;
  syncLocale(locale: string): void;
  subscribeMaximized(listener: (maximized: boolean) => void): () => void;
}

type WebViewHostMessage =
  | { nanobotDocument: string }
  | { nanobotWindowControl: DesktopWindowAction | "queryState" }
  | { nanobotWindowTheme: "light" | "dark" }
  | { nanobotWindowLocale: string };

interface WebViewMessageEvent {
  data?: unknown;
}

declare global {
  interface Window {
    nanobotHost?: NanobotHostApi;
    chrome?: {
      webview?: {
        postMessage(message: WebViewHostMessage): void;
        addEventListener?(type: "message", listener: (event: WebViewMessageEvent) => void): void;
        removeEventListener?(type: "message", listener: (event: WebViewMessageEvent) => void): void;
      };
    };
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

function toRuntimeSurface(surface: string | null | undefined): RuntimeSurface {
  return surface === "native" ? "native" : "browser";
}

export function createRuntimeHost(
  surface: RuntimeSurface,
  capabilities?: Partial<RuntimeCapabilities> | null,
): RuntimeHost {
  const api = getHostApi();
  return {
    surface,
    capabilities: {
      can_export_diagnostics: false,
      can_open_logs: false,
      can_restart_engine: false,
      ...capabilities,
    },
    restartEngine: api?.restartEngine?.bind(api),
    openLogs: api?.openLogs?.bind(api),
    exportDiagnostics: api?.exportDiagnostics?.bind(api),
  };
}

export function getRuntimeHost(
  surface?: string | null,
  capabilities?: Partial<RuntimeCapabilities> | null,
): RuntimeHost {
  return createRuntimeHost(surface == null && isNativeRuntime() ? "native" : toRuntimeSurface(surface), capabilities);
}

export function isNativeRuntime(surface?: string | null): boolean {
  return getHostApi() !== null || surface === "native";
}

export function isManagedDesktopWindow(): boolean {
  if (typeof window === "undefined" || window.top !== window) return false;
  return getHostApi() !== null || window.navigator.userAgent.split(" ").some(token => token.startsWith("nanobot-window/"));
}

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

function readMaximizedWindowState(payload: unknown): boolean | null {
  let data = payload;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object") return null;
  const state = (data as { nanobotWindowState?: unknown }).nanobotWindowState;
  if (!state || typeof state !== "object") return null;
  const maximized = (state as { maximized?: unknown }).maximized;
  return typeof maximized === "boolean" ? maximized : null;
}

export function desktopWindowControls(): DesktopWindowControlsBridge | null {
  if (typeof window === "undefined" || window.top !== window) return null;
  const webview = window.chrome?.webview;
  if (!webview || !window.navigator.userAgent.split(" ").includes("nanobot-window-controls/1")) {
    return null;
  }
  return {
    perform(action) {
      webview.postMessage({ nanobotWindowControl: action });
    },
    syncTheme(theme) {
      webview.postMessage({ nanobotWindowTheme: theme });
    },
    syncLocale(locale) {
      if (locale) webview.postMessage({ nanobotWindowLocale: locale });
    },
    subscribeMaximized(listener) {
      const onMessage = (event: WebViewMessageEvent) => {
        const maximized = readMaximizedWindowState(event.data);
        if (maximized !== null) listener(maximized);
      };
      webview.addEventListener?.("message", onMessage);
      webview.postMessage({ nanobotWindowControl: "queryState" });
      return () => {
        webview.removeEventListener?.("message", onMessage);
      };
    },
  };
}

export function openGatewaySocket(url: string, events: GatewayEvents, factory?: (url: string) => WebSocket): GatewaySocket {
  if (!factory) {
    const api = getHostApi();
    if (hasSocketBridge(api)) return openNativeSocket(api, url, events);
    if (url.startsWith("nanobot-host://")) throw new Error("Host WebSocket bridge is not available");
  }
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

function hasSocketBridge(api: NanobotHostApi | null): api is HostSocketBridge {
  return !!(api?.openSocket && api.sendSocket && api.closeSocket && api.onSocketEvent);
}

const MAX_EARLY_EVENTS = 128;

function openNativeSocket(api: HostSocketBridge, url: string, events: GatewayEvents): GatewaySocket {
  let id: string | undefined;
  let closed = false;
  // The native bridge can emit open and ready before openSocket resolves the socket ID.
  const early: HostSocketEvent[] = [];
  const release = (owned: string) => { void api.closeSocket(owned).catch(() => {}); };
  function receive(event: HostSocketEvent) {
    if (closed) return;
    if (id === undefined) {
      if (early.length > MAX_EARLY_EVENTS) return;
      early.push(event);
      if (early.length > MAX_EARLY_EVENTS) queueMicrotask(fail);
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

import type { GatewayEvents, GatewaySocket } from "../../../packages/client-core/gateway-connection";
import type { RuntimeCapabilities, RuntimeSurface } from "./types";
interface RuntimeHost extends Pick<NanobotHostApi, "restartEngine" | "openLogs" | "exportDiagnostics"> {
  surface: RuntimeSurface; capabilities: RuntimeCapabilities;
}
interface NanobotHostApi extends Partial<HostSocketBridge> {
  restartEngine?(): Promise<void>; openLogs?(): Promise<void>; exportDiagnostics?(): Promise<string>;
}
interface HostSocketBridge {
  openSocket(url: string): Promise<string>; sendSocket(id: string, data: string): Promise<void>;
  closeSocket(id: string): Promise<void>; onSocketEvent(listener: (event: HostSocketEvent) => void): () => void;
}
type HostSocketEvent = { id: string; type: "open" } | { data: string; id: string; type: "message" }
  | { id: string; message: string; type: "error" } | { code?: number; id: string; reason?: string; type: "close" };
declare global {
  interface Window {
    nanobotHost?: NanobotHostApi;
    chrome?: { webview?: { postMessage(message: { nanobotDocument: string }): void } };
    webkit?: { messageHandlers?: { nanobotTitlebarDrag?: { postMessage(value: null): void }; nanobotDocument?: { postMessage(ticket: string): Promise<boolean> } } };
  }
}
const getHostApi = (): NanobotHostApi | null => (typeof window === "undefined" ? null : window.nanobotHost ?? null);
const toRuntimeSurface = (surface: string | null | undefined): RuntimeSurface => (surface === "native" ? "native" : "browser");
const hasSocketBridge = (api: NanobotHostApi | null): api is HostSocketBridge =>
  !!(api?.openSocket && api.sendSocket && api.closeSocket && api.onSocketEvent);
export function createRuntimeHost(surface: RuntimeSurface, capabilities?: Partial<RuntimeCapabilities> | null): RuntimeHost {
  const api = getHostApi();
  return {
    surface,
    capabilities: { can_export_diagnostics: false, can_open_logs: false, can_restart_engine: false, ...capabilities },
    restartEngine: api?.restartEngine?.bind(api), openLogs: api?.openLogs?.bind(api),
    exportDiagnostics: api?.exportDiagnostics?.bind(api)
  };
}
export const getRuntimeHost = (surface?: string | null, capabilities?: Partial<RuntimeCapabilities> | null): RuntimeHost =>
  createRuntimeHost(surface == null && isNativeRuntime() ? "native" : toRuntimeSurface(surface), capabilities);
export const isNativeRuntime = (surface?: string | null): boolean => getHostApi() !== null || surface === "native";
export const isManagedDesktopWindow = (): boolean => typeof window !== "undefined" && window.top === window
  && (getHostApi() !== null || window.navigator.userAgent.split(" ").some(t => t.startsWith("nanobot-window/")));
export function localDocumentOpener() {
  if (typeof window === "undefined" || window.top !== window) return;
  const handler = window.webkit?.messageHandlers?.nanobotDocument;
  if (handler) return (ticket: string) => handler.postMessage(ticket);
  const webview = window.chrome?.webview;
  if (webview && navigator.userAgent.split(" ").includes("nanobot-documents/1")) {
    return async (ticket: string) => { webview.postMessage({ nanobotDocument: ticket }); return true; };
  }
}
export function openGatewaySocket(url: string, events: GatewayEvents, factory?: (url: string) => WebSocket): GatewaySocket {
  if (!factory) {
    const api = getHostApi();
    if (hasSocketBridge(api)) return openNativeSocket(api, url, events);
    if (url.startsWith("nanobot-host://")) throw new Error("Host WebSocket bridge is not available");
  }
  const socket = factory ? factory(url) : new WebSocket(url);
  socket.onopen = events.opened;
  socket.onmessage = e => { if (typeof e.data === "string") events.message(e.data); };
  socket.onerror = events.error;
  socket.onclose = e => events.closed(e?.code);
  return { get writable() { return socket.readyState === 1; }, send: data => socket.send(data), close: () => socket.close() };
}
const MAX_EARLY_EVENTS = 128;
function openNativeSocket(api: HostSocketBridge, url: string, events: GatewayEvents): GatewaySocket {
  let id: string | undefined, closed = false;
  // The native bridge can emit open and ready before openSocket resolves the socket ID.
  const early: HostSocketEvent[] = [];
  const release = (owned: string) => { void api.closeSocket(owned).catch(() => {}); };
  const receive = (event: HostSocketEvent) => {
    if (closed) return;
    if (id === undefined) {
      if (early.length > MAX_EARLY_EVENTS) return;
      early.push(event);
      if (early.length > MAX_EARLY_EVENTS) queueMicrotask(fail);
      return;
    }
    if (event.id !== id) return;
    if (event.type === "open") events.opened();
    else if (event.type === "message") events.message(event.data);
    else if (event.type === "error") events.error();
    else { closed = true; unsubscribe(); events.closed(event.code); }
  };
  const unsubscribe = api.onSocketEvent(receive);
  const close = () => {
    if (closed) return;
    closed = true; unsubscribe(); early.length = 0;
    if (id !== undefined) release(id);
  };
  const fail = () => { if (!closed) { close(); events.error(); events.closed(); } };
  try {
    void api.openSocket(url).then(owned => {
      if (closed) return release(owned);
      id = owned;
      if (early.length > MAX_EARLY_EVENTS) return fail();
      for (const event of early) receive(event);
      early.length = 0;
    }, fail);
  } catch (error) { close(); throw error; }
  return {
    get writable() { return !closed && id !== undefined; },
    send(data) {
      if (closed || id === undefined) throw new Error("Host socket is not open");
      return api.sendSocket(id, data);
    },
    close,
  };
}

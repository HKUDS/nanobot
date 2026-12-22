/**
 * Isolated document wrapper and one-shot per-document MessageChannel bridge for
 * Agent Plugin WebUI views.
 *
 * Exposes COM/WIT-style capability lookup (`window.nanobot.query("nanobot:webui/bridge@1")`)
 * alongside frozen v1 convenience bindings (`context`, `getContext`, `request`).
 *
 * Security invariants:
 * - Rendered inside `<iframe sandbox="allow-scripts" srcdoc=...>` (opaque `"null"` origin; no
 *   `allow-same-origin`, popups, top navigation, forms, or modals).
 * - Strict Content-Security-Policy blocking all external scripts, stylesheets, images, fonts,
 *   network requests (`connect-src 'none'`), workers, frames, forms, and base-URI overrides.
 * - One-shot bootstrap-initiated `MessageChannel`: the injected initial `<head>` bootstrap script
 *   transfers one `MessagePort` up to `window.parent` with a one-time cryptographic nonce. The host
 *   never pushes a capability port outward on `iframe.onLoad`; it binds at most once to the matching
 *   `WindowProxy` + nonce, revokes immediately on cross-document navigation (`pagehide` or any
 *   subsequent `load`), unmount, reload, revocation, or host switch, and only creates a new bridge
 *   when the host explicitly reloads the document.
 */

export const PLUGIN_VIEW_BRIDGE_INTERFACE = "nanobot:webui/bridge";
export const PLUGIN_VIEW_BRIDGE_WIRE_KEY = "nanobot:webui/bridge@1";
export const PLUGIN_VIEW_BRIDGE_VERSION = "1.0.0";
export const PLUGIN_VIEW_MAX_PENDING = 8;
export const PLUGIN_VIEW_MAX_PARAMS_BYTES = 32 * 1024;
export const PLUGIN_VIEW_DEFAULT_TIMEOUT_MS = 10_000;

export const PLUGIN_VIEW_METHOD_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

export const PLUGIN_VIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

export interface PluginViewClientContext {
  plugin: string;
  view: string;
  theme: "light" | "dark";
  locale: string;
}

export function createPluginViewNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function buildBridgeBootstrapScript(nonce: string, context: PluginViewClientContext): string {
  const initJson = safeInlineJson({
    interfaceId: PLUGIN_VIEW_BRIDGE_INTERFACE,
    wireKey: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
    version: PLUGIN_VIEW_BRIDGE_VERSION,
    nonce,
    maxPending: PLUGIN_VIEW_MAX_PENDING,
    timeoutMs: PLUGIN_VIEW_DEFAULT_TIMEOUT_MS + 2_000,
    context,
  });

  return `(function(){
"use strict";
const cfg = ${initJson};
const METHOD_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const IFACE_RE = /^([a-z][a-z0-9-]*:[a-z][a-z0-9-]*\\/[a-z][a-z0-9-]*)@(0|[1-9][0-9]*)(?:\\.(0|[1-9][0-9]*)(?:\\.(0|[1-9][0-9]*))?)?$/;
const frozenContext = Object.freeze({
  version: cfg.version,
  plugin: cfg.context.plugin,
  view: cfg.context.view,
  theme: cfg.context.theme,
  locale: cfg.context.locale
});
let port = null;
let revoked = false;
let nextId = 0;
const pending = new Map();

function makeBridgeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function failAll(code, message) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(makeBridgeError(code, message));
  }
  pending.clear();
}

function notifyFocus(ev) {
  if (revoked || port === null) return;
  if (!ev || ev.isTrusted !== true) return;
  if (ev.type !== "pointerdown" && navigator.userActivation && navigator.userActivation.isActive === false) return;
  try {
    port.postMessage({ type: "nanobot.webui.focus", interface: cfg.wireKey });
  } catch (_e) {}
}

function revokeLocal(notifyHost, message) {
  if (revoked) return;
  revoked = true;
  window.removeEventListener("pointerdown", notifyFocus, true);
  window.removeEventListener("focusin", notifyFocus, true);
  const activePort = port;
  port = null;
  if (activePort) {
    if (notifyHost) {
      try {
        activePort.postMessage({ type: "nanobot.webui.disconnect", interface: cfg.wireKey });
      } catch (_e) {}
    }
    try { activePort.onmessage = null; activePort.close(); } catch (_e) {}
  }
  failAll("bridge_revoked", message || "Plugin page bridge was revoked.");
}

function handlePortMessage(event) {
  const data = event && event.data;
  if (!data || typeof data !== "object" || data.interface !== cfg.wireKey) return;
  if (data.type === "nanobot.webui.revoke") {
    revokeLocal(false, "Plugin page bridge was revoked.");
    return;
  }
  if (data.type !== "nanobot.webui.response" || typeof data.id !== "number") return;
  const entry = pending.get(data.id);
  if (!entry) return;
  pending.delete(data.id);
  clearTimeout(entry.timer);
  if (data.ok === true) {
    entry.resolve(data.result);
  } else {
    const errObj = data.error && typeof data.error === "object" ? data.error : {};
    const code = typeof errObj.code === "string" ? errObj.code : "request_failed";
    const msg = typeof errObj.message === "string" ? errObj.message : "Plugin runtime request failed.";
    entry.reject(makeBridgeError(code, msg));
  }
}

try {
  const channel = new MessageChannel();
  port = channel.port1;
  port.onmessage = handlePortMessage;
  port.start();
  const connectNonce = cfg.nonce;
  cfg.nonce = "";
  window.parent.postMessage(
    {
      type: "nanobot.webui.connect",
      interface: cfg.wireKey,
      version: cfg.version,
      nonce: connectNonce
    },
    "*",
    [channel.port2]
  );
} catch (_err) {
  revokeLocal(false, "Could not connect to plugin host bridge.");
}

window.addEventListener("pointerdown", notifyFocus, { capture: true, passive: true });
window.addEventListener("focusin", notifyFocus, { capture: true });
window.addEventListener("pagehide", function() {
  revokeLocal(true, "Plugin page navigated away.");
});

function request(method, params) {
  if (revoked || port === null) {
    return Promise.reject(makeBridgeError("bridge_revoked", "Plugin page bridge was revoked."));
  }
  if (typeof method !== "string" || !METHOD_RE.test(method)) {
    return Promise.reject(makeBridgeError("invalid_method", "Invalid plugin request method name."));
  }
  const normalizedParams = params === undefined ? {} : params;
  if (typeof normalizedParams !== "object" || normalizedParams === null || Array.isArray(normalizedParams)) {
    return Promise.reject(makeBridgeError("invalid_params", "Request params must be a JSON object."));
  }
  if (pending.size >= cfg.maxPending) {
    return Promise.reject(makeBridgeError("queue_full", "Too many concurrent plugin requests."));
  }
  let serialized;
  try {
    serialized = JSON.stringify(normalizedParams);
  } catch (_err) {
    return Promise.reject(makeBridgeError("invalid_params", "Request params must be JSON-serializable."));
  }
  if (!serialized || serialized.length > ${PLUGIN_VIEW_MAX_PARAMS_BYTES}) {
    return Promise.reject(makeBridgeError("oversize_params", "Request params exceed size limit."));
  }
  const cleanParams = JSON.parse(serialized);
  const id = ++nextId;
  const frame = {
    type: "nanobot.webui.request",
    interface: cfg.wireKey,
    id: id,
    method: method,
    params: cleanParams
  };
  return new Promise(function(resolve, reject) {
    const timer = setTimeout(function() {
      if (!pending.has(id)) return;
      pending.delete(id);
      reject(makeBridgeError("request_timeout", "Plugin runtime request timed out."));
    }, cfg.timeoutMs);
    pending.set(id, { resolve: resolve, reject: reject, timer: timer });
    try {
      port.postMessage(frame);
    } catch (_err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(makeBridgeError("bridge_closed", "Plugin page bridge is closed."));
    }
  });
}

const getContext = function() { return Promise.resolve(frozenContext); };
const bridgeV1 = Object.freeze({
  interface: cfg.wireKey,
  version: cfg.version,
  context: frozenContext,
  getContext: getContext,
  request: request
});

function queryInterface(spec) {
  if (typeof spec !== "string") return null;
  const m = IFACE_RE.exec(spec);
  if (!m) return null;
  const id = m[1];
  const major = Number(m[2]);
  const minor = m[3] !== undefined ? Number(m[3]) : 0;
  const patch = m[4] !== undefined ? Number(m[4]) : 0;
  if (id === cfg.interfaceId && major === 1 && minor === 0 && patch === 0) {
    return bridgeV1;
  }
  return null;
}

const api = Object.freeze({
  version: cfg.version,
  interfaces: Object.freeze([cfg.interfaceId + "@" + cfg.version]),
  query: queryInterface,
  context: frozenContext,
  getContext: getContext,
  request: request
});
Object.defineProperty(window, "nanobot", {
  value: api,
  configurable: false,
  writable: false,
  enumerable: true
});
})();`;
}

export function buildIsolatedPluginSrcDoc(options: {
  html: string;
  nonce: string;
  context: PluginViewClientContext;
}): string {
  const headInjection =
    `<meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(PLUGIN_VIEW_CSP)}">`
    + `<script>${buildBridgeBootstrapScript(options.nonce, options.context)}</script>`;

  const raw = options.html;
  const headOpenMatch = /<head(?:\s[^>]*)?>/i.exec(raw);
  if (headOpenMatch && headOpenMatch.index !== undefined) {
    const insertAt = headOpenMatch.index + headOpenMatch[0].length;
    return `${raw.slice(0, insertAt)}${headInjection}${raw.slice(insertAt)}`;
  }

  const htmlOpenMatch = /<html(?:\s[^>]*)?>/i.exec(raw);
  if (htmlOpenMatch && htmlOpenMatch.index !== undefined) {
    const insertAt = htmlOpenMatch.index + htmlOpenMatch[0].length;
    return `${raw.slice(0, insertAt)}<head>${headInjection}</head>${raw.slice(insertAt)}`;
  }

  const doctypeMatch = /^(\s*<!doctype[^>]*>)/i.exec(raw);
  if (doctypeMatch) {
    const prefix = doctypeMatch[1];
    return `${prefix}<html><head>${headInjection}</head><body>${raw.slice(prefix.length)}</body></html>`;
  }

  return `<!doctype html><html><head>${headInjection}</head><body>${raw}</body></html>`;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const utf8Encoder = new TextEncoder();

export interface PluginViewTargetWindow {
  postMessage?: (message: unknown, targetOrigin: string, transfer?: Transferable[]) => void;
}

export interface PluginViewMessageEventTarget {
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

export interface PluginViewBridgeHostOptions {
  getCurrentWindow: () => PluginViewTargetWindow | null;
  nonce: string;
  dispatchRequest: (
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>;
  onFrameFocus?: () => void;
  eventTarget?: PluginViewMessageEventTarget;
  maxPending?: number;
  maxParamsBytes?: number;
  timeoutMs?: number;
}

export interface PluginViewBridgeHost {
  readonly bound: boolean;
  readonly revoked: boolean;
  notifyFrameLoad: () => void;
  revoke: () => void;
}

function isUsableMessagePort(value: unknown): value is MessagePort {
  return (
    typeof value === "object"
    && value !== null
    && typeof (value as MessagePort).postMessage === "function"
    && typeof (value as MessagePort).close === "function"
  );
}

export function createPluginViewBridgeHost(
  options: PluginViewBridgeHostOptions,
): PluginViewBridgeHost {
  const maxPending = options.maxPending ?? PLUGIN_VIEW_MAX_PENDING;
  const maxParamsBytes = options.maxParamsBytes ?? PLUGIN_VIEW_MAX_PARAMS_BYTES;
  const timeoutMs = options.timeoutMs ?? PLUGIN_VIEW_DEFAULT_TIMEOUT_MS;
  const eventTarget: PluginViewMessageEventTarget = options.eventTarget ?? window;

  const inflight = new Set<AbortController>();
  let activePort: MessagePort | null = null;
  let boundWindow: PluginViewTargetWindow | null = null;
  let isBound = false;
  let isRevoked = false;
  let loadCount = 0;
  let listening = true;

  const stopListening = () => {
    if (!listening) return;
    listening = false;
    eventTarget.removeEventListener("message", onConnectMessage);
  };

  const isSourceCurrent = (): boolean => (
    !isRevoked && isBound && boundWindow !== null && options.getCurrentWindow() === boundWindow
  );

  const revoke = () => {
    if (isRevoked) return;
    isRevoked = true;
    stopListening();
    const port = activePort;
    activePort = null;
    boundWindow = null;
    if (port) {
      try {
        port.postMessage({ type: "nanobot.webui.revoke", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY });
      } catch {
        // Ignore already-closed port.
      }
      port.onmessage = null;
      try {
        port.close();
      } catch {
        // Ignore close errors.
      }
    }
    for (const controller of inflight) {
      controller.abort(new Error("bridge_revoked"));
    }
    inflight.clear();
  };

  const sendResponse = (
    id: number,
    payload: { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } },
  ) => {
    if (!isSourceCurrent() || !activePort) return;
    try {
      activePort.postMessage({
        type: "nanobot.webui.response",
        interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
        id,
        ...payload,
      });
    } catch {
      // Frame already detached or unserializable value.
    }
  };

  const handlePortMessage = (event: MessageEvent<unknown>) => {
    if (!isSourceCurrent()) {
      revoke();
      return;
    }
    const raw = event.data;
    if (!isPlainJsonObject(raw) || raw.interface !== PLUGIN_VIEW_BRIDGE_WIRE_KEY) return;
    if (raw.type === "nanobot.webui.disconnect") {
      revoke();
      return;
    }
    if (raw.type === "nanobot.webui.focus") {
      options.onFrameFocus?.();
      return;
    }
    if (
      raw.type !== "nanobot.webui.request"
      || typeof raw.id !== "number"
      || !Number.isInteger(raw.id)
      || raw.id <= 0
    ) {
      return;
    }
    const reqId = raw.id;
    const method = raw.method;
    if (typeof method !== "string" || !PLUGIN_VIEW_METHOD_RE.test(method)) {
      sendResponse(reqId, {
        ok: false,
        error: { code: "invalid_method", message: "Invalid plugin request method name." },
      });
      return;
    }
    const params = raw.params;
    if (!isPlainJsonObject(params)) {
      sendResponse(reqId, {
        ok: false,
        error: { code: "invalid_params", message: "Request params must be a JSON object." },
      });
      return;
    }
    let encodedBytes: number;
    try {
      encodedBytes = utf8Encoder.encode(JSON.stringify(params)).byteLength;
    } catch {
      sendResponse(reqId, {
        ok: false,
        error: { code: "invalid_params", message: "Request params must be JSON-serializable." },
      });
      return;
    }
    if (encodedBytes > maxParamsBytes) {
      sendResponse(reqId, {
        ok: false,
        error: { code: "oversize_params", message: "Request params exceed size limit." },
      });
      return;
    }
    if (inflight.size >= maxPending) {
      sendResponse(reqId, {
        ok: false,
        error: { code: "queue_full", message: "Too many concurrent plugin requests." },
      });
      return;
    }

    const controller = new AbortController();
    inflight.add(controller);
    const timer = globalThis.setTimeout(() => {
      controller.abort(new Error("request_timeout"));
    }, timeoutMs);

    void options
      .dispatchRequest(method, params, controller.signal)
      .then((result) => {
        sendResponse(reqId, { ok: true, result });
      })
      .catch((err: unknown) => {
        if (!isSourceCurrent()) return;
        const timedOut = controller.signal.aborted && String(controller.signal.reason).includes("request_timeout");
        const code = timedOut
          ? "request_timeout"
          : typeof err === "object" && err !== null && "code" in err && typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : "request_failed";
        const message = timedOut
          ? "Plugin runtime request timed out."
          : err instanceof Error && err.message
            ? err.message
            : "Plugin runtime request failed.";
        sendResponse(reqId, { ok: false, error: { code, message } });
      })
      .finally(() => {
        globalThis.clearTimeout(timer);
        inflight.delete(controller);
      });
  };

  function onConnectMessage(event: MessageEvent<unknown>) {
    if (isRevoked || isBound) return;
    const currentWin = options.getCurrentWindow();
    if (!currentWin || event.source !== currentWin) return;
    const raw = event.data;
    if (!isPlainJsonObject(raw)) return;
    if (
      raw.type !== "nanobot.webui.connect"
      || raw.interface !== PLUGIN_VIEW_BRIDGE_WIRE_KEY
      || raw.nonce !== options.nonce
    ) {
      return;
    }
    const transferred = event.ports?.[0];
    if (!event.ports || event.ports.length !== 1 || !isUsableMessagePort(transferred)) {
      return;
    }
    isBound = true;
    boundWindow = currentWin;
    activePort = transferred;
    stopListening();
    activePort.onmessage = handlePortMessage;
    if (typeof activePort.start === "function") {
      activePort.start();
    }
  }

  eventTarget.addEventListener("message", onConnectMessage);

  return {
    get bound() {
      return isBound && !isRevoked;
    },
    get revoked() {
      return isRevoked;
    },
    notifyFrameLoad() {
      if (isRevoked) return;
      loadCount += 1;
      if (loadCount > 1) {
        revoke();
      }
    },
    revoke,
  };
}

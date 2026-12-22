import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentPluginDialog } from "@/components/settings/system/AgentPluginDialog";
import { PluginAppViewScreen } from "@/components/settings/system/PluginAppViewScreen";
import {
  PLUGIN_VIEW_BRIDGE_WIRE_KEY,
  PLUGIN_VIEW_CSP,
  buildIsolatedPluginSrcDoc,
  createPluginViewBridgeHost,
  type PluginViewMessageEventTarget,
  type PluginViewTargetWindow,
} from "@/lib/plugin-view-bridge";
import type { McpPresetInfo } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";
import { readShellRoute, writeShellRoute } from "@/shell-route";

function createFakeEventTarget() {
  const listeners = new Set<(event: MessageEvent<unknown>) => void>();
  const target: PluginViewMessageEventTarget = {
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };
  return {
    target,
    listenerCount: () => listeners.size,
    emit(event: { data: unknown; source: unknown; ports?: MessagePort[] }) {
      for (const listener of [...listeners]) {
        listener(event as unknown as MessageEvent<unknown>);
      }
    },
  };
}

function createConnectedChild(
  eventTarget: ReturnType<typeof createFakeEventTarget>,
  source: PluginViewTargetWindow,
  nonce: string,
) {
  const channel = new MessageChannel();
  const childPort = channel.port1;
  let revoked = false;
  let nextId = 0;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error & { code?: string }) => void }
  >();

  childPort.onmessage = (ev: MessageEvent<unknown>) => {
    const data = ev.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return;
    if (data.type === "nanobot.webui.revoke") {
      revoked = true;
      for (const entry of pending.values()) {
        const err = new Error("revoked") as Error & { code?: string };
        err.code = "bridge_revoked";
        entry.reject(err);
      }
      pending.clear();
      return;
    }
    if (data.type === "nanobot.webui.response" && typeof data.id === "number") {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      if (data.ok === true) {
        entry.resolve(data.result);
      } else {
        const errObj = (data.error as { code?: string; message?: string }) ?? {};
        const err = new Error(errObj.message ?? "failed") as Error & { code?: string };
        err.code = errObj.code ?? "request_failed";
        entry.reject(err);
      }
    }
  };
  childPort.start();

  eventTarget.emit({
    source,
    data: { type: "nanobot.webui.connect", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY, nonce },
    ports: [channel.port2],
  });

  return {
    get revoked() {
      return revoked;
    },
    disconnect() {
      childPort.postMessage({ type: "nanobot.webui.disconnect", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY });
    },
    sendRaw(frame: Record<string, unknown>, timeoutMs = 400): Promise<unknown> {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        if (revoked) {
          const err = new Error("revoked") as Error & { code?: string };
          err.code = "bridge_revoked";
          reject(err);
          return;
        }
        const timer = setTimeout(() => {
          pending.delete(id);
          const err = new Error("dropped") as Error & { code?: string };
          err.code = "dropped";
          reject(err);
        }, timeoutMs);
        pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        childPort.postMessage({ ...frame, id });
      });
    },
  };
}

describe("Plugin view isolation wrapper and MessageChannel bridge", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.location.hash = "";
  });

  it("injects strict CSP, child-initiated connect bootstrap, and safe script escaping without secrets", () => {
    const srcDoc = buildIsolatedPluginSrcDoc({
      html: "<!doctype html><html><head><title>Board</title></head><body><h1>Hi</h1></body></html>",
      nonce: "nonce-1234",
      context: {
        plugin: "mini-board",
        view: "board",
        theme: "dark",
        locale: "en</script><script>alert(1)</script>",
      },
    });

    expect(srcDoc).toContain(`http-equiv="Content-Security-Policy"`);
    expect(srcDoc).toContain(PLUGIN_VIEW_CSP.replaceAll('"', "&quot;"));
    expect(srcDoc).toContain("connect-src 'none'");
    expect(srcDoc).toContain("nanobot.webui.connect");
    expect(srcDoc).toContain("nanobot.webui.disconnect");
    expect(srcDoc).toContain('Object.defineProperty(window, "nanobot"');
    expect(srcDoc).not.toContain("</script><script>alert(1)</script>");
    expect(srcDoc).toContain("\\u003c/script\\u003e");
    expect(srcDoc).not.toContain("Bearer");
    expect(srcDoc).not.toContain("authorization_epoch");
  });

  it("accepts one-shot connect by matching source+nonce, revokes on navigation/disconnect, and enforces bounds", async () => {
    const frameWindow: PluginViewTargetWindow = {};
    const otherWindow: PluginViewTargetWindow = {};
    const currentWindowRef: { current: PluginViewTargetWindow | null } = { current: frameWindow };
    const eventTarget = createFakeEventTarget();
    const dispatched: Array<{ method: string; params: Record<string, unknown> }> = [];
    let pendingAbortSignal: AbortSignal | null = null;

    const host = createPluginViewBridgeHost({
      getCurrentWindow: () => currentWindowRef.current,
      nonce: "nonce-xyz",
      eventTarget: eventTarget.target,
      maxPending: 2,
      maxParamsBytes: 128,
      timeoutMs: 5_000,
      dispatchRequest: async (method, params, signal) => {
        dispatched.push({ method, params });
        if (method === "slow.wait") {
          pendingAbortSignal = signal;
          return await new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return { echoed: params };
      },
    });

    expect(host.bound).toBe(false);
    expect(eventTarget.listenerCount()).toBe(1);

    // 0. Wrong source or wrong nonce cannot bind the one-shot bridge.
    const spoofChannel1 = new MessageChannel();
    eventTarget.emit({
      source: otherWindow,
      data: { type: "nanobot.webui.connect", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY, nonce: "nonce-xyz" },
      ports: [spoofChannel1.port2],
    });
    const spoofChannel2 = new MessageChannel();
    eventTarget.emit({
      source: frameWindow,
      data: { type: "nanobot.webui.connect", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY, nonce: "wrong-nonce" },
      ports: [spoofChannel2.port2],
    });
    expect(host.bound).toBe(false);
    expect(eventTarget.listenerCount()).toBe(1);
    spoofChannel1.port1.close();
    spoofChannel2.port1.close();

    // 1. Legitimate initial srcdoc connects once; listener is immediately removed.
    const child = createConnectedChild(eventTarget, frameWindow, "nonce-xyz");
    expect(host.bound).toBe(true);
    expect(eventTarget.listenerCount()).toBe(0);

    // 1st frame onLoad (initial srcdoc) keeps the binding alive.
    host.notifyFrameLoad();
    expect(host.bound).toBe(true);
    expect(host.revoked).toBe(false);

    // Duplicate connect with the same nonce is ignored.
    const replayChannel = new MessageChannel();
    eventTarget.emit({
      source: frameWindow,
      data: { type: "nanobot.webui.connect", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY, nonce: "nonce-xyz" },
      ports: [replayChannel.port2],
    });
    replayChannel.port1.close();

    // Additive unknown frame fields (e.g. minor-version traceId) are tolerated cleanly.
    const okRes = await child.sendRaw({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      method: "cards.list",
      params: { limit: 5 },
      traceId: "future-v1.1-field",
    });
    expect(okRes).toEqual({ echoed: { limit: 5 } });
    expect(dispatched).toHaveLength(1);

    // 2. Malformed method, array params, and oversize params fail closed before dispatch.
    await expect(
      child.sendRaw({
        type: "nanobot.webui.request",
        interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
        method: "../tool.call",
        params: {},
      }),
    ).rejects.toMatchObject({ code: "invalid_method" });

    await expect(
      child.sendRaw({
        type: "nanobot.webui.request",
        interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
        method: "cards.create",
        params: ["not-an-object"] as unknown as Record<string, unknown>,
      }),
    ).rejects.toMatchObject({ code: "invalid_params" });

    await expect(
      child.sendRaw({
        type: "nanobot.webui.request",
        interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
        method: "cards.create",
        params: { huge: "x".repeat(200) },
      }),
    ).rejects.toMatchObject({ code: "oversize_params" });
    expect(dispatched).toHaveLength(1);

    // 3. Queue bound (maxPending = 2) and 2nd onLoad (cross-document navigation) revokes immediately.
    const slow1 = child.sendRaw({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      method: "slow.wait",
      params: { slot: 1 },
    });
    const slow2 = child.sendRaw({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      method: "slow.wait",
      params: { slot: 2 },
    });
    await waitFor(() => expect(dispatched).toHaveLength(3));

    await expect(
      child.sendRaw({
        type: "nanobot.webui.request",
        interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
        method: "cards.list",
        params: {},
      }),
    ).rejects.toMatchObject({ code: "queue_full" });

    // Cross-document navigation inside iframe fires a 2nd load event -> immediate revocation!
    host.notifyFrameLoad();
    expect(host.revoked).toBe(true);
    expect(host.bound).toBe(false);
    expect(pendingAbortSignal).not.toBeNull();
    expect(pendingAbortSignal!.aborted).toBe(true);
    await expect(slow1).rejects.toMatchObject({ code: "bridge_revoked" });
    await expect(slow2).rejects.toMatchObject({ code: "bridge_revoked" });

    // Stale call after revocation never reaches dispatchRequest.
    await expect(
      child.sendRaw(
        {
          type: "nanobot.webui.request",
          interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
          method: "cards.list",
          params: {},
        },
        80,
      ),
    ).rejects.toMatchObject({ code: "bridge_revoked" });
    expect(dispatched).toHaveLength(3);

    // 4. Explicit disconnect message (pagehide) also revokes a fresh host immediately.
    const eventTarget2 = createFakeEventTarget();
    const host2 = createPluginViewBridgeHost({
      getCurrentWindow: () => frameWindow,
      nonce: "nonce-pagehide",
      eventTarget: eventTarget2.target,
      dispatchRequest: async () => ({ ok: true }),
    });
    const child2 = createConnectedChild(eventTarget2, frameWindow, "nonce-pagehide");
    expect(host2.bound).toBe(true);
    child2.disconnect();
    await waitFor(() => expect(host2.revoked).toBe(true));
  });

  it("round-trips #/apps?plugin=...&view=... routes and rejects unsafe identifiers", () => {
    writeShellRoute({
      view: "apps",
      activeKey: null,
      settingsSection: "apps",
      pluginView: { plugin: "mini-board", view: "board_1" },
    });
    expect(window.location.hash).toBe("#/apps?plugin=mini-board&view=board_1");
    expect(readShellRoute()).toMatchObject({
      view: "apps",
      settingsSection: "apps",
      pluginView: { plugin: "mini-board", view: "board_1" },
    });

    window.location.hash = "#/apps?plugin=../escape&view=board";
    expect(readShellRoute().pluginView).toBeUndefined();
  });

  it("renders separate page authorization controls in AgentPluginDialog and sandboxed host screen", async () => {
    const plugin: McpPresetInfo = {
      name: "plugin-mini-board",
      display_name: "Mini Board",
      category: "Plugin",
      description: "Standalone board",
      docs_url: "",
      transport: "stdio",
      requires: "",
      permissions: [],
      plugin_skills: [],
      plugin_servers: [],
      plugin_fingerprint: "a".repeat(64),
      webui_views: [{ id: "board", title: "Task Board", authorized: false }],
      webui_authorized: false,
      webui_fingerprint_changed: true,
      note: "",
      install_supported: false,
      installed: true,
      configured: true,
      enabled: false,
      available: false,
      status: "disabled",
      required_fields: [],
      connection_summary: "",
      source: "agent-plugin",
    };

    const onAuthorizePages = vi.fn();
    const onAction = vi.fn();
    render(
      <AgentPluginDialog
        plugin={plugin}
        open
        actionKey={null}
        onOpenChange={() => {}}
        onAction={onAction}
        onAuthorizePages={onAuthorizePages}
      />,
    );

    expect(screen.getByTestId("plugin-package-fingerprint").textContent).toBe("aaaaaaaaaaaa");
    expect(screen.getByTestId("plugin-pages-changed")).toBeTruthy();
    fireEvent.click(screen.getByTestId("plugin-pages-auth-toggle"));
    expect(onAuthorizePages).toHaveBeenCalledWith("mini-board", true, {
      fingerprint: "a".repeat(64),
      views: ["board"],
      displayName: "Mini Board",
    });
    expect(onAction).not.toHaveBeenCalled();

    // Render PluginAppViewScreen against mocked fetch returning verified JSON HTML payload.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          plugin: "mini-board",
          display_name: "Mini Board",
          view: { id: "board", title: "Task Board" },
          fingerprint: "a".repeat(64),
          authorization_epoch: "epoch-secret-parent-only",
          html: "<!doctype html><html><body><h1>Board</h1></body></html>",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const fakeClient = {
      requestMutation: vi.fn().mockResolvedValue({ authorized: false }),
    } as unknown as Parameters<typeof ClientProvider>[0]["client"];
    const onBack = vi.fn();
    const onAuthChanged = vi.fn();

    render(
      <ClientProvider client={fakeClient} token="tok-test" allowUpdateFlow={false}>
        <PluginAppViewScreen
          plugin="mini-board"
          viewId="board"
          theme="light"
          onBackToApps={onBack}
          onAuthorizationChanged={onAuthChanged}
        />
      </ClientProvider>,
    );

    const frame = await screen.findByTestId("plugin-view-frame");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    // authorization_epoch stays strictly in the trusted parent and never enters iframe srcDoc.
    expect(frame.getAttribute("srcdoc") ?? "").not.toContain("epoch-secret-parent-only");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Simulate package change on reload -> 403 refreshes catalog state via onAuthorizationChanged.
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: "Plugin files changed.", code: "fingerprint_mismatch" }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    );
    fireEvent.click(screen.getByTestId("plugin-view-reload"));
    await screen.findByTestId("plugin-view-unavailable");
    expect(onAuthChanged).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("plugin-view-back"));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("never pushes capability ports on iframe onLoad and revokes on second load (cross-document navigation)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          plugin: "mini-board",
          display_name: "Mini Board",
          view: { id: "board", title: "Task Board" },
          fingerprint: "a".repeat(64),
          authorization_epoch: "epoch-1",
          html: "<!doctype html><html><head></head><body><h1>Board</h1></body></html>",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const fakeClient = {
      requestMutation: vi.fn().mockResolvedValue({ authorized: false }),
    } as unknown as Parameters<typeof ClientProvider>[0]["client"];

    render(
      <ClientProvider client={fakeClient} token="tok-test" allowUpdateFlow={false}>
        <PluginAppViewScreen
          plugin="mini-board"
          viewId="board"
          theme="light"
          onBackToApps={() => {}}
        />
      </ClientProvider>,
    );

    const frame = (await screen.findByTestId("plugin-view-frame")) as HTMLIFrameElement;
    const frameWindow = frame.contentWindow;
    expect(frameWindow).not.toBeNull();
    const postSpy = vi.spyOn(frameWindow!, "postMessage");
    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    const nonceMatch = /"nonce":"([0-9a-f]+)"/.exec(srcDoc);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1];

    // Connect once from the matching iframe WindowProxy + nonce.
    const ch = new MessageChannel();
    const responses: unknown[] = [];
    ch.port1.onmessage = (ev: MessageEvent<unknown>) => responses.push(ev.data);
    ch.port1.start();
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frameWindow,
        data: { type: "nanobot.webui.connect", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY, nonce },
        ports: [ch.port2],
      }),
    );

    // Valid request through bound port forwards parent-held authorizationEpoch to backend.
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, result: { pong: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    ch.port1.postMessage({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      id: 1,
      method: "board.ping",
      params: {},
    });
    await waitFor(() => expect(responses).toHaveLength(1));
    expect(responses[0]).toMatchObject({ type: "nanobot.webui.response", id: 1, ok: true });
    expect(postSpy).not.toHaveBeenCalled();
    const postCall = fetchSpy.mock.calls[1];
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
      method: "board.ping",
      params: {},
      authorizationEpoch: "epoch-1",
    });

    // Cross-document navigation inside the iframe fires another load event -> must revoke
    // immediately without ever pushing a capability port to the navigated document.
    fireEvent.load(frame);
    if (!responses.some((item) => (item as { type?: string })?.type === "nanobot.webui.revoke")) {
      fireEvent.load(frame);
    }
    expect(postSpy).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(responses.some((item) => (item as { type?: string })?.type === "nanobot.webui.revoke")).toBe(true),
    );
    // Requests after cross-document navigation never reach the backend.
    ch.port1.postMessage({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      id: 2,
      method: "board.ping",
      params: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    ch.port1.close();

    // Only an explicit host Reload establishes a fresh nonce + bridge + authorizationEpoch.
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          plugin: "mini-board",
          display_name: "Mini Board",
          view: { id: "board", title: "Task Board" },
          fingerprint: "a".repeat(64),
          authorization_epoch: "epoch-2",
          html: "<!doctype html><html><head></head><body><h1>Board v2</h1></body></html>",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    fireEvent.click(screen.getByTestId("plugin-view-reload"));
    const reloadedFrame = (await screen.findByTestId("plugin-view-frame")) as HTMLIFrameElement;
    const reloadedSrcDoc = reloadedFrame.getAttribute("srcdoc") ?? "";
    const nonce2Match = /"nonce":"([0-9a-f]+)"/.exec(reloadedSrcDoc);
    expect(nonce2Match).not.toBeNull();
    const nonce2 = nonce2Match![1];
    expect(nonce2).not.toBe(nonce);

    const ch2 = new MessageChannel();
    const responses2: unknown[] = [];
    ch2.port1.onmessage = (ev: MessageEvent<unknown>) => responses2.push(ev.data);
    ch2.port1.start();
    window.dispatchEvent(
      new MessageEvent("message", {
        source: reloadedFrame.contentWindow,
        data: { type: "nanobot.webui.connect", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY, nonce: nonce2 },
        ports: [ch2.port2],
      }),
    );
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, result: { pong: 2 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    ch2.port1.postMessage({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      id: 1,
      method: "board.ping",
      params: {},
    });
    await waitFor(() => expect(responses2).toHaveLength(1));
    expect(responses2[0]).toMatchObject({ type: "nanobot.webui.response", id: 1, ok: true });
    expect(JSON.parse(String(fetchSpy.mock.calls[3]?.[1]?.body))).toEqual({
      method: "board.ping",
      params: {},
      authorizationEpoch: "epoch-2",
    });
    ch2.port1.close();
  });

  it("exposes COM/WIT-style window.nanobot.query() returning null for unsupported interfaces or versions", () => {
    const srcDoc = buildIsolatedPluginSrcDoc({
      html: "<!doctype html><html><head></head><body></body></html>",
      nonce: "nonce-query-test",
      context: { plugin: "mini-board", view: "board", theme: "light", locale: "en" },
    });
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(srcDoc);
    expect(scriptMatch).not.toBeNull();

    const fakeWin: Record<string, unknown> = {
      parent: { postMessage: vi.fn() },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const runner = new Function("window", "navigator", scriptMatch![1]);
    runner(fakeWin, {});

    const api = fakeWin.nanobot as {
      version: string;
      interfaces: readonly string[];
      context: { plugin: string; view: string };
      query: (spec: string) => { interface: string; version: string; request: unknown } | null;
    };
    expect(api.version).toBe("1.0.0");
    expect(api.interfaces).toEqual(["nanobot:webui/bridge@1.0.0"]);
    expect(api.query("nanobot:webui/bridge@1")).not.toBeNull();
    expect(api.query("nanobot:webui/bridge@1.0")).not.toBeNull();
    expect(api.query("nanobot:webui/bridge@1.0.0")?.interface).toBe("nanobot:webui/bridge@1");
    expect(api.query("nanobot:webui/bridge@1.1.0")).toBeNull();
    expect(api.query("nanobot:webui/bridge@2")).toBeNull();
    expect(api.query("nanobot:webui/storage@1")).toBeNull();
    expect(api.query("not-a-valid-spec")).toBeNull();
  });
});

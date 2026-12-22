import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatPluginDock } from "@/components/plugins/ChatPluginDock";
import {
  INITIAL_PLUGIN_WINDOW_STATE,
  clampAllPluginWindows,
  computePluginRailLayout,
  estimateVerticalRailHeight,
  openOrFocusPluginWindow,
  pluginWindowKey,
  type AuthorizedPluginViewEntry,
} from "@/components/plugins/plugin-window-model";
import i18n from "@/i18n";
import { PLUGIN_VIEW_BRIDGE_WIRE_KEY } from "@/lib/plugin-view-bridge";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import type { McpPresetInfo, McpPresetsPayload } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";

function makePreset(overrides: Partial<McpPresetInfo> & { name: string; display_name: string }): McpPresetInfo {
  return {
    category: "Plugin",
    description: "Test plugin",
    docs_url: "",
    transport: "stdio",
    requires: "",
    permissions: [],
    plugin_skills: [],
    plugin_servers: [],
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
    ...overrides,
  };
}

function makeFakeClient() {
  return {
    status: "open",
    onStatus: () => () => {},
    requestMutation: vi.fn().mockResolvedValue({ authorized: false }),
  } as unknown as Parameters<typeof ClientProvider>[0]["client"];
}

function connectChildPort(frame: HTMLIFrameElement) {
  const frameWindow = frame.contentWindow;
  if (!frameWindow) throw new Error("Missing iframe contentWindow");
  const srcDoc = frame.getAttribute("srcdoc") ?? "";
  const nonceMatch = /"nonce":"([0-9a-f]+)"/.exec(srcDoc);
  if (!nonceMatch) throw new Error("Missing nonce in srcdoc");
  const nonce = nonceMatch[1];

  const ch = new MessageChannel();
  const messages: Array<Record<string, unknown>> = [];
  ch.port1.onmessage = (ev: MessageEvent<unknown>) => {
    if (ev.data && typeof ev.data === "object") {
      messages.push(ev.data as Record<string, unknown>);
    }
  };
  ch.port1.start();

  window.dispatchEvent(
    new MessageEvent("message", {
      source: frameWindow,
      data: { type: "nanobot.webui.connect", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY, nonce },
      ports: [ch.port2],
    }),
  );

  return {
    port: ch.port1,
    messages,
    isRevoked: () => messages.some((item) => item.type === "nanobot.webui.revoke"),
    close: () => ch.port1.close(),
  };
}

function docResponse(plugin: string, displayName: string, viewId: string, viewTitle: string, epoch: string) {
  return new Response(
    JSON.stringify({
      plugin,
      display_name: displayName,
      view: { id: viewId, title: viewTitle },
      fingerprint: "a".repeat(64),
      authorization_epoch: epoch,
      html: `<!doctype html><html><head></head><body><h1>${viewTitle}</h1></body></html>`,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("ChatPluginDock and independent floating plugin windows", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders nothing at all when there are no plugins", async () => {
    const client = makeFakeClient();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ presets: [], installed_count: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const { container } = render(
      <ClientProvider client={client} token="tok-empty" allowUpdateFlow={false}>
        <ChatPluginDock theme="light" visible />
      </ClientProvider>,
    );

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("chat-plugin-rail")).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-plugin-rail-handle")).not.toBeInTheDocument();
  });

  it("opens two independent windows simultaneously, focuses without iframe reload, drags within bounds, minimizes with state alive, and revokes on close", async () => {
    const client = makeFakeClient();
    const alphaPreset = makePreset({
      name: "plugin-alpha-board",
      display_name: "Alpha Board",
      plugin_fingerprint: "a".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "board", title: "Kanban", authorized: true }],
    });
    // Package whose own name begins with "plugin-" -> preset name is "plugin-plugin-beta-notes".
    const betaPreset = makePreset({
      name: "plugin-plugin-beta-notes",
      display_name: "Beta Notes",
      plugin_fingerprint: "b".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "notes", title: "Notes", authorized: true }],
    });

    const catalogPayload: McpPresetsPayload = {
      presets: [alphaPreset, betaPreset],
      installed_count: 2,
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/settings/mcp-presets")) {
        return new Response(JSON.stringify(catalogPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/webui/plugin-views/alpha-board/board")) {
        return docResponse("alpha-board", "Alpha Board", "board", "Kanban", "epoch-alpha-1");
      }
      if (url.endsWith("/api/webui/plugin-views/plugin-beta-notes/notes")) {
        return docResponse("plugin-beta-notes", "Beta Notes", "notes", "Notes", "epoch-beta-1");
      }
      if (url.endsWith("/api/webui/plugin-views/alpha-board/board/request")) {
        return new Response(JSON.stringify({ ok: true, result: { source: "alpha" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/webui/plugin-views/plugin-beta-notes/notes/request")) {
        return new Response(JSON.stringify({ ok: true, result: { source: "beta" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <ClientProvider client={client} token="tok-multi" allowUpdateFlow={false}>
        <ChatPluginDock theme="light" visible />
      </ClientProvider>,
    );

    const alphaBtn = await screen.findByTestId("rail-open-view:alpha-board:board");
    const betaBtn = screen.getByTestId("rail-open-view:plugin-beta-notes:notes");

    // Open both plugins independently.
    fireEvent.click(alphaBtn);
    const alphaFrame = (await screen.findByTestId("plugin-window-frame:alpha-board:board")) as HTMLIFrameElement;
    const alphaChild = connectChildPort(alphaFrame);

    fireEvent.click(betaBtn);
    const betaFrame = (await screen.findByTestId("plugin-window-frame:plugin-beta-notes:notes")) as HTMLIFrameElement;
    const betaChild = connectChildPort(betaFrame);

    const alphaWin = screen.getByTestId("plugin-floating-window:alpha-board:board");
    const betaWin = screen.getByTestId("plugin-floating-window:plugin-beta-notes:notes");
    expect(Number(betaWin.style.zIndex)).toBeGreaterThan(Number(alphaWin.style.zIndex));

    // Clicking already-open Alpha rail entry brings it to front WITHOUT reordering DOM or reloading iframe.
    const docFetchesBefore = fetchSpy.mock.calls.filter((call) => String(call[0]).includes("/api/webui/plugin-views/")).length;
    expect(docFetchesBefore).toBe(2);

    fireEvent.click(alphaBtn);
    expect(Number(alphaWin.style.zIndex)).toBeGreaterThan(Number(betaWin.style.zIndex));
    expect(screen.getByTestId("plugin-window-frame:alpha-board:board")).toBe(alphaFrame);
    expect(screen.getByTestId("plugin-window-frame:plugin-beta-notes:notes")).toBe(betaFrame);
    const docFetchesAfterFocus = fetchSpy.mock.calls.filter((call) => String(call[0]).includes("/api/webui/plugin-views/")).length;
    expect(docFetchesAfterFocus).toBe(2);

    // Drag Alpha title bar and verify viewport clamping keeps it within stage bounds.
    const alphaHeader = screen.getByTestId("plugin-window-header:alpha-board:board");
    const initialLeft = parseInt(alphaWin.style.left, 10);
    fireEvent.pointerDown(alphaHeader, { pointerId: 1, button: 0, pointerType: "mouse", clientX: 300, clientY: 100 });
    fireEvent.pointerMove(alphaHeader, { pointerId: 1, clientX: -5000, clientY: -5000 });
    fireEvent.pointerUp(alphaHeader, { pointerId: 1 });
    const clampedLeft = parseInt(alphaWin.style.left, 10);
    const clampedTop = parseInt(alphaWin.style.top, 10);
    expect(clampedLeft).toBeGreaterThanOrEqual(8);
    expect(clampedTop).toBeGreaterThanOrEqual(56);
    expect(clampedLeft).not.toBe(initialLeft);

    // Minimize Alpha -> keeps iframe mounted & bridge alive (no reload on restore).
    fireEvent.click(screen.getByTestId("plugin-window-minimize:alpha-board:board"));
    expect(alphaWin).toHaveAttribute("data-window-mode", "minimized");
    expect(alphaWin).toHaveAttribute("aria-hidden", "true");
    expect(alphaWin).toHaveAttribute("inert", "");
    expect(alphaChild.isRevoked()).toBe(false);
    expect(screen.getByTestId("plugin-window-frame:alpha-board:board")).toBe(alphaFrame);

    // Restore Alpha from rail -> same iframe element, zero extra document fetches!
    fireEvent.click(alphaBtn);
    expect(alphaWin).toHaveAttribute("data-window-mode", "open");
    expect(screen.getByTestId("plugin-window-frame:alpha-board:board")).toBe(alphaFrame);
    expect(fetchSpy.mock.calls.filter((call) => String(call[0]).includes("/api/webui/plugin-views/")).length).toBe(2);

    // Verify independent bridges route requests strictly to their own plugin/view/epoch without cross-window leakage.
    alphaChild.port.postMessage({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      id: 1,
      method: "cards.list",
      params: {},
    });
    betaChild.port.postMessage({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      id: 1,
      method: "notes.list",
      params: {},
    });
    await waitFor(() => expect(alphaChild.messages).toHaveLength(1));
    await waitFor(() => expect(betaChild.messages).toHaveLength(1));
    expect(alphaChild.messages[0]).toMatchObject({ ok: true, result: { source: "alpha" } });
    expect(betaChild.messages[0]).toMatchObject({ ok: true, result: { source: "beta" } });

    // Close Beta -> unmounts window & revokes Beta bridge while Alpha stays open and healthy.
    fireEvent.click(screen.getByTestId("plugin-window-close:plugin-beta-notes:notes"));
    expect(screen.queryByTestId("plugin-floating-window:plugin-beta-notes:notes")).not.toBeInTheDocument();
    await waitFor(() => expect(betaChild.isRevoked()).toBe(true));
    expect(alphaChild.isRevoked()).toBe(false);

    // Collapse rail into slim pull handle and expand back via click and swipe-left.
    fireEvent.click(screen.getByTestId("chat-plugin-rail-fold"));
    const handle = screen.getByTestId("chat-plugin-rail-handle");
    expect(screen.queryByTestId("chat-plugin-rail")).not.toBeInTheDocument();
    fireEvent.pointerDown(handle, { pointerId: 2, clientX: 300 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 260 });
    fireEvent.pointerUp(handle, { pointerId: 2 });
    expect(screen.getByTestId("chat-plugin-rail")).toBeInTheDocument();

    alphaChild.close();
    betaChild.close();
  });

  it("invalidates both open and minimized windows on revocation, package modification, and host connection switch", async () => {
    const clientA = makeFakeClient();
    const clientB = makeFakeClient();
    const alphaPreset = makePreset({
      name: "plugin-alpha",
      display_name: "Alpha",
      plugin_fingerprint: "1".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "main", title: "Alpha Main", authorized: true }],
    });
    const betaPreset = makePreset({
      name: "plugin-beta",
      display_name: "Beta",
      plugin_fingerprint: "2".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "main", title: "Beta Main", authorized: true }],
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/settings/mcp-presets")) {
        return new Response(JSON.stringify({ presets: [alphaPreset, betaPreset], installed_count: 2 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/webui/plugin-views/alpha/main")) {
        return docResponse("alpha", "Alpha", "main", "Alpha Main", "epoch-a");
      }
      if (url.endsWith("/api/webui/plugin-views/beta/main")) {
        return docResponse("beta", "Beta", "main", "Beta Main", "epoch-b");
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { rerender } = render(
      <ClientProvider client={clientA} token="tok-host-a" allowUpdateFlow={false}>
        <ChatPluginDock theme="light" visible />
      </ClientProvider>,
    );

    fireEvent.click(await screen.findByTestId("rail-open-view:alpha:main"));
    fireEvent.click(screen.getByTestId("rail-open-view:beta:main"));
    const alphaFrame = (await screen.findByTestId("plugin-window-frame:alpha:main")) as HTMLIFrameElement;
    const betaFrame = (await screen.findByTestId("plugin-window-frame:beta:main")) as HTMLIFrameElement;
    const alphaChild = connectChildPort(alphaFrame);
    const betaChild = connectChildPort(betaFrame);

    // Minimize Alpha so one window is minimized and the other is open.
    fireEvent.click(screen.getByTestId("plugin-window-minimize:alpha:main"));
    expect(screen.getByTestId("plugin-floating-window:alpha:main")).toHaveAttribute("data-window-mode", "minimized");

    // Push live catalog update: Alpha revoked + Beta package files changed.
    const catalogA = getToolsCatalog(clientA, "tok-host-a");
    act(() => {
      catalogA.setMcpPresets({
        presets: [
          {
            ...alphaPreset,
            webui_authorized: false,
            webui_views: [{ id: "main", title: "Alpha Main", authorized: false }],
          },
          {
            ...betaPreset,
            plugin_fingerprint: "9".repeat(64),
            webui_fingerprint_changed: true,
          },
        ],
        installed_count: 0,
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("plugin-floating-window:alpha:main")).not.toBeInTheDocument();
      expect(screen.queryByTestId("plugin-floating-window:beta:main")).not.toBeInTheDocument();
    });
    expect(alphaChild.isRevoked()).toBe(true);
    expect(betaChild.isRevoked()).toBe(true);
    alphaChild.close();
    betaChild.close();

    // Re-authorize Alpha, open it, then switch host connection (clientB + new token) -> immediately closes & revokes!
    act(() => {
      catalogA.setMcpPresets({ presets: [alphaPreset], installed_count: 1 });
    });
    fireEvent.click(await screen.findByTestId("rail-open-view:alpha:main"));
    const alphaFrame2 = (await screen.findByTestId("plugin-window-frame:alpha:main")) as HTMLIFrameElement;
    const alphaChild2 = connectChildPort(alphaFrame2);

    rerender(
      <ClientProvider client={clientB} token="tok-host-b" allowUpdateFlow={false}>
        <ChatPluginDock theme="light" visible />
      </ClientProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("plugin-floating-window:alpha:main")).not.toBeInTheDocument();
    });
    expect(alphaChild2.isRevoked()).toBe(true);
    alphaChild2.close();
  });

  it("shows runtime-only plugins as read-only Background services in the All/Search drawer without fake windows", async () => {
    const client = makeFakeClient();
    const presets: McpPresetInfo[] = [
      makePreset({
        name: "plugin-hindsight",
        display_name: "Hindsight",
        description: "Long-term memory recall service",
        runtime_service: {
          declared: true,
          authorized: true,
          running: true,
          fingerprint_changed: false,
          status: "running",
        },
      }),
      makePreset({
        name: "plugin-pending-worker",
        display_name: "Pending Worker",
        description: "Authorized background service waiting for restart",
        runtime_service: {
          declared: true,
          authorized: true,
          running: false,
          fingerprint_changed: false,
          status: "authorized",
        },
      }),
      makePreset({
        name: "plugin-off-worker",
        display_name: "Off Worker",
        description: "Disabled background service",
        runtime_service: {
          declared: true,
          authorized: false,
          running: false,
          fingerprint_changed: false,
          status: "disabled",
        },
      }),
    ];

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ presets, installed_count: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    render(
      <ClientProvider client={client} token="tok-bg" allowUpdateFlow={false}>
        <ChatPluginDock theme="light" visible />
      </ClientProvider>,
    );

    const allBtn = await screen.findByTestId("chat-plugin-rail-all");
    // No fake page shortcut buttons on the rail for runtime-only plugins.
    expect(screen.queryByTestId(/rail-open-view:/)).not.toBeInTheDocument();

    fireEvent.click(allBtn);
    const drawer = screen.getByTestId("chat-plugin-drawer");
    expect(within(drawer).queryByTestId("chat-plugin-drawer-windows")).not.toBeInTheDocument();
    expect(within(drawer).getByTestId("chat-plugin-drawer-services")).toBeVisible();
    expect(within(drawer).getByTestId("drawer-service-status:hindsight")).toHaveTextContent("Running");
    expect(within(drawer).getByTestId("drawer-service-status:pending-worker")).toHaveTextContent("Authorized, not running");
    expect(within(drawer).getByTestId("drawer-service-status:off-worker")).toHaveTextContent("Not enabled");

    // Search narrows background services cleanly.
    const search = within(drawer).getByTestId("chat-plugin-drawer-search");
    fireEvent.change(search, { target: { value: "hindsight" } });
    const hindsightRow = within(drawer).getByTestId("drawer-service:hindsight");
    expect(hindsightRow).toBeInTheDocument();
    expect(within(hindsightRow).getByText("Hindsight")).toBeVisible();
    expect(within(drawer).queryByTestId("drawer-service:pending-worker")).not.toBeInTheDocument();
    expect(within(drawer).queryByTestId("drawer-service:off-worker")).not.toBeInTheDocument();
    // Clicking never opens a fake floating window.
    expect(screen.queryByTestId(/plugin-floating-window:/)).not.toBeInTheDocument();
  });

  it("revokes bridge and marks window unavailable when backend rejects stale authorization without affecting sibling windows", async () => {
    const client = makeFakeClient();
    const alphaPreset = makePreset({
      name: "plugin-alpha",
      display_name: "Alpha",
      plugin_fingerprint: "a".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "main", title: "Alpha Main", authorized: true }],
    });
    const betaPreset = makePreset({
      name: "plugin-beta",
      display_name: "Beta",
      plugin_fingerprint: "b".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "main", title: "Beta Main", authorized: true }],
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/settings/mcp-presets")) {
        return new Response(JSON.stringify({ presets: [alphaPreset, betaPreset], installed_count: 2 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/webui/plugin-views/alpha/main")) {
        return docResponse("alpha", "Alpha", "main", "Alpha Main", "epoch-alpha-old");
      }
      if (url.endsWith("/api/webui/plugin-views/beta/main")) {
        return docResponse("beta", "Beta", "main", "Beta Main", "epoch-beta-ok");
      }
      if (url.endsWith("/api/webui/plugin-views/alpha/main/request")) {
        return new Response(
          JSON.stringify({ error: { code: "authorization_stale", message: "Authorization changed." } }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/webui/plugin-views/beta/main/request")) {
        return new Response(JSON.stringify({ ok: true, result: { alive: true } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <ClientProvider client={client} token="tok-stale" allowUpdateFlow={false}>
        <ChatPluginDock theme="light" visible />
      </ClientProvider>,
    );

    fireEvent.click(await screen.findByTestId("rail-open-view:alpha:main"));
    fireEvent.click(screen.getByTestId("rail-open-view:beta:main"));
    const alphaFrame = (await screen.findByTestId("plugin-window-frame:alpha:main")) as HTMLIFrameElement;
    const betaFrame = (await screen.findByTestId("plugin-window-frame:beta:main")) as HTMLIFrameElement;
    const alphaChild = connectChildPort(alphaFrame);
    const betaChild = connectChildPort(betaFrame);

    alphaChild.port.postMessage({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      id: 1,
      method: "cards.list",
      params: {},
    });

    await waitFor(() => expect(alphaChild.isRevoked()).toBe(true));
    expect(await screen.findByTestId("plugin-window-unavailable:alpha:main")).toBeVisible();

    // Sibling Beta window remains completely unaffected and functional.
    expect(betaChild.isRevoked()).toBe(false);
    betaChild.port.postMessage({
      type: "nanobot.webui.request",
      interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY,
      id: 1,
      method: "cards.list",
      params: {},
    });
    await waitFor(() => expect(betaChild.messages).toHaveLength(1));
    expect(betaChild.messages[0]).toMatchObject({ ok: true, result: { alive: true } });

    alphaChild.close();
    betaChild.close();
  });

  it("keeps mobile 390x844 windows clear of the right rail, staggers two title bars, restores height after landscape rotation, and shows short rail labels", async () => {
    const viewA: AuthorizedPluginViewEntry = {
      key: pluginWindowKey("sample-board", "board"),
      plugin: "sample-board",
      displayName: "Sample Board",
      viewId: "board",
      viewTitle: "Task Board",
      fingerprint: "a".repeat(64),
      fingerprintChanged: false,
    };
    const viewB: AuthorizedPluginViewEntry = {
      key: pluginWindowKey("peer-notes", "notes"),
      plugin: "peer-notes",
      displayName: "Peer Notes",
      viewId: "notes",
      viewTitle: "Scratch Pad",
      fingerprint: "b".repeat(64),
      fingerprintChanged: false,
    };

    const portrait = { width: 390, height: 844 };
    const landscape = { width: 844, height: 390 };

    let state = openOrFocusPluginWindow(INITIAL_PLUGIN_WINDOW_STATE, viewA, portrait);
    state = openOrFocusPluginWindow(state, viewB, portrait);

    const winA = state.windows[0]!;
    const winB = state.windows[1]!;

    // Both mobile windows must leave the right-edge rail lane (>= 70px) completely unobstructed.
    expect(winA.x + winA.width).toBeLessThanOrEqual(portrait.width - 70);
    expect(winB.x + winB.width).toBeLessThanOrEqual(portrait.width - 70);
    // Window B must stagger below Window A's 44px header so both title bars remain visible and tappable.
    expect(winB.y).toBeGreaterThanOrEqual(winA.y + 44);

    // Rotate 390x844 -> 844x390 (short screen) -> back to 390x844: height must recover, not stay stuck at 318!
    const initialPortraitHeight = winA.height;
    const rotatedLandscape = clampAllPluginWindows(state, landscape);
    expect(rotatedLandscape.windows[0]!.height).toBeLessThanOrEqual(318);
    const restoredPortrait = clampAllPluginWindows(rotatedLandscape, portrait);
    expect(restoredPortrait.windows[0]!.height).toBe(initialPortraitHeight);
    expect(restoredPortrait.windows[0]!.height).toBeGreaterThanOrEqual(380);

    // Rail displays visible short labels for shortcuts and localized "All" even for services-only.
    const client = makeFakeClient();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          presets: [
            makePreset({
              name: "plugin-sample-board",
              display_name: "Sample Board",
              plugin_fingerprint: "a".repeat(64),
              webui_authorized: true,
              webui_views: [{ id: "board", title: "Task Board", authorized: true }],
            }),
            makePreset({
              name: "plugin-hindsight",
              display_name: "Hindsight",
              runtime_service: {
                declared: true,
                authorized: true,
                running: true,
                fingerprint_changed: false,
                status: "running",
              },
            }),
          ],
          installed_count: 2,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    render(
      <ClientProvider client={client} token="tok-labels" allowUpdateFlow={false}>
        <ChatPluginDock theme="light" visible />
      </ClientProvider>,
    );

    const rail = await screen.findByTestId("chat-plugin-rail");
    expect(within(rail).getByText("Task Board")).toBeVisible();
    expect(within(rail).getByText("All")).toBeVisible();
    // Rail stays above floating windows on mobile too so it is never swallowed by an open window.
    expect(rail.className).toContain("z-[65]");
  });

  it("raises a visible back window when its sandboxed iframe receives focus without reloading or letting minimized/spoofed signals steal focus", async () => {
    const client = makeFakeClient();
    const alphaPreset = makePreset({
      name: "plugin-alpha",
      display_name: "Alpha",
      plugin_fingerprint: "a".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "main", title: "Alpha Main", authorized: true }],
    });
    const betaPreset = makePreset({
      name: "plugin-beta",
      display_name: "Beta",
      plugin_fingerprint: "b".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "main", title: "Beta Main", authorized: true }],
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/settings/mcp-presets")) {
        return new Response(JSON.stringify({ presets: [alphaPreset, betaPreset], installed_count: 2 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/webui/plugin-views/alpha/main")) {
        return docResponse("alpha", "Alpha", "main", "Alpha Main", "epoch-alpha-focus");
      }
      if (url.endsWith("/api/webui/plugin-views/beta/main")) {
        return docResponse("beta", "Beta", "main", "Beta Main", "epoch-beta-focus");
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <ClientProvider client={client} token="tok-focus" allowUpdateFlow={false}>
        <ChatPluginDock theme="light" visible />
      </ClientProvider>,
    );

    fireEvent.click(await screen.findByTestId("rail-open-view:alpha:main"));
    fireEvent.click(screen.getByTestId("rail-open-view:beta:main"));
    const alphaFrame = (await screen.findByTestId("plugin-window-frame:alpha:main")) as HTMLIFrameElement;
    const betaFrame = (await screen.findByTestId("plugin-window-frame:beta:main")) as HTMLIFrameElement;
    const alphaWin = screen.getByTestId("plugin-floating-window:alpha:main");
    const betaWin = screen.getByTestId("plugin-floating-window:beta:main");
    const alphaChild = connectChildPort(alphaFrame);
    const betaChild = connectChildPort(betaFrame);

    // Initially Beta is in front (41 > 40).
    expect(Number(betaWin.style.zIndex)).toBeGreaterThan(Number(alphaWin.style.zIndex));

    // Spoofed window.postMessage from untrusted page must NOT raise Alpha.
    window.dispatchEvent(
      new MessageEvent("message", {
        source: alphaFrame.contentWindow,
        data: { type: "nanobot.webui.focus", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY },
      }),
    );
    expect(Number(betaWin.style.zIndex)).toBeGreaterThan(Number(alphaWin.style.zIndex));

    // 1) Pure host-side window blur when document.activeElement moves to back iframe raises Alpha!
    let mockActiveElement: Element | null = alphaFrame;
    const activeElSpy = vi.spyOn(document, "activeElement", "get").mockImplementation(() => mockActiveElement);
    fireEvent.blur(window);
    await waitFor(() =>
      expect(Number(alphaWin.style.zIndex)).toBeGreaterThan(Number(betaWin.style.zIndex)),
    );
    expect(screen.getByTestId("plugin-window-frame:alpha:main")).toBe(alphaFrame);

    // 2) Direct iframe-to-iframe focus: Beta receives trusted focus via bound MessagePort while activeElement is betaFrame.
    mockActiveElement = betaFrame;
    betaChild.port.postMessage({ type: "nanobot.webui.focus", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY });
    await waitFor(() =>
      expect(Number(betaWin.style.zIndex)).toBeGreaterThan(Number(alphaWin.style.zIndex)),
    );
    expect(screen.getByTestId("plugin-window-frame:beta:main")).toBe(betaFrame);

    // 3) Minimized Alpha cannot steal focus or unminimize via port focus signal.
    fireEvent.click(screen.getByTestId("plugin-window-minimize:alpha:main"));
    expect(alphaWin).toHaveAttribute("data-window-mode", "minimized");
    mockActiveElement = alphaFrame;
    alphaChild.port.postMessage({ type: "nanobot.webui.focus", interface: PLUGIN_VIEW_BRIDGE_WIRE_KEY });
    fireEvent.blur(window);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(alphaWin).toHaveAttribute("data-window-mode", "minimized");
    expect(Number(betaWin.style.zIndex)).toBeGreaterThan(Number(alphaWin.style.zIndex));

    // Zero iframe reloads happened throughout all focus changes.
    expect(fetchSpy.mock.calls.filter((call) => String(call[0]).includes("/api/webui/plugin-views/")).length).toBe(2);

    activeElSpy.mockRestore();
    alphaChild.close();
    betaChild.close();
  });

  it("positions the plugin rail clear of centered hero and bottom chat composers across landscape, tablet, phone, and desktop sizes", () => {
    const servicesH = estimateVerticalRailHeight(0);
    const twoPagesH = estimateVerticalRailHeight(2);

    // 844x390 short landscape with centered hero composer (y=110..246, right=828)
    const landscapeHero = [{ left: 16, top: 110, right: 828, bottom: 246 }];
    const landscapeServices = computePluginRailLayout({ width: 844, height: 390 }, { width: 62, height: servicesH }, landscapeHero);
    expect(landscapeServices.orientation).toBe("vertical");
    expect(landscapeServices.top).toBeGreaterThanOrEqual(246 + 12);

    const landscapePages = computePluginRailLayout({ width: 844, height: 390 }, { width: 62, height: twoPagesH }, landscapeHero);
    expect(landscapePages.orientation).toBe("horizontal");
    expect(landscapePages.top).toBeGreaterThanOrEqual(246 + 12);

    // 768x1024 & 820x1180 tablets with centered hero composer
    for (const [w, h, top, bottom] of [[768, 1024, 426, 562], [820, 1180, 504, 640]] as const) {
      const layout = computePluginRailLayout(
        { width: w, height: h },
        { width: 62, height: twoPagesH },
        [{ left: 16, top, right: w - 16, bottom }],
      );
      expect(layout.orientation).toBe("vertical");
      expect(layout.top + twoPagesH <= top - 12 || layout.top >= bottom + 12).toBe(true);
    }

    // 390x844 portrait phone with bottom composer -> rail stays vertical above composer
    const portraitLayout = computePluginRailLayout(
      { width: 390, height: 844 },
      { width: 58, height: twoPagesH },
      [{ left: 8, top: 700, right: 382, bottom: 836 }],
    );
    expect(portraitLayout.orientation).toBe("vertical");
    expect(portraitLayout.top + twoPagesH).toBeLessThanOrEqual(700 - 12);

    // 1440x900 wide desktop -> no horizontal overlap with centered composer, rail stays vertically centered
    const desktopLayout = computePluginRailLayout(
      { width: 1440, height: 900 },
      { width: 62, height: twoPagesH },
      [{ left: 256, top: 380, right: 1184, bottom: 520 }],
    );
    expect(desktopLayout.orientation).toBe("vertical");
    expect(desktopLayout.top).toBe(Math.round((900 - twoPagesH) / 2));
  });
});

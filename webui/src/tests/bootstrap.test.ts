import { act, renderHook, waitFor } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Host } from "@/application/host/host";
import { useLocalGateway } from "@/hooks/useLocalGateway";
import { NanobotClient } from "@/lib/nanobot-client";
import { ReloadCache } from "@/lib/reload-cache";
import { clearSavedSecret, consumeUrlBootstrapSecret, deriveWsUrl, fetchBootstrap } from "@/lib/bootstrap";
import { getRuntimeHost, isNativeRuntime } from "@/lib/runtime";
import { isLoopbackHost } from "@/lib/network";
import { changeProxyAddress, changeProxyAuthentication, splitProxyUrl } from "@/lib/proxy-url";
import { formatCompactWebUrl, parseSafeActivityHttpUrl } from "@/components/thread/activity/web-url";
import { parseSSHAddress } from "@/lib/ssh-address";
import { clearPairReturn, initializePairReturn, parsePairReturn, readPairReturn, subscribePairReturn } from "@/lib/remote-pair-return";
import { groupRemoteProfiles, type RemoteProfile } from "@/lib/remote-instances";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path, { resolve } from "node:path";
import postcss, { type Document, type Rule } from "postcss";
import { areFontsReady, onFontsReady, resetFontsReadyForTests } from "@/lib/fonts-ready";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { rollup } from "rollup";
import webuiConfig, { entryForbiddenModules, entryLazyFeatureImports, guardFocusModalityCss, gzipWebuiAssets, threadShellForbiddenModules, webuiManualChunk } from "../../vite.config";

describe("bootstrap", () => {
  describe("bootstrap", () => {
    describe("bootstrap helpers", () => {
      afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      });

      it("derives websocket URLs across server-provided, Vite dev proxy, host bridge, legacy, and trusted-proxy configs", () => {
        expect(deriveWsUrl("/", "tok en", "ws://127.0.0.1:8765/")).toBe(
          "ws://127.0.0.1:8765/?token=tok%20en",
        );

        vi.stubGlobal("window", {
          location: {
            port: "5173",
            hostname: "192.168.1.100",
            protocol: "http:",
          },
        });
        expect(deriveWsUrl("/", "tok", "ws://127.0.0.1:8765/")).toBe(
          "ws://192.168.1.100:8765/?token=tok",
        );

        vi.stubGlobal("window", {
          location: {
            port: "5173",
            hostname: "127.0.0.1",
            protocol: "http:",
          },
        });
        expect(deriveWsUrl("/ws", "tok", "ws://127.0.0.1:8899/ws")).toBe(
          "ws://127.0.0.1:8899/ws?token=tok",
        );

        vi.unstubAllGlobals();

        expect(deriveWsUrl("/", "tok en", "nanobot-host://engine/")).toBe(
          "nanobot-host://engine/?token=tok%20en",
        );
        expect(deriveWsUrl("/", "tok")).toBe("ws://localhost:3000/?token=tok");
        expect(deriveWsUrl("/", undefined, "wss://proxy.example/")).toBe(
          "wss://proxy.example/",
        );
      });

      it("handles fetchBootstrap timeouts and tokenless trusted-proxy responses", async () => {
        vi.useFakeTimers();
        vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));

        const pending = expect(fetchBootstrap("", "", 25)).rejects.toThrow(
          "Request timed out after 25ms",
        );
        await vi.advanceTimersByTimeAsync(25);
        await pending;

        vi.useRealTimers();
        vi.unstubAllGlobals();

        vi.stubGlobal(
          "fetch",
          vi.fn(async () => ({
            ok: true,
            json: async () => ({ ws_path: "/", ws_url: "wss://proxy.example/" }),
          })),
        );
        await expect(fetchBootstrap()).resolves.toMatchObject({
          ws_path: "/",
          ws_url: "wss://proxy.example/",
        });
      });

      it("consumes bootstrap secrets from URL fragments and pasted hashchange events", async () => {
        window.history.replaceState(
          null,
          "",
          "/#/settings?bootstrapSecret=s3cret&section=models",
        );
        expect(consumeUrlBootstrapSecret()).toBe("s3cret");
        expect(window.location.hash).toBe("#/settings?section=models");

        clearSavedSecret();
        window.history.replaceState(null, "", "/#/");
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          if (headers.get("X-Nanobot-Auth") !== "pasted-secret") {
            return { ok: false, status: 401, json: async () => ({}) } as Response;
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ ws_path: "/ws", token: "ws-tok", api_token: "api-tok" }),
          } as Response;
        });
        vi.stubGlobal("fetch", fetchMock);
        class FakeSocket {
          readyState = 0;
          onopen: (() => void) | null = null;
          onmessage: ((ev: MessageEvent) => void) | null = null;
          onerror: (() => void) | null = null;
          onclose: (() => void) | null = null;
          close() { this.readyState = 3; }
          send() {}
        }
        vi.stubGlobal("WebSocket", FakeSocket);

        const prefetchChat = vi.fn();
        const { result, unmount } = renderHook(() => useLocalGateway(prefetchChat));
        await waitFor(() => expect(result.current.state.status).toBe("auth"));

        act(() => {
          window.history.replaceState(null, "", "/#/settings");
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        act(() => {
          window.history.replaceState(null, "", "/#/?bootstrapSecret=pasted-secret");
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });

        await waitFor(() => expect(result.current.state.status).toBe("ready"));
        expect(window.location.hash).toBe("#/");
        expect(window.location.href).not.toContain("pasted-secret");
        expect(fetchMock).toHaveBeenCalledTimes(2);
        unmount();
        clearSavedSecret();
      });
    });
  });

  describe("host lifetime", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      localStorage.clear();
      sessionStorage.clear();
    });

    function ready(host: Host) {
      const state = host.getSnapshot();
      if (state.status !== "ready") throw new Error(`Unexpected host state: ${state.status}`);
      return state;
    }

    it("commits a renamed model with its settings editor, without exposing the previous edit target", async () => {
      vi.spyOn(NanobotClient.prototype, "connect").mockImplementation(() => {});
      vi.spyOn(await import("@/lib/bootstrap"), "fetchBootstrap").mockResolvedValueOnce({ ws_path: "/", model_name: "old" });
      const prefetch = vi.fn();
      const targets: string[] = [];
      const { result, unmount } = renderHook(() => {
        const gateway = useLocalGateway(prefetch);
        const [editing, edit] = useState("old");
        useLayoutEffect(() => {
          if (gateway.state.status === "ready" && gateway.state.modelName === "new") targets.push(editing);
        });
        return { ...gateway, edit };
      });
      try {
        await waitFor(() => expect(result.current.state.status).toBe("ready"));
        await act(async () => {
          await Promise.resolve();
          result.current.changeModelName("new");
          result.current.edit("new");
        });
        expect(targets).toEqual(["new"]);
      } finally { unmount(); }
    });

    it("ignores a bootstrap from the previous mount, even when both use the same host", async () => {
      const connect = vi.spyOn(NanobotClient.prototype, "connect").mockImplementation(() => {});
      let complete!: (boot: { ws_path: string }) => void;
      vi.spyOn(await import("@/lib/bootstrap"), "fetchBootstrap")
        .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
        .mockResolvedValueOnce({ ws_path: "/", api_token: "current" });
      const host = new Host(() => vi.fn());
      const unmount = host.start(vi.fn());
      unmount();
      const stop = host.start(vi.fn());
      try {
        complete({ ws_path: "/stale" });
        await Promise.resolve();
        expect(ready(host).token).toBe("current");
        expect(connect).toHaveBeenCalledOnce();
      } finally {
        stop();
      }
    });

    it("keeps a remote gateway across URL rotations but retires its caches when the gateway changes", async () => {
      vi.useFakeTimers();
      const connect = vi.spyOn(NanobotClient.prototype, "connect").mockImplementation(() => {});
      const close = vi.spyOn(NanobotClient.prototype, "close");
      const remote = { ws_path: "/remote-session/first/", terminal: { gatewayId: "one" }, expires_in: 10 };
      const fetch = vi.spyOn(await import("@/lib/bootstrap"), "fetchBootstrap").mockResolvedValueOnce(remote);
      const host = new Host(() => vi.fn());
      const stop = host.start(vi.fn());
      try {
        await vi.advanceTimersByTimeAsync(0);
        const first = ready(host);
        const queueKey = first.queue.storageKey("chat")!;
        localStorage.setItem(queueKey, "first");
        host.changeModelName("chosen");
        fetch.mockResolvedValueOnce({ ...remote, ws_path: "/remote-session/rotated/" });
        await first.refresh();
        expect(ready(host).client).toBe(first.client);
        expect(ready(host).queue).toBe(first.queue);
        expect(ready(host).draftStore).toBe(first.draftStore);
        expect(ready(host).modelName).toBe("chosen");

        let reject!: (error: Error) => void;
        fetch.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
        await vi.advanceTimersByTimeAsync(5_000);
        fetch.mockResolvedValueOnce({ ...remote, terminal: { gatewayId: "two" }, api_token: "second" });
        await expect(first.refresh()).resolves.toEqual({ token: "second", url: null });
        const second = ready(host);
        expect(second.generation).toBeGreaterThan(first.generation);
        expect(second.draftStore).not.toBe(first.draftStore);
        expect(first.queue.retired).toBe(true);
        expect(close).toHaveBeenCalledOnce();
        expect(connect).toHaveBeenCalledTimes(2);
        reject(new Error("HTTP 403"));
        await vi.advanceTimersByTimeAsync(0);
        expect(host.getSnapshot()).toBe(second);
        await expect(first.refresh()).rejects.toMatchObject({ name: "AbortError" });
        expect(fetch).toHaveBeenCalledTimes(4);

        const secondKey = second.queue.storageKey("chat")!;
        localStorage.setItem(secondKey, "second");
        const cache = new ReloadCache("remote:two");
        cache.write("thread", "second");
        host.logout();
        expect(cache.read("thread")).toBeUndefined();
        expect(localStorage.getItem(secondKey)).toBeNull();
        expect(localStorage.getItem(queueKey)).toBe("first");
        await vi.advanceTimersByTimeAsync(30_000);
        expect(fetch).toHaveBeenCalledTimes(4);
      } finally {
        stop();
      }
    });
  });

  describe("runtime", () => {
    afterEach(() => {
      Reflect.deleteProperty(window, "nanobotHost");
    });

    describe("runtime host facade", () => {
      it("defaults to browser runtime without host actions", () => {
        const host = getRuntimeHost();

        expect(host.surface).toBe("browser");
        expect(host.restartEngine).toBeUndefined();
        expect(isNativeRuntime()).toBe(false);
      });

      it("wraps native host actions behind the runtime facade", async () => {
        const restartEngine = vi.fn(async () => undefined);
        const openLogs = vi.fn(async () => undefined);
        const exportDiagnostics = vi.fn(async () => "/tmp/diagnostics.txt");
        Object.defineProperty(window, "nanobotHost", {
          configurable: true,
          value: {
            restartEngine,
            openLogs,
            exportDiagnostics,
          },
        });

        const host = getRuntimeHost();

        expect(host.surface).toBe("native");
        expect(isNativeRuntime()).toBe(true);
        await host.restartEngine?.();
        await host.openLogs?.();
        await expect(host.exportDiagnostics?.()).resolves.toBe("/tmp/diagnostics.txt");
        expect(restartEngine).toHaveBeenCalledTimes(1);
        expect(openLogs).toHaveBeenCalledTimes(1);
        expect(exportDiagnostics).toHaveBeenCalledTimes(1);
      });

      it("treats server-reported native surface as native for UI labels", () => {
        expect(isNativeRuntime("native")).toBe(true);
      });

    });
  });

  describe("network", () => {
    describe("isLoopbackHost", () => {
      it("accepts explicit loopback hosts", () => {
        for (const host of ["localhost", "LOCALHOST.", "127.0.0.1", "127.0.0.2", "::1", "[::1]"]) {
          expect(isLoopbackHost(host), host).toBe(true);
        }
      });

      it("rejects non-loopback network hosts", () => {
        for (const host of ["0.0.0.0", "::", "192.168.1.10", "api.internal", "example.com"]) {
          expect(isLoopbackHost(host), host).toBe(false);
        }
      });
    });
  });

  describe("proxy-url", () => {
    describe("Proxy URL credentials", () => {
      it("separates encoded credentials without changing the address or decoded content", () => {
        const raw = "socks5://user%40org:p%3Aa%2F%25%2B%E5%AF%86@[::1]:1080/";
        const parts = splitProxyUrl(raw);
        expect(parts.address).toBe("socks5://[::1]:1080/");
        expect(parts.username).toBe("user@org");
        expect(parts.password).toBe("p:a/%+密");
        expect(changeProxyAuthentication(raw, parts.username, parts.password)).toBe(raw);
      });

      it("preserves unchanged credential escapes while changing host", () => {
        expect(changeProxyAddress("http://u%73er:p%61ss@old:8080", "https://new:8443"))
          .toBe("https://u%73er:p%61ss@new:8443");
      });

      it("encodes typed separators, whitespace, percent, plus and Unicode once", () => {
        const raw = changeProxyAuthentication("http://proxy:8080", "u:@ /%+名", "p:@ /%+密");
        expect(raw).toBe("http://u%3A%40%20%2F%25%2B%E5%90%8D:p%3A%40%20%2F%25%2B%E5%AF%86@proxy:8080");
        expect(splitProxyUrl(raw).password).toBe("p:@ /%+密");
      });

      it("updates only the edited credential and supports username-only authentication", () => {
        const raw = changeProxyAuthentication("http://user@proxy:8080", "user", "");
        expect(raw).toBe("http://user@proxy:8080");
        expect(changeProxyAuthentication(raw, "user", "password")).toBe("http://user:password@proxy:8080");
        expect(changeProxyAuthentication("http://u:p%61ss@proxy", "new", "pass")).toBe("http://new:p%61ss@proxy");
      });

      it("preserves raw environment references rather than encoding or resolving them", () => {
        expect(changeProxyAuthentication("${SCHEME}://${USER}:${PASSWORD}@proxy:8080", "${USER}", "new:@"))
          .toBe("${SCHEME}://${USER}:new%3A%40@proxy:8080");
        expect(changeProxyAddress("http://${PROXY_AUTH}@old:8080", "http://new:8080"))
          .toBe("http://${PROXY_AUTH}@new:8080");
        expect(splitProxyUrl("${FULL_PROXY}").address).toBe("${FULL_PROXY}");
        expect(changeProxyAddress("http://u:p@old", "${FULL_PROXY}")).toBe("${FULL_PROXY}");
      });

      it("uses pasted URL authentication and removes it only on explicit clearing", () => {
        expect(changeProxyAddress("http://old:pw@proxy", "http://new:secret@next"))
          .toBe("http://new:secret@next");
        expect(changeProxyAuthentication("http://u:p@proxy", "", "")).toBe("http://proxy");
        expect(changeProxyAddress("http://u:p@proxy", "")).toBe("");
      });

      it("does not throw or rewrite an existing malformed percent escape on an address edit", () => {
        expect(splitProxyUrl("http://u:p%invalid@old").password).toBe("p%invalid");
        expect(changeProxyAddress("http://u:p%invalid@old", "http://new")).toBe("http://u:p%invalid@new");
      });
    });
  });

  describe("web-url", () => {
    describe("activity web URLs", () => {
      it("keeps public HTTP URLs, removes query noise, and strips credentials", () => {
        const plain = parseSafeActivityHttpUrl("https://www.example.com/docs/?token=private#section");
        expect(plain).not.toBeNull();
        expect(formatCompactWebUrl(plain!)).toBe("example.com/docs");

        const credentialed = parseSafeActivityHttpUrl(
          "https://user:password@example.com/docs?access_token=private#section",
        );
        expect(credentialed?.href).toBe("https://example.com/docs");
        expect(formatCompactWebUrl(credentialed!)).toBe("example.com/docs");
      });

      it("rejects private and loopback network targets", () => {
        const privateTargets = [
          "http://localhost:3000",
          "http://service.internal",
          "http://printer.lan",
          "http://127.0.0.1",
          "http://10.0.0.1",
          "http://169.254.169.254/latest/meta-data",
          "http://172.16.0.1",
          "http://192.168.1.1",
          "http://[::1]",
          "http://[::ffff:127.0.0.1]",
        ];
        for (const value of privateTargets) {
          expect(parseSafeActivityHttpUrl(value), value).toBeNull();
        }
      });
    });
  });

  describe("ssh-address", () => {
    describe("SSH address import", () => {
      it("parses plain hosts, ssh flags, quoted paths, attached values, and Windows separators", () => {
        for (const host of ["team", "ubuntu@example.test", "user@2001:db8::1"]) {
          expect(parseSSHAddress(` ${host} `), host).toEqual({ host });
        }
        expect(parseSSHAddress('ssh -p 2222 -l ubuntu -i "~/.ssh/team key" -F ~/.ssh/work team')).toEqual({
          host: "ubuntu@team", port: 2222, identity_file: "~/.ssh/team key", ssh_config: "~/.ssh/work",
        });
        expect(parseSSHAddress('ssh -p2222 -i "C:\\Users\\User Name\\.ssh\\id_ed25519" team')).toEqual({
          host: "team", port: 2222, identity_file: "C:\\Users\\User Name\\.ssh\\id_ed25519",
        });
        expect(parseSSHAddress("ssh -i '/tmp/my key' team")).toEqual({ host: "team", identity_file: "/tmp/my key" });
      });

      it("rejects ambiguous or unsupported input without silently discarding it", () => {
        const invalidInputs = [
          "", "ssh -p", "ssh -p 0 team", "ssh -p 65536 team", "ssh -p 2.5 team",
          "ssh -p 22 -p 23 team", "ssh -i", 'ssh -i "unterminated team', "ssh -F'bad' host",
          "ssh -l root ubuntu@team", "ssh -l root", "ssh one two", "ssh team -p 22",
          "ssh -o StrictHostKeyChecking=no team", "ssh -J jump team", "ssh -A team",
          "ssh team whoami", "ssh team; whoami", "ssh team && whoami", "ssh team\nwhoami",
          "ssh -i $(touch) team", "ssh -i $HOME/key team", "https://team", "user@host;evil",
        ];
        for (const text of invalidInputs) {
          expect(() => parseSSHAddress(text), `expected rejection for: ${JSON.stringify(text)}`).toThrow("invalid_ssh_command");
        }
      });
    });
  });

  describe("remote-pair-return", () => {
    const id = "c6f4f0b0-99d2-4b90-883e-903353a4a0dc";
    const code = `nbpc1.${btoa(JSON.stringify({ id, data: "encrypted" })).replace(/=+$/, "")}`;
    afterEach(() => { clearPairReturn(); vi.unstubAllGlobals(); });

    describe("pairing return link", () => {
      it("parses only a bounded return receipt, never a hostname or executable action", () => {
        expect(parsePairReturn(`#/remote?pairing=${code}`)).toEqual({ id, code });
        expect(parsePairReturn(`#/new?pairing=${code}`)).toBeNull();
        expect(parsePairReturn("#/remote")).toBeNull();
        for (const invalid of ["bad", "nbpc1." + "A".repeat(32769), "nbpc1.e30", code + "&pairing=" + code]) {
          expect(parsePairReturn(`#/remote?pairing=${invalid}`)).toEqual({ id: "", code: "" });
        }
      });
      it("removes fragment data before notifying the UI, without persisting it", () => {
        const replaceState = vi.fn();
        const win = { top: null as unknown, location: { hash: `#/remote?pairing=${code}`, hostname: "127.0.0.1", protocol: "http:", pathname: "/", search: "" }, history: { replaceState } };
        win.top = win;
        vi.stubGlobal("window", win);
        const listener = vi.fn(() => expect(replaceState).toHaveBeenCalledWith(null, "", "/#/remote"));
        const unsubscribe = subscribePairReturn(listener);
        initializePairReturn();
        expect(readPairReturn()).toEqual({ id, code });
        expect(listener).toHaveBeenCalledOnce();
        unsubscribe();
      });
      it.each([true, false])("rejects a non-local controller (embedded=%s)", (embedded) => {
        const win = { top: null as unknown, location: { hash: `#/remote?pairing=${code}`, hostname: embedded ? "localhost" : "example.com", protocol: "http:", pathname: "/", search: "" }, history: { replaceState: vi.fn() } };
        win.top = embedded ? {} : win;
        vi.stubGlobal("window", win);
        initializePairReturn();
        expect(win.history.replaceState).toHaveBeenCalled();
        expect(readPairReturn()).toBeNull();
      });
    });
  });

  describe("remote-profile-groups", () => {
    const profile: RemoteProfile = { id: "one", name: "Team", host: "ubuntu@server", port: 22,
      ssh_config: "", identity_file: "", config_path: "/srv/bot/config.json", runtime_user: "", connected: false };

    describe("remote instance grouping", () => {
      it("does not guess from names, addresses, or restart-scoped gateway IDs", () => {
        expect(groupRemoteProfiles([profile, { ...profile, id: "two" }], null)).toHaveLength(2);
        expect(groupRemoteProfiles([{ ...profile, gateway_id: "same" }, { ...profile, id: "two", gateway_id: "same" }], null)).toHaveLength(2);
      });
      it("keeps all grants but selects the current view before a connected or newer grant", () => {
        const old = { ...profile, instance_id: "instance" };
        const renewed = { ...old, id: "two", name: "auto-generated", connected: true };
        const groups = groupRemoteProfiles([old, renewed], "one");
        expect(groups).toHaveLength(1);
        expect(groups[0].connections).toEqual([old, renewed]);
        expect(groups[0].profile.id).toBe("one");
        expect(groupRemoteProfiles([old, renewed], null)[0].profile).toMatchObject({ id: "two", name: "Team" });
      });
      it("prefers a usable grant when none is selected and does not mutate the directory", () => {
        const items = [Object.freeze({ ...profile, instance_id: "same", authorized_until: 1 }),
          Object.freeze({ ...profile, id: "two", instance_id: "same", authorized_until: Date.now() / 1000 + 1000 })];
        expect(groupRemoteProfiles(items, null)[0].profile.id).toBe("two");
        expect(items[0].id).toBe("one");
      });
    });
  });

  describe("pwa-status-bar", () => {
    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const document = new DOMParser().parseFromString(html, "text/html");
    const css = postcss.parse(document.querySelector("style")?.textContent ?? "");
    const rules: Rule[] = [];
    css.walkRules(".pwa-status-bar-surface", (rule) => { rules.push(rule); });

    function declarations(rule: Rule): Record<string, string> {
      const result: Record<string, string> = {};
      rule.walkDecls((decl) => { result[decl.prop] = decl.value; });
      return result;
    }

    describe("iOS standalone status-bar surface", () => {
      it("exists before React loads and survives root replacement without entering the focus order", () => {
        const surfaces = document.querySelectorAll(".pwa-status-bar-surface");
        expect(surfaces).toHaveLength(1);
        const surface = surfaces[0] as HTMLElement;
        expect(surface.parentElement).toBe(document.body);
        expect(document.getElementById("root")?.contains(surface)).toBe(false);
        expect(surface.getAttribute("aria-hidden")).toBe("true");
        expect(surface.childNodes).toHaveLength(0);
        expect(surface.tabIndex).toBe(-1);
        document.getElementById("root")?.replaceChildren(document.createElement("main"));
        expect(document.body.contains(surface)).toBe(true);
      });

      it("is disabled outside standalone WebKit with text background clipping", () => {
        const base = rules.filter((rule) => rule.parent?.type === "root");
        expect(base).toHaveLength(1);
        expect(declarations(base[0])).toEqual({ display: "none" });

        const enabled = rules.filter((rule) => declarations(rule).display === "block");
        expect(enabled).toHaveLength(1);
        const conditions: Record<string, string> = {};
        for (let parent: Rule["parent"] | Document = enabled[0].parent; parent; parent = parent.parent) {
          if (parent.type === "atrule" && "name" in parent) conditions[parent.name] = parent.params;
        }
        expect(conditions.media).toBe("(display-mode: standalone)");
        expect(conditions.supports).toBe("(-webkit-touch-callout: none) and (background-clip: text)");
      });

      it("keeps the fixed, theme-inheriting, text-clipped and non-interactive CSS contract", () => {
        const enabled = rules.find((rule) => declarations(rule).display === "block");
        expect(enabled).toBeDefined();
        expect(declarations(enabled!)).toEqual({
          display: "block",
          position: "fixed",
          inset: "0 0 auto",
          height: "11px",
          "z-index": "100",
          "pointer-events": "none",
          "background-color": "inherit",
          "-webkit-background-clip": "text",
          "background-clip": "text",
        });
      });
    });
  });

  describe("index-html", () => {
    describe("index.html", () => {
      it("keeps browser zoom available", () => {
        const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
        const viewport = html.match(/<meta\s+name="viewport"\s+content="([^"]+)"/i)?.[1];

        expect(viewport).toContain("width=device-width");
        expect(viewport).not.toContain("user-scalable=no");
        expect(viewport).not.toMatch(/maximum-scale\s*=\s*1(?:\.0)?(?:,|$)/);
      });

      it("lets iOS keep standalone content inside the safe area", () => {
        const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
        const viewport = html.match(/<meta\s+name="viewport"\s+content="([^"]+)"/i)?.[1];

        expect(viewport).toContain("viewport-fit=auto");
        expect(viewport).not.toContain("viewport-fit=cover");
      });

      it("sets light and dark PWA colors without overriding system orientation", () => {
        const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
        const manifest = JSON.parse(
          readFileSync(resolve(process.cwd(), "public/manifest.json"), "utf8"),
        ) as {
          background_color?: string;
          theme_color?: string;
          color_scheme_dark?: { background_color?: string; theme_color?: string };
        };
        const document = new DOMParser().parseFromString(html, "text/html");
        const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
        const lightBodyBackground = html.match(/body\s*{[^}]*background:\s*([^;]+);/s)?.[1]?.trim();
        const darkBodyBackground = html.match(
          /html\.dark body\s*{[^}]*background:\s*([^;]+);/s,
        )?.[1]?.trim();

        expect(themeColor?.content).toBe("#fbfaf9");
        expect(themeColor?.dataset.themeColorLight).toBe("#fbfaf9");
        expect(themeColor?.dataset.themeColorDark).toBe("#1f1f1f");
        expect(lightBodyBackground).toBe("#fbfaf9");
        expect(darkBodyBackground).toBe("#1f1f1f");
        expect(manifest).not.toHaveProperty("orientation");
        expect(manifest.background_color).toBe("#fbfaf9");
        expect(manifest.theme_color).toBe("#fbfaf9");
        expect(manifest.color_scheme_dark?.background_color).toBe("#1f1f1f");
        expect(manifest.color_scheme_dark?.theme_color).toBe("#1f1f1f");
      });

      it("meets WCAG contrast and ergonomic LCD dark/light contrast ranges across core surface tokens", () => {
        type RGB = readonly [number, number, number];
        const parseVars = (file: string, selector: string): Record<string, string> => {
          const css = postcss.parse(readFileSync(resolve(process.cwd(), file), "utf8"));
          const vars: Record<string, string> = {};
          css.walkRules((rule) => {
            if (rule.selector.trim() !== selector) return;
            rule.walkDecls(/^--/, (decl) => { vars[decl.prop] = decl.value.trim(); });
          });
          return vars;
        };
        const resolveVar = (vars: Record<string, string>, name: string): string => {
          let value = vars[name];
          for (let depth = 0; depth < 6 && value?.startsWith("var("); depth += 1) {
            const inner = value.match(/^var\((--[^,)]+)/)?.[1];
            if (!inner || !vars[inner]) break;
            value = vars[inner];
          }
          return value ?? "";
        };
        const hslToRgb = (raw: string): RGB => {
          const [h, s, l] = raw.replaceAll("%", "").split(/\s+/).map(Number);
          const sat = s / 100;
          const lig = l / 100;
          const c = (1 - Math.abs(2 * lig - 1)) * sat;
          const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
          const m = lig - c / 2;
          const [r, g, b] =
            h < 60 ? [c, x, 0]
              : h < 120 ? [x, c, 0]
                : h < 180 ? [0, c, x]
                  : h < 240 ? [0, x, c]
                    : h < 300 ? [x, 0, c]
                      : [c, 0, x];
          return [r + m, g + m, b + m];
        };
        const hexToRgb = (hex: string): RGB => {
          const clean = hex.replace("#", "");
          return [
            parseInt(clean.slice(0, 2), 16) / 255,
            parseInt(clean.slice(2, 4), 16) / 255,
            parseInt(clean.slice(4, 6), 16) / 255,
          ];
        };
        const parseRgba = (raw: string): readonly [RGB, number] => {
          const m = raw.match(/rgb\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\/\s*([\d.]+)\s*\)/);
          if (!m) throw new Error(`Unexpected rgba format: ${raw}`);
          return [[Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255], Number(m[4])];
        };
        const blend = (fg: RGB, bg: RGB, alpha: number): RGB => [
          fg[0] * alpha + bg[0] * (1 - alpha),
          fg[1] * alpha + bg[1] * (1 - alpha),
          fg[2] * alpha + bg[2] * (1 - alpha),
        ];
        const contrast = (a: RGB, b: RGB): number => {
          const lum = (rgb: RGB) => {
            const ch = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
            return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2]);
          };
          const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
          return (l1 + 0.05) / (l2 + 0.05);
        };

        const light = parseVars("src/styles/tokens.css", ":root");
        const dark = { ...light, ...parseVars("src/styles/tokens.css", ".dark") };
        const styleLight = parseVars("src/styles/theme-styles.css", "html[data-theme-style]");
        const styleDark = parseVars("src/styles/theme-styles.css", "html.dark[data-theme-style]");
        const plainGlass = parseVars("src/styles/liquid-glass.css", ":root");
        const glassLight = parseVars(
          "src/styles/liquid-glass.css",
          "html:is([data-theme-style], [data-custom-background])",
        );
        const glassDark = parseVars(
          "src/styles/liquid-glass.css",
          "html.dark:is([data-theme-style], [data-custom-background])",
        );

        // Ergonomic primary contrast: WCAG AAA (>= 9.5) without harsh glare/halation (<= 15.5)
        const lightPrimary = contrast(hslToRgb(resolveVar(light, "--foreground")), hslToRgb(resolveVar(light, "--background")));
        const darkPrimary = contrast(hslToRgb(resolveVar(dark, "--foreground")), hslToRgb(resolveVar(dark, "--background")));
        const styleDarkPrimary = contrast(hslToRgb(resolveVar(styleDark, "--foreground")), hslToRgb(resolveVar(styleDark, "--background")));
        for (const ratio of [lightPrimary, darkPrimary, styleDarkPrimary]) {
          expect(ratio).toBeGreaterThanOrEqual(9.5);
          expect(ratio).toBeLessThanOrEqual(15.5);
        }

        // Muted foreground >= 4.5 on canvas, card, and muted surfaces
        for (const theme of [light, dark]) {
          const mutedFg = hslToRgb(resolveVar(theme, "--muted-foreground"));
          for (const surface of ["--background", "--card", "--muted"] as const) {
            expect(contrast(mutedFg, hslToRgb(resolveVar(theme, surface)))).toBeGreaterThanOrEqual(4.5);
          }
          expect(
            contrast(
              hslToRgb(resolveVar(theme, "--sidebar-muted-foreground")),
              hslToRgb(resolveVar(theme, "--sidebar-selected")),
            ),
          ).toBeGreaterThanOrEqual(4.5);
        }

        // Theme-style accent send button meets AA >= 4.5
        expect(
          contrast(hslToRgb(styleLight["--background"]), hexToRgb(styleLight["--style-accent"])),
        ).toBeGreaterThanOrEqual(4.5);

        // Liquid Glass capsules preserve AA >= 4.5 over dark/bright backdrop extremes
        const [lightCapRgb, lightCapAlpha] = parseRgba(glassLight["--liquid-glass-capsule-bg"]);
        const [darkCapRgb, darkCapAlpha] = parseRgba(glassDark["--liquid-glass-capsule-bg"]);
        expect(
          contrast(
            hslToRgb(resolveVar(light, "--foreground")),
            blend(lightCapRgb, [40 / 255, 40 / 255, 40 / 255], lightCapAlpha),
          ),
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(
            hslToRgb(resolveVar(dark, "--foreground")),
            blend(darkCapRgb, [200 / 255, 150 / 255, 100 / 255], darkCapAlpha),
          ),
        ).toBeGreaterThanOrEqual(4.5);

        // Plain solid-color mode defaults to opaque surface tokens
        expect(plainGlass["--liquid-glass-capsule-bg"]).toBe("hsl(var(--card))");
        expect(plainGlass["--liquid-glass-surface-bg"]).toBe("hsl(var(--card))");
        expect(plainGlass["--liquid-glass-panel-bg"]).toBe("hsl(var(--popover))");
        expect(plainGlass["--liquid-glass-modal-bg"]).toBe("hsl(var(--popover))");

        // Custom wallpaper guardrails preserve AA >= 4.5 for primary, muted, and link tokens
        const wallpaper = parseVars("src/styles/custom-background.css", "html[data-custom-background]");
        const customBgLight = { ...light, ...wallpaper };
        const customBgDark = { ...dark, ...wallpaper, ...parseVars("src/styles/custom-background.css", "html[data-custom-background].dark") };
        const minTint = Number(customBgLight["--custom-background-min-tint"]);
        const defaultTint = Number(customBgLight["--custom-background-tint"]);
        expect(minTint).toBeGreaterThanOrEqual(0.7);
        for (const tint of [defaultTint, 0.8]) {
          const lightCanvas = blend(hslToRgb(resolveVar(customBgLight, "--background")), [0, 0, 0], tint);
          const darkCanvas = blend(hslToRgb(resolveVar(customBgDark, "--background")), [1, 1, 1], tint);
          expect(contrast(hslToRgb(resolveVar(customBgLight, "--foreground")), lightCanvas)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(hslToRgb(resolveVar(customBgLight, "--muted-foreground")), lightCanvas)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(hexToRgb(customBgLight["--content-link"]), lightCanvas)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(hslToRgb(resolveVar(customBgDark, "--foreground")), darkCanvas)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(hslToRgb(resolveVar(customBgDark, "--muted-foreground")), darkCanvas)).toBeGreaterThanOrEqual(4.5);
          for (const key of ["--content-link", "--content-link-hover"]) {
            expect.soft(contrast(hexToRgb(customBgDark[key]), darkCanvas)).toBeGreaterThanOrEqual(4.5);
          }
        }
        expect(
          contrast(
            hslToRgb(resolveVar(customBgLight, "--foreground")),
            blend(hslToRgb(resolveVar(customBgLight, "--background")), [0, 0, 0], minTint),
          ),
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(
            hslToRgb(resolveVar(customBgDark, "--foreground")),
            blend(hslToRgb(resolveVar(customBgDark, "--background")), [1, 1, 1], minTint),
          ),
        ).toBeGreaterThanOrEqual(4.5);

        // Toast cards preserve AA >= 4.5 for text, muted copy, and action links even over zero-veil extremes
        const toastLightVars = parseVars(
          "src/components/ui/toast.css",
          ":where(html:is([data-theme-style], [data-custom-background]):not(.dark)) .toast-card",
        );
        const [lightToastRgb, lightToastAlpha] = parseRgba(glassLight["--liquid-glass-toast-bg"]);
        const [darkToastRgb, darkToastAlpha] = parseRgba(glassDark["--liquid-glass-toast-bg"]);
        const lightToastOverBlack = blend(lightToastRgb, [0, 0, 0], lightToastAlpha);
        const darkToastOverWhite = blend(darkToastRgb, [1, 1, 1], darkToastAlpha);
        expect(contrast(hslToRgb(resolveVar(light, "--popover-foreground")), lightToastOverBlack)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(hslToRgb(resolveVar(light, "--muted-foreground")), lightToastOverBlack)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(hexToRgb(toastLightVars["--content-link"]), lightToastOverBlack)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(hslToRgb(resolveVar(dark, "--popover-foreground")), darkToastOverWhite)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(hslToRgb(resolveVar(dark, "--muted-foreground")), darkToastOverWhite)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(hexToRgb(dark["--content-link"]), darkToastOverWhite)).toBeGreaterThanOrEqual(4.5);

        // Custom texture mode preserves AA >= 4.5 at default (12%) and threshold (20%) opacity
        const texture = parseVars("src/styles/theme-styles.css", 'html[data-theme-style="custom"]');
        const customTexLight = { ...light, ...styleLight, ...texture };
        const customTexDark = { ...dark, ...styleDark, ...texture, ...parseVars("src/styles/theme-styles.css", 'html.dark[data-theme-style="custom"]') };
        for (const opacity of [0.12, 0.2]) {
          const lightTex = blend([0, 0, 0], hslToRgb(resolveVar(customTexLight, "--background")), opacity);
          const darkTex = blend([1, 1, 1], hslToRgb(resolveVar(customTexDark, "--background")), opacity);
          expect(contrast(hslToRgb(resolveVar(customTexLight, "--foreground")), lightTex)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(hslToRgb(resolveVar(customTexLight, "--muted-foreground")), lightTex)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(hexToRgb(customTexLight["--content-link"]), lightTex)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(hslToRgb(resolveVar(customTexDark, "--foreground")), darkTex)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(hslToRgb(resolveVar(customTexDark, "--muted-foreground")), darkTex)).toBeGreaterThanOrEqual(4.5);
          for (const key of ["--content-link", "--content-link-hover"]) {
            expect.soft(contrast(hexToRgb(customTexDark[key]), darkTex)).toBeGreaterThanOrEqual(4.5);
          }
        }
      });
    });
  });

  describe("fonts-ready", () => {
    describe("fonts-ready shared cache", () => {
      const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");

      afterEach(() => {
        resetFontsReadyForTests();
        if (originalFonts) {
          Object.defineProperty(document, "fonts", originalFonts);
        }
        vi.restoreAllMocks();
      });

      it("accesses document.fonts.ready only once while loading and never again after settling", async () => {
        let resolveReady!: () => void;
        const readyPromise = new Promise<void>((resolve) => {
          resolveReady = resolve;
        });
        const readyGetter = vi.fn(() => readyPromise);
        const mockFonts = {
          status: "loading" as const,
          get ready() {
            return readyGetter();
          },
        };
        Object.defineProperty(document, "fonts", { value: mockFonts, configurable: true });

        const cb1 = vi.fn();
        const cb2 = vi.fn();
        const cb3 = vi.fn();

        expect(areFontsReady()).toBe(false);
        const unsub1 = onFontsReady(cb1);
        const unsub2 = onFontsReady(cb2);
        onFontsReady(cb3);

        expect(readyGetter).toHaveBeenCalledTimes(1);

        unsub2();
        resolveReady();
        await readyPromise;
        await Promise.resolve();

        expect(cb1).toHaveBeenCalledTimes(1);
        expect(cb2).not.toHaveBeenCalled();
        expect(cb3).toHaveBeenCalledTimes(1);
        expect(areFontsReady()).toBe(true);

        const cb4 = vi.fn();
        const cb5 = vi.fn();
        onFontsReady(cb4);
        onFontsReady(cb5);
        unsub1();

        expect(readyGetter).toHaveBeenCalledTimes(1);
        expect(cb4).not.toHaveBeenCalled();
        expect(cb5).not.toHaveBeenCalled();
      });

      it("short-circuits immediately when document.fonts.status is already loaded without touching ready", () => {
        const readyGetter = vi.fn(() => Promise.resolve());
        const mockFonts = {
          status: "loaded" as const,
          get ready() {
            return readyGetter();
          },
        };
        Object.defineProperty(document, "fonts", { value: mockFonts, configurable: true });

        const cb = vi.fn();
        expect(areFontsReady()).toBe(true);
        onFontsReady(cb);
        onFontsReady(cb);

        expect(readyGetter).not.toHaveBeenCalled();
        expect(cb).not.toHaveBeenCalled();
      });

      it("re-arms once for dynamic loaded -> loading -> loaded font waves without polling ready while loaded", async () => {
        let status: FontFaceSetLoadStatus = "loaded";
        let resolveWave!: () => void;
        let wavePromise = new Promise<void>((resolve) => {
          resolveWave = resolve;
        });
        const readyGetter = vi.fn(() => wavePromise);
        const mockFonts = {
          get status() {
            return status;
          },
          get ready() {
            return readyGetter();
          },
        };
        Object.defineProperty(document, "fonts", { value: mockFonts, configurable: true });

        const cb0 = vi.fn();
        expect(areFontsReady()).toBe(true);
        onFontsReady(cb0);
        expect(readyGetter).not.toHaveBeenCalled();
        expect(cb0).not.toHaveBeenCalled();

        status = "loading";
        expect(areFontsReady()).toBe(false);
        const cb1 = vi.fn();
        const cb2 = vi.fn();
        onFontsReady(cb1);
        onFontsReady(cb2);
        expect(readyGetter).toHaveBeenCalledTimes(1);

        status = "loaded";
        resolveWave();
        await wavePromise;
        await Promise.resolve();

        expect(cb1).toHaveBeenCalledTimes(1);
        expect(cb2).toHaveBeenCalledTimes(1);
        expect(areFontsReady()).toBe(true);

        const cb3 = vi.fn();
        onFontsReady(cb3);
        expect(readyGetter).toHaveBeenCalledTimes(1);
        expect(cb3).not.toHaveBeenCalled();

        wavePromise = new Promise<void>((resolve) => {
          resolveWave = resolve;
        });
        status = "loading";
        const cb4 = vi.fn();
        onFontsReady(cb4);
        expect(readyGetter).toHaveBeenCalledTimes(2);
        status = "loaded";
        resolveWave();
        await wavePromise;
        await Promise.resolve();
        expect(cb4).toHaveBeenCalledTimes(1);
      });

      it("handles missing document.fonts safely", () => {
        Object.defineProperty(document, "fonts", { value: undefined, configurable: true });

        const cb = vi.fn();
        expect(areFontsReady()).toBe(true);
        const unsub = onFontsReady(cb);
        unsub();

        expect(cb).not.toHaveBeenCalled();
      });

      it("settles cleanly without throwing when document.fonts.ready rejects", async () => {
        const readyGetter = vi.fn(() => Promise.reject(new Error("font load failed")));
        Object.defineProperty(document, "fonts", {
          configurable: true,
          value: {
            status: "loading" as const,
            get ready() {
              return readyGetter();
            },
          },
        });

        const cb = vi.fn();
        onFontsReady(cb);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(readyGetter).toHaveBeenCalledTimes(1);
        expect(cb).not.toHaveBeenCalled();
        expect(areFontsReady()).toBe(true);

        onFontsReady(cb);
        expect(readyGetter).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe("vite-config", () => {
  describe("vite config", () => {
    it("pre-bundles overlay and diagram worker deps and guards entry lazy feature imports", () => {
      const config = webuiConfig({ command: "serve", mode: "test" });
      expect(config.optimizeDeps?.include).toContain("@radix-ui/react-dialog");
      expect(config.optimizeDeps?.exclude ?? []).not.toContain("@radix-ui/react-dialog");
      expect(config.optimizeDeps?.include).toEqual(expect.arrayContaining([
        "pele/lazy", "saxes", "css-tree/parser", "css-tree/walker", "css-tree/generator",
      ]));

      expect(entryLazyFeatureImports(["assets/react-vendor-abc.js"])).toEqual([]);
      expect(entryLazyFeatureImports([
        "assets/markdown-vendor-abc.js",
        "assets/HighlightedCode-def.js",
        "assets/code-highlighter-ghi.js",
        "assets/PierreFileDiff-jkl.js",
        "assets/katex-mno.js",
        "assets/MermaidBlock-pqr.js",
        "assets/motion-features-stu.js",
        "assets/PairingCodePopup-vwx.js",
        "assets/HostSwitcherView-yz0.js",
        "assets/ThreadConversationViewport-123.js",
        "assets/UpdateFlowDialog-456.js",
      ])).toEqual([
        "assets/markdown-vendor-abc.js",
        "assets/HighlightedCode-def.js",
        "assets/code-highlighter-ghi.js",
        "assets/PierreFileDiff-jkl.js",
        "assets/katex-mno.js",
        "assets/MermaidBlock-pqr.js",
        "assets/motion-features-stu.js",
        "assets/PairingCodePopup-vwx.js",
        "assets/HostSwitcherView-yz0.js",
        "assets/ThreadConversationViewport-123.js",
        "assets/UpdateFlowDialog-456.js",
      ]);

      expect(entryForbiddenModules([
        "/repo/webui/src/App.tsx",
        "/repo/webui/src/channel-plugins/metadata.ts",
        "/repo/webui/src/channel-plugins/registry.ts",
        "/repo/nanobot/channels/telegram/webui/index.tsx",
        "/repo/webui/node_modules/motion-dom/dist/es/projection/node/create-projection-node.mjs",
        "/repo/webui/src/components/pairing/PairingCodePopup.tsx",
        "/repo/webui/src/providers/UpdateFlowDialog.tsx",
      ])).toEqual([
        "/repo/webui/src/channel-plugins/registry.ts",
        "/repo/nanobot/channels/telegram/webui/index.tsx",
        "/repo/webui/node_modules/motion-dom/dist/es/projection/node/create-projection-node.mjs",
        "/repo/webui/src/components/pairing/PairingCodePopup.tsx",
        "/repo/webui/src/providers/UpdateFlowDialog.tsx",
      ]);

      expect(threadShellForbiddenModules([
        "/repo/webui/src/components/thread/ThreadShell.tsx",
        "/repo/webui/src/components/thread/WelcomeThreadViewport.tsx",
        "/repo/webui/src/components/thread/ThreadConversationViewport.tsx",
        "/repo/webui/src/components/thread/activity/TrajectoryTimeline.tsx",
        "/repo/webui/src/components/PreviewPane.tsx",
        "/repo/webui/src/components/thread/ContextInspector.tsx",
      ])).toEqual([
        "/repo/webui/src/components/thread/ThreadConversationViewport.tsx",
        "/repo/webui/src/components/thread/activity/TrajectoryTimeline.tsx",
        "/repo/webui/src/components/PreviewPane.tsx",
        "/repo/webui/src/components/thread/ContextInspector.tsx",
      ]);
    });

    it("compresses finalized files after Rollup writes the bundle", async () => {
      const plugin = gzipWebuiAssets();
      const outputDir = mkdtempSync(path.join(tmpdir(), "nanobot-vite-gzip-"));
      const assetPath = path.join(outputDir, "assets", "index-final.js");
      const finalized = Buffer.from(
        "const __vite__mapDeps = ['assets/lazy-feature.js'];\n".repeat(200),
      );
      const build = await rollup({
        input: "virtual-entry",
        plugins: [
          {
            name: "fixture-entry",
            resolveId: (id) => id === "virtual-entry" ? id : null,
            load: (id) => id === "virtual-entry" ? 'console.log("stale in-memory bytes");' : null,
          },
          {
            name: "finalize-on-disk",
            writeBundle: {
              sequential: true,
              handler() { writeFileSync(assetPath, finalized); },
            },
          },
          plugin,
        ],
      });
      try {
        await build.write({ dir: outputDir, format: "es", entryFileNames: "assets/index-final.js" });
        expect(gunzipSync(readFileSync(`${assetPath}.gz`))).toEqual(finalized);
      } finally {
        await build.close();
        rmSync(outputDir, { recursive: true, force: true });
      }
    });

    it("assigns manual chunks for locales, core React, markdown vendors, and lazy renderers", () => {
      expect(webuiManualChunk("/repo/webui/src/i18n/locales/en/common.json")).toBe("locale-en");
      expect(webuiManualChunk("/repo/nanobot/channels/slack/webui/locales/en.json")).toBe("locale-en");
      expect(webuiManualChunk("/repo/nanobot/channels/slack/webui/locales/zh-CN.json")).toBe("locale-zh-CN");
      expect(webuiManualChunk("\0virtual:nanobot-channel-locales/en")).toBe("locale-en");
      expect(webuiManualChunk("\0virtual:nanobot-channel-locales/zh-CN")).toBe("locale-zh-CN");
      expect(webuiManualChunk("\0virtual:nanobot-command-palette/en")).toBe("locale-en");
      expect(webuiManualChunk("\0virtual:nanobot-command-palette/ru")).toBe("locale-ru");
      expect(webuiManualChunk("/repo/node_modules/rehype-katex/index.js")).toBe("markdown-math");
      expect(webuiManualChunk("/repo/webui/src/lib/markdown-math.ts")).toBe("markdown-math");
      expect(webuiManualChunk("/repo/node_modules/micromark-extension-math/lib/html.js")).toBe("markdown-math");
      expect(webuiManualChunk("/repo/webui/src/lib/clipboard.ts")).toBe("clipboard");

      expect(webuiManualChunk("/repo/node_modules/react/index.js")).toBe("react-vendor");
      expect(webuiManualChunk("/repo/node_modules/react-dom/client.js")).toBe("react-vendor");
      expect(webuiManualChunk("/repo/node_modules/scheduler/index.js")).toBe("react-vendor");
      expect(webuiManualChunk("/repo/node_modules/clsx/dist/clsx.mjs")).toBe("react-vendor");
      expect(webuiManualChunk("\0vite/preload-helper.js")).toBe("react-vendor");

      expect(webuiManualChunk("/repo/node_modules/hast-util-to-jsx-runtime/lib/index.js")).toBe("markdown-vendor");
      expect(webuiManualChunk("/repo/webui/src/components/markdown-diagrams/context.tsx")).toBeUndefined();
      expect(webuiManualChunk("/repo/node_modules/streamdown/dist/index.js")).toBe("markdown-vendor");
      expect(webuiManualChunk("/repo/node_modules/remend/dist/index.js")).toBe("markdown-vendor");

      expect(webuiManualChunk("/repo/node_modules/streamdown/dist/mermaid-ABC.js")).toBe("markdown-diagrams");
      expect(webuiManualChunk("/repo/node_modules/streamdown/dist/highlighted-body-ABC.js")).toBe("markdown-code");
      expect(webuiManualChunk("/repo/node_modules/@shikijs/langs/dist/ini.mjs")).toBeUndefined();
    });

    it("blocks production builds whose emitted CSS contains ungated pointer focus rings", async () => {
      const runBuild = async (css: string) => {
        const build = await rollup({
          input: "virtual-entry",
          plugins: [
            {
              name: "fixture-css-bundle",
              resolveId: (id) => id === "virtual-entry" ? id : null,
              load: (id) => id === "virtual-entry" ? "export const ok = true;" : null,
              generateBundle() {
                this.emitFile({ type: "asset", fileName: "assets/index.css", source: css });
              },
            },
            guardFocusModalityCss(),
          ],
        });
        try {
          await build.generate({ format: "es" });
        } finally {
          await build.close();
        }
      };

      await expect(runBuild(
        ":where(:root:not([data-focus-modality=pointer])) .row:focus-visible { box-shadow: inset 0 0 0 2px black; }\n"
        + "@media (forced-colors: active) { .row:focus-within { outline: 2px solid Highlight; } }",
      )).resolves.toBeUndefined();

      await expect(runBuild(
        ".session-search-input:focus-within { box-shadow: inset 0 0 0 2px black; }",
      )).rejects.toThrow("Ungated pointer focus ring(s) detected in compiled CSS");
    });
  });
});

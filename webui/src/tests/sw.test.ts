import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

// Vitest runs with the webui/ directory as the working directory.
const SW_SCRIPT = readFileSync(resolve(process.cwd(), "public/sw.js"), "utf8");

const ORIGIN = "https://nanobot.test";
const CACHE_NAME = "nanobot-static-v2";
const ICON_CACHE_NAME = "nanobot-icons-v1";
const ICON_CACHE_LIMIT = 128;

class FakeCacheStore {
  entries = new Map<string, Response>();

  private key(input: Request | string): string {
    return new URL(typeof input === "string" ? input : input.url, ORIGIN).href;
  }

  async addAll(urls: string[]): Promise<void> {
    for (const url of urls) {
      this.entries.set(this.key(url), new Response("ok"));
    }
  }

  async match(input: Request | string): Promise<Response | undefined> {
    return this.entries.get(this.key(input));
  }

  async put(input: Request | string, response: Response): Promise<void> {
    this.entries.set(this.key(input), response);
  }

  async delete(input: Request | string): Promise<boolean> {
    return this.entries.delete(this.key(input));
  }

  async keys(): Promise<Request[]> {
    return [...this.entries.keys()].map((url) => new Request(url));
  }
}

interface LoadedSw {
  store: FakeCacheStore;
  iconStore: FakeCacheStore;
  deletedCacheNames: string[];
  fetchMock: ReturnType<typeof vi.fn>;
  skipWaitingMock: ReturnType<typeof vi.fn>;
  claimMock: ReturnType<typeof vi.fn>;
  showNotification: ReturnType<typeof vi.fn>;
  matchClients: ReturnType<typeof vi.fn>;
  openWindow: ReturnType<typeof vi.fn>;
  noticeStore: FakeCacheStore;
  fire: (type: string, event?: Record<string, unknown>) => Promise<void>;
}

function loadSw(noticeStore = new FakeCacheStore()): LoadedSw {
  const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
  const skipWaitingMock = vi.fn();
  const claimMock = vi.fn();
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const matchClients = vi.fn().mockResolvedValue([]);
  const openWindow = vi.fn().mockResolvedValue(null);
  const self = {
    location: { origin: ORIGIN },
    skipWaiting: skipWaitingMock,
    clients: { claim: claimMock, matchAll: matchClients, openWindow },
    registration: { showNotification },
    addEventListener: (type: string, cb: (event: Record<string, unknown>) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), cb]);
    },
  };
  const store = new FakeCacheStore();
  const iconStore = new FakeCacheStore();
  const stores = new Map<string, FakeCacheStore>([
    [CACHE_NAME, store],
    [ICON_CACHE_NAME, iconStore],
    ["nanobot-notification-receipts-v1", noticeStore],
  ]);
  const deletedCacheNames: string[] = [];
  const caches = {
    open: vi.fn(async (name: string) => {
      const existing = stores.get(name);
      if (existing) return existing;
      const created = new FakeCacheStore();
      stores.set(name, created);
      return created;
    }),
    match: vi.fn(async (input: Request | string) => {
      for (const cache of stores.values()) {
        const response = await cache.match(input);
        if (response) return response;
      }
      return undefined;
    }),
    keys: vi.fn(async () => [
      CACHE_NAME,
      ICON_CACHE_NAME,
      "nanobot-static-v1",
      "nanobot-icons-v0",
      "other-app-cache",
    ]),
    delete: vi.fn(async (name: string) => {
      deletedCacheNames.push(name);
      stores.delete(name);
      return true;
    }),
  };
  const fetchMock = vi.fn();
  new Function("self", "caches", "fetch", SW_SCRIPT)(self, caches, fetchMock);

  const fire = async (type: string, event: Record<string, unknown> = {}) => {
    for (const cb of listeners.get(type) ?? []) {
      let waitPromise: Promise<unknown> = Promise.resolve();
      const wrapped = {
        ...event,
        waitUntil: (promise: Promise<unknown>) => {
          waitPromise = promise;
        },
      };
      await cb(wrapped);
      await waitPromise;
    }
  };

  return {
    store,
    iconStore,
    deletedCacheNames,
    fetchMock,
    skipWaitingMock,
    claimMock,
    showNotification,
    matchClients,
    openWindow,
    noticeStore,
    fire,
  };
}

describe("browser notification worker", () => {
  const source = { id: "tab-1", url: `${ORIGIN}/?token=private` };
  const url = `${ORIGIN}/#/chat/websocket%3Aone`;
  const data = { type: "nanobot:notify", key: "turn-1", body: "Task completed", url };
  async function send(sw: LoadedSw, overrides = {}) {
    const reply = vi.fn();
    await sw.fire("message", { data: { ...data, ...overrides }, source, ports: [{ postMessage: reply }] });
    return reply;
  }

  it("handles notification probes, deduplication across restarts, title validation, display recovery, and visibility suppression", async () => {
    const probeSw = loadSw();
    const probeReply = await send(probeSw, { type: "nanobot:notification-probe" });
    expect(probeReply).toHaveBeenCalledWith("ready");
    expect(probeSw.showNotification).not.toHaveBeenCalled();

    const dedupeSw = loadSw();
    const replies = await Promise.all([send(dedupeSw), send(dedupeSw)]);
    expect(dedupeSw.showNotification).toHaveBeenCalledOnce();
    expect(replies[0]).toHaveBeenCalledWith("submitted");
    expect(replies[1]).toHaveBeenCalledWith("skipped");
    const restarted = loadSw(dedupeSw.noticeStore);
    expect(await send(restarted)).toHaveBeenCalledWith("skipped");
    expect(restarted.showNotification).not.toHaveBeenCalled();
    expect(dedupeSw.showNotification).toHaveBeenCalledWith("nanobot", expect.objectContaining({
      body: "Task completed", data: { url, clientId: "tab-1" },
    }));

    const titleSw = loadSw();
    expect(await send(titleSw, { key: "turn-title", title: "Weather in Nanjing", body: "17.5°C" })).toHaveBeenCalledWith("submitted");
    expect(titleSw.showNotification).toHaveBeenLastCalledWith("Weather in Nanjing", expect.objectContaining({ body: "17.5°C" }));
    expect(await send(titleSw, { key: "turn-blank-title", title: "   ", body: "Done" })).toHaveBeenCalledWith("submitted");
    expect(titleSw.showNotification).toHaveBeenLastCalledWith("nanobot", expect.objectContaining({ body: "Done" }));
    expect(await send(titleSw, { key: "turn-long-title", title: "x".repeat(161) })).toHaveBeenCalledWith("displayFailed");
    expect(await send(titleSw, { key: "turn-bad-title", title: 123 })).toHaveBeenCalledWith("displayFailed");
    expect(titleSw.showNotification).toHaveBeenCalledTimes(2);

    const recoverSw = loadSw();
    recoverSw.showNotification.mockRejectedValueOnce(new TypeError("unsupported display"));
    expect(await send(recoverSw)).toHaveBeenCalledWith("displayFailed");
    expect(await send(recoverSw)).toHaveBeenCalledWith("submitted");

    const visibleSw = loadSw();
    visibleSw.matchClients.mockResolvedValue([{ visibilityState: "visible" }]);
    expect(await send(visibleSw)).toHaveBeenCalledWith("skipped");
    expect(visibleSw.showNotification).not.toHaveBeenCalled();
    expect(await send(visibleSw, { key: "test-1", test: true })).toHaveBeenCalledWith("submitted");
  });

  it("routes notification clicks to safe targets, focuses the originating tab, and rejects unsafe destinations", async () => {
    const testSw = loadSw();
    for (const section of ["notifications", "appearance"]) {
      const target = `${ORIGIN}/#/settings?section=${section}`;
      expect(await send(testSw, { test: true, key: section, url: target }), section).toHaveBeenCalledWith("submitted");
      await testSw.fire("notificationclick", { notification: { close: vi.fn(), data: { url: target } } });
      expect(testSw.openWindow, section).toHaveBeenLastCalledWith(target);
    }

    for (const unsafe of [
      "https://evil.test/#/chat/one",
      `${ORIGIN}/?token=secret#/chat/one`,
      `${ORIGIN}/admin`,
      "https://user:pass@nanobot.test/#/chat/one",
    ]) {
      const sw = loadSw();
      expect(await send(sw, { url: unsafe }), unsafe).toHaveBeenCalledWith("displayFailed");
      await sw.fire("notificationclick", { notification: { close: vi.fn(), data: { url: unsafe } } });
      expect(sw.showNotification, unsafe).not.toHaveBeenCalled();
      expect(sw.openWindow, unsafe).not.toHaveBeenCalled();
    }

    const focusSw = loadSw();
    const tab = { id: "tab-1", frameType: "top-level", postMessage: vi.fn(), focus: vi.fn().mockResolvedValue(null) };
    focusSw.matchClients.mockResolvedValue([tab]);
    const close = vi.fn();
    await focusSw.fire("notificationclick", { notification: { close, data: { url, clientId: "tab-1" } } });
    expect(close).toHaveBeenCalledOnce();
    expect(tab.postMessage).toHaveBeenCalledWith({ type: "nanobot:notification-click", url });
    expect(tab.focus).toHaveBeenCalledOnce();
    expect(focusSw.openWindow).not.toHaveBeenCalled();

    const closedSourceSw = loadSw();
    const oldTab = { id: "old-page", frameType: "top-level", postMessage: vi.fn(), focus: vi.fn() };
    closedSourceSw.matchClients.mockResolvedValue([oldTab]);
    await closedSourceSw.fire("notificationclick", { notification: { close: vi.fn(), data: { url, clientId: "closed" } } });
    expect(closedSourceSw.openWindow).toHaveBeenCalledWith(url);
    expect(oldTab.postMessage).not.toHaveBeenCalled();
    expect(oldTab.focus).not.toHaveBeenCalled();

    const tempSw = loadSw();
    await tempSw.fire("notificationclick", { notification: { close: vi.fn(), data: { url, clientId: "closed" } } });
    expect(tempSw.openWindow).toHaveBeenCalledWith(url);
    await tempSw.fire("notificationclick", { notification: { close: vi.fn(), data: { url: `${ORIGIN}/#/temporary/one`, clientId: "closed" } } });
    expect(tempSw.openWindow).toHaveBeenLastCalledWith("/#/new");
  });
});

function indexHtml(assetPaths: string[]): Response {
  const refs = assetPaths
    .map(
      (path) =>
        `<script type="module" crossorigin src="${path}"></script><link rel="stylesheet" crossorigin href="${path}">`,
    )
    .join("");
  return new Response(`<!doctype html><html><head>${refs}</head></html>`);
}

function fetchEvent(url: string, init?: RequestInit) {
  const respondWith = vi.fn();
  const event = {
    request: new Request(url, init),
    respondWith,
  };
  return { event, respondWith };
}

function imageRequest(url: string, init?: RequestInit): Request {
  const request = new Request(url, init);
  Object.defineProperty(request, "destination", { value: "image" });
  return request;
}

function opaqueImageResponse(body = "icon bytes"): Response {
  const response = new Response(body);
  Object.defineProperty(response, "type", { value: "opaque" });
  return response;
}

describe("service worker", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("precaches shell assets on install and prunes stale caches and unreferenced entries on activate", async () => {
    const sw = loadSw();
    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const document = new DOMParser().parseFromString(html, "text/html");
    const manifest = document.querySelector('link[rel="manifest"]')!.getAttribute("href")!;
    const manifestUrl = new URL(manifest, ORIGIN).href;

    await sw.fire("install");
    expect(sw.skipWaitingMock).toHaveBeenCalledTimes(1);
    expect(sw.store.entries.has(`${ORIGIN}/`)).toBe(true);
    expect(sw.store.entries.has(manifestUrl)).toBe(true);
    expect(sw.store.entries.has(`${ORIGIN}/asset-manifest.json`)).toBe(true);

    await sw.store.put(`${ORIGIN}/`, indexHtml(["/assets/index-v2.js", "/assets/index-v2.css"]));
    await sw.store.put(`${ORIGIN}/assets/index-v2.js`, new Response("v2"));
    await sw.store.put(`${ORIGIN}/assets/index-v2.css`, new Response("v2 css"));
    await sw.store.put(`${ORIGIN}/assets/lazy-v2.js`, new Response("lazy v2"));
    await sw.store.put(`${ORIGIN}/assets/index-v1.js`, new Response("v1"));
    await sw.store.put(`${ORIGIN}/assets/index-v1.css`, new Response("v1 css"));
    await sw.store.put(`${ORIGIN}/asset-manifest.json`, new Response(JSON.stringify({
      "src/main.tsx": {
        file: "assets/index-v2.js",
        css: ["assets/index-v2.css"],
      },
      "src/lazy.tsx": { file: "assets/lazy-v2.js", isDynamicEntry: true },
    })));

    await sw.fire("activate");
    expect(sw.deletedCacheNames).toEqual(["nanobot-static-v1", "nanobot-icons-v0"]);
    expect(sw.claimMock).toHaveBeenCalledTimes(1);
    expect(sw.store.entries.has(`${ORIGIN}/`)).toBe(true);
    expect(sw.store.entries.has(manifestUrl)).toBe(true);
    expect(sw.store.entries.has(`${ORIGIN}/asset-manifest.json`)).toBe(true);
    expect(sw.store.entries.has(`${ORIGIN}/assets/index-v2.js`)).toBe(true);
    expect(sw.store.entries.has(`${ORIGIN}/assets/index-v2.css`)).toBe(true);
    expect(sw.store.entries.has(`${ORIGIN}/assets/lazy-v2.js`)).toBe(true);
    expect(sw.store.entries.has(`${ORIGIN}/assets/index-v1.js`)).toBe(false);
    expect(sw.store.entries.has(`${ORIGIN}/assets/index-v1.css`)).toBe(false);
  });

  it("ignores dynamic endpoints, non-GET/cross-origin requests, referrerless icons, and arbitrary remote images", async () => {
    const sw = loadSw();
    const paths = [
      "/api/v1/models",
      "/auth/session",
      "/__nanobot/ws",
      "/__nanobot/socket.io",
      "/api/chat/completions",
      "/webui/bootstrap",
      "/webui/session/list",
      "/custom-token",
      "/mcp-oauth/callback",
    ];
    for (const path of paths) {
      const { event, respondWith } = fetchEvent(`${ORIGIN}${path}`);
      await sw.fire("fetch", event);
      expect(respondWith, path).not.toHaveBeenCalled();
    }

    const { event: postEvent, respondWith: post } = fetchEvent(`${ORIGIN}/assets/app.js`, { method: "POST" });
    await sw.fire("fetch", postEvent);
    expect(post).not.toHaveBeenCalled();

    const { event: crossEvent, respondWith: cross } = fetchEvent("https://other.test/assets/app.js");
    await sw.fire("fetch", crossEvent);
    expect(cross).not.toHaveBeenCalled();

    const noRefEvent = { request: imageRequest("https://docs.example/favicon.ico", { referrerPolicy: "no-referrer" }), respondWith: vi.fn() };
    await sw.fire("fetch", noRefEvent);
    expect(noRefEvent.respondWith).not.toHaveBeenCalled();

    const photoEvent = { request: imageRequest("https://media.example.test/private-photo.png"), respondWith: vi.fn() };
    await sw.fire("fetch", photoEvent);
    expect(photoEvent.respondWith).not.toHaveBeenCalled();
    expect(sw.fetchMock).not.toHaveBeenCalled();
    expect(sw.iconStore.entries.size).toBe(0);
  });

  it("caches public icons across page loads and evicts the oldest entry past the icon cache limit", async () => {
    for (const iconUrl of [
      "https://favicon.im/openai.com?larger=true",
      "https://www.google.com/s2/favicons?domain=openai.com&sz=64",
      "https://icons.duckduckgo.com/ip3/openai.com.ico",
      "https://telegram.org/favicon.ico",
    ]) {
      const sw = loadSw();
      sw.fetchMock.mockResolvedValue(opaqueImageResponse());

      const first = { request: imageRequest(iconUrl), respondWith: vi.fn() };
      await sw.fire("fetch", first);
      await first.respondWith.mock.calls[0][0];

      const second = { request: imageRequest(iconUrl), respondWith: vi.fn() };
      await sw.fire("fetch", second);
      await second.respondWith.mock.calls[0][0];

      expect(sw.fetchMock, iconUrl).toHaveBeenCalledTimes(1);
      expect(sw.iconStore.entries.has(iconUrl), iconUrl).toBe(true);
    }

    const boundedSw = loadSw();
    const oldestUrl = "https://www.google.com/s2/favicons?domain=oldest.test&sz=64";
    await boundedSw.iconStore.put(oldestUrl, opaqueImageResponse("oldest"));
    for (let index = 1; index < ICON_CACHE_LIMIT; index += 1) {
      await boundedSw.iconStore.put(
        `https://www.google.com/s2/favicons?domain=icon-${index}.test&sz=64`,
        opaqueImageResponse(String(index)),
      );
    }
    const newestUrl = "https://icons.duckduckgo.com/ip3/newest.test.ico";
    boundedSw.fetchMock.mockResolvedValue(opaqueImageResponse("newest"));
    const event = { request: imageRequest(newestUrl), respondWith: vi.fn() };
    await boundedSw.fire("fetch", event);
    await event.respondWith.mock.calls[0][0];

    expect(boundedSw.iconStore.entries.size).toBe(ICON_CACHE_LIMIT);
    expect(boundedSw.iconStore.entries.has(oldestUrl)).toBe(false);
    expect(boundedSw.iconStore.entries.has(newestUrl)).toBe(true);
  });

  it("handles static asset cache hits/misses, skips uncacheable Cache-Control responses, and clones network-first brand assets", async () => {
    const hitSw = loadSw();
    const cachedUrl = `${ORIGIN}/assets/index-a1b2c3.js`;
    await hitSw.store.put(cachedUrl, new Response("cached js"));
    const { event: hitEvent, respondWith: hitRespond } = fetchEvent(cachedUrl);
    await hitSw.fire("fetch", hitEvent);
    const hitResponse = (await hitRespond.mock.calls[0][0]) as Response;
    expect(hitResponse).toBeDefined();
    expect(await hitResponse.text()).toBe("cached js");
    expect(hitSw.fetchMock).not.toHaveBeenCalled();

    const missSw = loadSw();
    const missUrl = `${ORIGIN}/assets/index-x9y8z7.js`;
    const missRequest = new Request(missUrl);
    missSw.fetchMock.mockResolvedValue(new Response("fresh js"));
    const missEvent = { request: missRequest, respondWith: vi.fn() };
    await missSw.fire("fetch", missEvent);
    const missResponse = (await missEvent.respondWith.mock.calls[0][0]) as Response;
    expect(await missResponse.text()).toBe("fresh js");
    expect(missSw.fetchMock).toHaveBeenCalledWith(missRequest);
    expect(missSw.store.entries.has(missUrl)).toBe(true);

    for (const cacheControl of ["private", "no-cache", "no-store"]) {
      const sw = loadSw();
      const tokenUrl = `${ORIGIN}/assets/custom-token`;
      const originalRequest = new Request(tokenUrl);
      sw.fetchMock.mockResolvedValue(
        new Response('{"token":"short-lived"}', {
          headers: {
            "Cache-Control": cacheControl,
            "Content-Type": "application/json",
          },
        }),
      );
      const event = { request: originalRequest, respondWith: vi.fn() };
      await sw.fire("fetch", event);
      const response = (await event.respondWith.mock.calls[0][0]) as Response;
      expect(await response.json(), cacheControl).toEqual({ token: "short-lived" });
      expect(sw.store.entries.has(tokenUrl), cacheControl).toBe(false);
    }

    const brandSw = loadSw();
    const brandUrl = `${ORIGIN}/brand/nanobot_icon_192.png`;
    const brandRequest = new Request(brandUrl);
    brandSw.fetchMock.mockResolvedValue(new Response("png bytes"));
    const brandEvent = { request: brandRequest, respondWith: vi.fn() };
    await brandSw.fire("fetch", brandEvent);
    const brandResponse = (await brandEvent.respondWith.mock.calls[0][0]) as Response;
    expect(await brandResponse.text()).toBe("png bytes");
    expect(brandSw.fetchMock).toHaveBeenCalledWith(brandRequest);
    expect(brandSw.store.entries.has(brandUrl)).toBe(true);

    const cloneSw = loadSw();
    const cloneRequest = new Request(`${ORIGIN}/brand/nanobot_icon_192.png`);
    let browserOwnsBody = false;
    let clonedBeforeBrowser = false;
    const response = {
      ok: true,
      clone: vi.fn(() => {
        clonedBeforeBrowser = !browserOwnsBody;
        return new Response("cached png bytes");
      }),
    } as unknown as Response;
    cloneSw.fetchMock.mockResolvedValue(response);
    const respondWith = vi.fn((pending: Promise<Response>) => {
      void pending.then(() => {
        browserOwnsBody = true;
      });
    });
    await cloneSw.fire("fetch", { request: cloneRequest, respondWith });
    expect(clonedBeforeBrowser).toBe(true);
    expect(response.clone).toHaveBeenCalledTimes(1);
  });

  it("serves navigation network-first, prunes on shell refresh, and falls back to cached shell for offline root and deep links", async () => {
    const sw = loadSw();
    await sw.store.put(`${ORIGIN}/`, indexHtml(["/assets/index-v2.js"]));
    await sw.store.put(`${ORIGIN}/assets/index-v2.js`, new Response("v2"));
    await sw.store.put(`${ORIGIN}/assets/index-v1.js`, new Response("v1"));

    sw.fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const offlineEvent = { request: new Request(`${ORIGIN}/`), respondWith: vi.fn() };
    await sw.fire("fetch", offlineEvent);
    const offlineResponse = (await offlineEvent.respondWith.mock.calls[0][0]) as Response;
    expect(await offlineResponse.text()).toContain("assets/index-v2.js");

    const deepLinkSw = loadSw();
    await deepLinkSw.store.put(`${ORIGIN}/`, indexHtml(["/assets/index-v2.js"]));
    deepLinkSw.fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const deepLinkRequest = new Request(`${ORIGIN}/settings`);
    Object.defineProperty(deepLinkRequest, "mode", { value: "navigate" });
    const deepLinkEvent = { request: deepLinkRequest, respondWith: vi.fn() };
    await deepLinkSw.fire("fetch", deepLinkEvent);
    const deepLinkResponse = (await deepLinkEvent.respondWith.mock.calls[0][0]) as Response;
    expect(await deepLinkResponse.text()).toContain("assets/index-v2.js");

    const freshShell = indexHtml(["/assets/index-v3.js"]);
    sw.fetchMock.mockImplementation((input: Request | string) => {
      const url = new URL(typeof input === "string" ? input : input.url, ORIGIN);
      if (url.pathname === "/asset-manifest.json") {
        return Promise.resolve(new Response(JSON.stringify({
          "src/main.tsx": { file: "assets/index-v3.js" },
        })));
      }
      return Promise.resolve(freshShell.clone());
    });
    const onlineEvent = { request: new Request(`${ORIGIN}/`), respondWith: vi.fn() };
    await sw.fire("fetch", onlineEvent);
    const onlineResponse = (await onlineEvent.respondWith.mock.calls[0][0]) as Response;
    expect(await onlineResponse.text()).toContain("assets/index-v3.js");
    expect(sw.store.entries.has(`${ORIGIN}/`)).toBe(true);
    expect(sw.store.entries.has(`${ORIGIN}/assets/index-v1.js`)).toBe(false);
    expect(sw.store.entries.has(`${ORIGIN}/assets/index-v2.js`)).toBe(false);
  });
});

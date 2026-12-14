import { afterEach, describe, expect, it, vi } from "vitest";

import { getToolsCatalog, invalidateToolsCatalog, TOOLS_CATALOG_TTL_MS } from "@/lib/tools-catalog-cache";
import type { AppsPayload, McpPresetsPayload } from "@/lib/types";

const apps: AppsPayload = { items: [] };
const mcp: McpPresetsPayload = { presets: [], installed_count: 0 };
const response = (payload: unknown) => new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("tools catalog cache", () => {
  it("isolates host clients and changed credentials, including late responses", async () => {
    const client = {};
    const old = getToolsCatalog(client, "old-token");
    const pending = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => pending.promise));
    const loading = old.loadApps();
    const next = getToolsCatalog(client, "new-token");
    const otherHost = getToolsCatalog({}, "old-token");
    pending.resolve(response(apps));
    await loading;
    expect(old.getSnapshot().catalog).toEqual(apps);
    expect(next.getSnapshot().catalog).toBeNull();
    expect(otherHost.getSnapshot().catalog).toBeNull();
    expect(getToolsCatalog(client, "old-token").getSnapshot().catalog).toBeNull();
    expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toEqual({ Authorization: "Bearer old-token" });
  });

  it("deduplicates in-flight reads and does not overwrite mutation payloads with older GETs", async () => {
    const client = {};
    const cache = getToolsCatalog(client, "token");
    const appsRead = deferred<Response>();
    const mcpRead = deferred<Response>();
    const fetch = vi.fn((url: string) => url.endsWith("/apps") ? appsRead.promise : mcpRead.promise);
    vi.stubGlobal("fetch", fetch);
    const chat = cache.requestMcpPresets(true);
    const first = cache.loadApps();
    expect(cache.loadApps()).toBe(first);
    const changed = { ...apps, plugin_server_icons: { docs: [] } };
    cache.setApps(changed);
    appsRead.resolve(response(apps));
    mcpRead.resolve(response(mcp));
    await Promise.all([first, chat]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(cache.getSnapshot()).toMatchObject({ catalog: changed, mcpPresets: { plugin_server_icons: { docs: [] } } });
  });

  it("retains expired and invalidated data, but refreshes it rather than treating it as fresh", async () => {
    const client = {};
    const cache = getToolsCatalog(client, "token");
    cache.setApps(apps);
    expect(cache.appsFresh()).toBe(true);
    expect(cache.mcpFresh()).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + TOOLS_CATALOG_TTL_MS);
    expect(cache.appsFresh()).toBe(false);
    expect(cache.mcpFresh()).toBe(false);
    cache.setApps(apps);
    invalidateToolsCatalog(client);
    expect(cache.appsFresh()).toBe(false);
    expect(cache.mcpFresh()).toBe(false);
    expect(cache.getSnapshot()).toMatchObject({ catalog: apps, mcpPresets: { presets: [] } });
    vi.stubGlobal("fetch", vi.fn(async () => response(apps)));
    await Promise.all([cache.loadApps(), cache.requestMcpPresets(true)]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cache.appsFresh()).toBe(true);
    expect(cache.mcpFresh()).toBe(true);
  });

  it("cools down failed background MCP reads only on the affected gateway", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const cache = getToolsCatalog({}, "token");
    await expect(cache.loadMcpPresets()).rejects.toThrow("offline");
    await cache.requestMcpPresets(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(getToolsCatalog({}, "token").requestMcpPresets(false)).rejects.toThrow("offline");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + TOOLS_CATALOG_TTL_MS);
    await expect(cache.requestMcpPresets(false)).rejects.toThrow("offline");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not surface an older GET failure after a mutation has succeeded", async () => {
    const cache = getToolsCatalog({}, "token");
    let reject!: (reason: Error) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((_, fail) => { reject = fail; })));
    const loading = cache.loadMcpPresets();
    cache.setMcpPresets(mcp);
    reject(new Error("old read failed"));
    await expect(loading).resolves.toBeUndefined();
    expect(cache.getSnapshot().mcpPresets).toEqual(mcp);
  });

  it("leaves failures retryable and preserves stale payloads on a refresh failure", async () => {
    const cache = getToolsCatalog({}, "token");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(response(apps)).mockRejectedValueOnce(new Error("offline")));
    await expect(cache.loadApps()).rejects.toThrow("offline");
    expect(cache.getSnapshot().catalog).toBeNull();
    expect(cache.appsFresh()).toBe(false);
    await cache.loadApps();
    cache.invalidate();
    await expect(cache.loadApps()).rejects.toThrow("offline");
    expect(cache.getSnapshot().catalog).toEqual(apps);
    expect(cache.appsFresh()).toBe(false);
  });
});

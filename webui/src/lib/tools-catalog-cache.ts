import { fetchCliApps, fetchMcpPresets } from "./api";
import type { CliAppsPayload, McpPresetsPayload } from "./types";
export const TOOLS_CATALOG_TTL_MS = 30_000;
type CatalogSnapshot = { cliApps: CliAppsPayload | null; mcpPresets: McpPresetsPayload | null; invalidation: number };
function createToolsCatalog(token: string) {
  let snapshot: CatalogSnapshot = { cliApps: null, mcpPresets: null, invalidation: 0 };
  let mcpRetryAfter = 0, pendingRecheckAfter = 0;
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach(l => l());
  function createSlot<K extends "cliApps" | "mcpPresets">(
    key: K, read: (t: string) => Promise<NonNullable<CatalogSnapshot[K]>>,
    onSet?: () => void, onError?: () => void,
  ) {
    let updated = 0, revision = 0, request: Promise<void> | null = null;
    const set = (value: NonNullable<CatalogSnapshot[K]>) => {
      revision++;
      onSet?.();
      updated = Date.now();
      snapshot = { ...snapshot, [key]: value };
      publish();
    };
    return {
      set,
      get request() { return request; },
      fresh: () => snapshot[key] !== null && Date.now() - updated < TOOLS_CATALOG_TTL_MS,
      reset() { updated = -Infinity; revision++; request = null; },
      load(): Promise<void> {
        if (request) return request;
        const rev = revision;
        const next = read(token).then(
          payload => { if (rev === revision) set(payload); },
          error => { if (rev === revision) { onError?.(); throw error; } },
        ).finally(() => { if (request === next) request = null; });
        return request = next;
      },
    };
  }
  const cli = createSlot("cliApps", fetchCliApps);
  const mcp = createSlot("mcpPresets", fetchMcpPresets, () => { mcpRetryAfter = 0; }, () => { mcpRetryAfter = Date.now() + TOOLS_CATALOG_TTL_MS; });
  const invalidateMcp = () => { mcp.reset(); pendingRecheckAfter = mcpRetryAfter = 0; };
  const bumpInvalidation = () => { snapshot = { ...snapshot, invalidation: snapshot.invalidation + 1 }; publish(); };
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setCliApps: cli.set,
    setMcpPresets: mcp.set,
    invalidate() { cli.reset(); invalidateMcp(); bumpInvalidation(); },
    invalidateMcpPresets() { invalidateMcp(); bumpInvalidation(); },
    cliFresh: cli.fresh,
    mcpFresh: mcp.fresh,
    loadCliApps: cli.load,
    loadMcpPresets: mcp.load,
    async requestMcpPresets(userRequested: boolean): Promise<void> {
      if (mcp.request) return mcp.request;
      const now = Date.now();
      if (!userRequested && now < mcpRetryAfter) return;
      if (mcp.fresh()) {
        if (userRequested || now < pendingRecheckAfter || !snapshot.mcpPresets?.presets.some(
          p => p.runtime_status === "connecting" && !p.icons?.length,
        )) return;
        pendingRecheckAfter = now + TOOLS_CATALOG_TTL_MS;
      }
      return mcp.load();
    },
  };
}
const catalogs = new WeakMap<object, { token: string; catalog: ToolsCatalog }>();
export type ToolsCatalog = ReturnType<typeof createToolsCatalog>;
export function getToolsCatalog(client: object, token: string): ToolsCatalog {
  const existing = catalogs.get(client);
  if (existing?.token === token) return existing.catalog;
  const catalog = createToolsCatalog(token);
  catalogs.set(client, { token, catalog });
  return catalog;
}
export const invalidateToolsCatalog = (client: object): void => { catalogs.get(client)?.catalog.invalidate(); };

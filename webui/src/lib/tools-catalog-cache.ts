import { fetchApps, fetchMcpPresets } from "./api";
import type { AppsPayload, McpPresetsPayload } from "./types";

type McpMetadata = Pick<McpPresetsPayload, "presets" | "plugin_server_icons">;

export const TOOLS_CATALOG_TTL_MS = 30_000;

function createToolsCatalog(token: string) {
  let snapshot: { catalog: AppsPayload | null; mcpPresets: McpMetadata | null; invalidation: number } = {
    catalog: null, mcpPresets: null, invalidation: 0,
  };
  let appsUpdated = 0;
  let mcpUpdated = 0;
  let appsRevision = 0;
  let mcpRevision = 0;
  let mcpRetryAfter = 0;
  let pendingRecheckAfter = 0;
  let appsRequest: Promise<void> | null = null;
  let mcpRequest: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach(listener => listener());
  const setMcpPresets = (mcpPresets: McpMetadata) => {
    mcpRevision++;
    mcpRetryAfter = 0;
    mcpUpdated = Date.now();
    snapshot = { ...snapshot, mcpPresets };
    publish();
  };
  const setApps = (catalog: AppsPayload) => {
    appsRevision++;
    appsUpdated = Date.now();
    snapshot = { ...snapshot, catalog };
    // Share the server metadata with chat without requesting a second list.
    setMcpPresets({
      presets: catalog.items.flatMap(card => card.kind === "cli" ? [] : [card.preset]),
      plugin_server_icons: catalog.plugin_server_icons,
    });
  };
  const mcpFresh = () => snapshot.mcpPresets !== null && Date.now() - mcpUpdated < TOOLS_CATALOG_TTL_MS;
  function loadMcpPresets(): Promise<void> {
    if (mcpRequest) return mcpRequest;
    const revision = mcpRevision;
    const request = fetchMcpPresets(token).then(payload => {
      if (revision === mcpRevision) setMcpPresets(payload);
    }, error => {
      if (revision === mcpRevision) {
        mcpRetryAfter = Date.now() + TOOLS_CATALOG_TTL_MS;
        throw error;
      }
    }).finally(() => { if (mcpRequest === request) mcpRequest = null; });
    mcpRequest = request;
    return request;
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setApps,
    setMcpPresets,
    detachCli(name: string) {
      const { catalog } = snapshot;
      if (catalog) {
        const items = catalog.items.filter(card => card.kind !== "cli" || card.app.name !== name);
        snapshot = { ...snapshot, catalog: { ...catalog, items } };
      }
      // A surviving plugin may now have its own card. Don't infer that on the client.
      this.invalidate();
    },
    invalidate() {
      appsUpdated = mcpUpdated = -Infinity;
      pendingRecheckAfter = mcpRetryAfter = 0;
      appsRevision++;
      mcpRevision++;
      appsRequest = mcpRequest = null;
      snapshot = { ...snapshot, invalidation: snapshot.invalidation + 1 };
      publish();
    },
    appsFresh: () => snapshot.catalog !== null && Date.now() - appsUpdated < TOOLS_CATALOG_TTL_MS,
    mcpFresh,
    loadApps(): Promise<void> {
      if (appsRequest) return appsRequest;
      const revision = appsRevision;
      const request = fetchApps(token).then(payload => {
        // A mutation response supersedes an earlier catalog read.
        if (revision === appsRevision) setApps(payload);
      }, error => {
        if (revision === appsRevision) throw error;
      }).finally(() => { if (appsRequest === request) appsRequest = null; });
      appsRequest = request;
      return request;
    },
    loadMcpPresets,
    async requestMcpPresets(userRequested: boolean): Promise<void> {
      if (appsRequest) return appsRequest;
      if (mcpRequest) return mcpRequest;
      const now = Date.now();
      if (!userRequested && now < mcpRetryAfter) return;
      if (mcpFresh()) {
        // A settings/history read can precede the handshake. On the next tool
        // call allow one early recheck, not a poll for every unbranded server.
        if (userRequested || now < pendingRecheckAfter || !snapshot.mcpPresets?.presets.some(
          preset => preset.runtime_status === "connecting" && !preset.icons?.length,
        )) return;
        pendingRecheckAfter = now + TOOLS_CATALOG_TTL_MS;
      }
      return loadMcpPresets();
    },
  };
}

// App creates a client per host connection. Keep only its current auth scope;
// superseded clients and credentials never persist in browser storage.
const catalogs = new WeakMap<object, { token: string; catalog: ToolsCatalog }>();
export type ToolsCatalog = ReturnType<typeof createToolsCatalog>;

export function getToolsCatalog(client: object, token: string): ToolsCatalog {
  const existing = catalogs.get(client);
  if (existing?.token === token) return existing.catalog;
  const catalog = createToolsCatalog(token);
  catalogs.set(client, { token, catalog });
  return catalog;
}

export function invalidateToolsCatalog(client: object): void {
  catalogs.get(client)?.catalog.invalidate();
}

import { ClientSessionCatalog } from "../../../packages/client-core/client-session-catalog";
import { ApiError, deleteSession, listSessions } from "./api";
import type { NanobotClient } from "./nanobot-client";
import { readReloadSessions, type ReloadCache } from "./reload-cache";
import { switchModelPreset } from "./switch-model-preset";

const CHAT_CREATE_TIMEOUT_MS = 60_000;

type Client = Pick<NanobotClient, "status" | "onStatus" | "onSessionUpdate" | "onSessionsChanged"
  | "requestMutation" | "newChat" | "forkChat" | "sendSystemCommand" | "threadCache">;

export function createSessionCatalog(client: Client, cache?: ReloadCache) {
  return new ClientSessionCatalog({
    async read(token, includeArchived) {
      try {
        return await listSessions(token, includeArchived ? undefined : false);
      } catch (error) {
        if (error instanceof ApiError) throw new Error(`HTTP ${error.status}`, { cause: error });
        throw error;
      }
    },
    watch(invalidate) {
      const update = client.onSessionUpdate((_chatId, scope) => {
        if (scope === "subagents") return;
        invalidate();
      });
      const archive = client.onSessionsChanged(invalidate);
      let opened = false;
      const status = client.onStatus(value => {
        if (value !== "open") return;
        if (opened) invalidate(); // A window may have missed an archive while disconnected.
        opened = true;
      });
      return () => { status(); archive(); update(); };
    },
    schedule(refresh) {
      const timer = setTimeout(refresh, 250);
      return () => clearTimeout(timer);
    },
    save: rows => cache?.write("activeSessions", rows.filter(row => !row.archived).slice(0, 200)),
    now: () => new Date().toISOString(),
    create: scope => client.newChat(CHAT_CREATE_TIMEOUT_MS, scope),
    fork: (source, index, title) => client.forkChat(source, index, title, CHAT_CREATE_TIMEOUT_MS),
    switchPreset: (id, preset) => switchModelPreset(client, id, preset),
    connected: () => client.status === "open",
    delete: (key, options) => deleteSession(client, key, options),
    evict: key => client.threadCache.delete(key),
  }, cache ? readReloadSessions(cache) : []);
}

import { normalizeSessionHandle } from "./session-handle";
import { isChannelChatAlias, isSessionKey } from "./session-identity";
import type { ChatSummary, WorkspaceScopePayload } from "./types";

const MAX_CHARS = 512 * 1024;
type Slot = "activeSessions" | "thread";

export function gatewayScope(wsUrl: string, gatewayId?: string) {
  const url = new URL(wsUrl, window.location.href);
  // Loopback proxies rotate their private socket path independently of the gateway.
  if (gatewayId && url.pathname.startsWith("/remote-session/")) return `remote:${gatewayId}`;
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** Created after authenticated bootstrap. Retired clients cannot overwrite a successor's slots. */
export class ReloadCache {
  private readonly prefix: string;
  private active = true;

  constructor(readonly scope: string) {
    this.prefix = `nanobot.reload.v2.${encodeURIComponent(scope)}.`;
  }

  read(name: Slot): unknown {
    if (!this.active) return;
    try {
      const raw = sessionStorage.getItem(this.prefix + name);
      if (raw && raw.length <= MAX_CHARS) return JSON.parse(raw);
    } catch { /* Ignore corrupt or inaccessible storage. */ }
  }

  write(name: Slot, value: unknown): void {
    if (!this.active) return;
    try {
      const raw = JSON.stringify(value);
      if (raw.length <= MAX_CHARS) sessionStorage.setItem(this.prefix + name, raw);
      else this.remove(name);
    } catch { /* Storage can be unavailable or full; in-memory replay remains usable. */ }
  }

  remove(name: Slot): void {
    if (!this.active) return;
    try { sessionStorage.removeItem(this.prefix + name); } catch { /* Storage is optional. */ }
  }

  retire(logout = false): void {
    if (logout) {
      this.remove("activeSessions");
      this.remove("thread");
    }
    this.active = false;
  }
}

export function readReloadSessions(cache: ReloadCache): ChatSummary[] {
  const value = cache.read("activeSessions");
  if (!Array.isArray(value)) return [];
  return value.flatMap((row): ChatSummary[] => {
    if (!isRecord(row) || typeof row.key !== "string" || typeof row.channel !== "string"
      || typeof row.chatId !== "string" || typeof row.preview !== "string") return [];
    if (!isSessionKey(row.key) || row.key.slice(0, row.key.indexOf(":")) !== row.channel) return [];
    const channelSession = row.kind === "channel";
    if (channelSession ? row.channel === "websocket" || !isChannelChatAlias(row.chatId)
      : row.key !== `websocket:${row.chatId}`) return [];
    const workspaceScope = readWorkspaceScope(row.workspaceScope);
    const handle = normalizeSessionHandle(row.handle, channelSession);
    return [{
      key: row.key, channel: row.channel, chatId: row.chatId, preview: row.preview,
      ...(channelSession ? { kind: "channel" } : {}),
      title: typeof row.title === "string" ? row.title : undefined,
      createdAt: typeof row.createdAt === "string" ? row.createdAt : null,
      updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : null,
      conversationActivityMs: typeof row.conversationActivityMs === "number" ? row.conversationActivityMs : null,
      ...(typeof row.modelPreset === "string" ? { modelPreset: row.modelPreset } : {}),
      ...(typeof row.runStartedAt === "number" ? { runStartedAt: row.runStartedAt } : {}),
      ...(workspaceScope ? { workspaceScope } : {}),
      ...(channelSession || typeof row.projectLocked === "boolean"
        ? { projectLocked: channelSession || row.projectLocked === true } : {}),
      ...(handle ? { handle } : {}),
    }];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readWorkspaceScope(value: unknown): WorkspaceScopePayload | undefined {
  if (!isRecord(value) || typeof value.project_path !== "string"
    || (value.access_mode !== "full" && value.access_mode !== "restricted")
    || typeof value.restrict_to_workspace !== "boolean") return undefined;
  return {
    project_path: value.project_path,
    access_mode: value.access_mode,
    restrict_to_workspace: value.restrict_to_workspace,
    ...(typeof value.project_name === "string" ? { project_name: value.project_name } : {}),
  };
}

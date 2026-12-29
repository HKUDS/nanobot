import { normalizeSessionHandle } from "./session-handle";
import { isChannelChatAlias, isSessionKey } from "./session-identity";
import type { ChatSummary, WorkspaceScopePayload } from "./types";
const MAX_CHARS = 512 * 1024;
type Slot = "activeSessions" | "thread";
export function gatewayScope(wsUrl: string, gatewayId?: string) {
  const url = new URL(wsUrl, window.location.href);
  return gatewayId && url.pathname.startsWith("/remote-session/") ? `remote:${gatewayId}` : `${url.protocol}//${url.host}${url.pathname}`;
}
export class ReloadCache {
  private readonly prefix: string;
  private active = true;
  constructor(readonly scope: string) { this.prefix = `nanobot.reload.v2.${encodeURIComponent(scope)}.`; }
  private run<T>(fn: () => T): T | undefined {
    if (!this.active) return;
    try { return fn(); } catch { return; }
  }
  read(name: Slot): unknown {
    return this.run(() => {
      const raw = sessionStorage.getItem(this.prefix + name);
      if (raw && raw.length <= MAX_CHARS) return JSON.parse(raw);
    });
  }
  write(name: Slot, value: unknown): void {
    this.run(() => {
      const raw = JSON.stringify(value);
      if (raw.length <= MAX_CHARS) sessionStorage.setItem(this.prefix + name, raw);
      else this.remove(name);
    });
  }
  remove(name: Slot): void { this.run(() => sessionStorage.removeItem(this.prefix + name)); }
  retire(logout = false): void {
    if (logout) { this.remove("activeSessions"); this.remove("thread"); }
    this.active = false;
  }
}
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
function readWorkspaceScope(value: unknown): WorkspaceScopePayload | undefined {
  if (!isRecord(value) || !isStr(value.project_path)
    || (value.access_mode !== "full" && value.access_mode !== "restricted")
    || typeof value.restrict_to_workspace !== "boolean") return undefined;
  return {
    project_path: value.project_path, access_mode: value.access_mode,
    restrict_to_workspace: value.restrict_to_workspace,
    ...(isStr(value.project_name) ? { project_name: value.project_name } : {}),
  };
}
export function readReloadSessions(cache: ReloadCache): ChatSummary[] {
  const value = cache.read("activeSessions");
  if (!Array.isArray(value)) return [];
  return value.flatMap((row): ChatSummary[] => {
    if (!isRecord(row) || !isStr(row.key) || !isStr(row.channel) || !isStr(row.chatId) || !isStr(row.preview)) return [];
    if (!isSessionKey(row.key) || row.key.slice(0, row.key.indexOf(":")) !== row.channel) return [];
    const channelSession = row.kind === "channel";
    if (channelSession ? row.channel === "websocket" || !isChannelChatAlias(row.chatId) : row.key !== `websocket:${row.chatId}`) return [];
    const workspaceScope = readWorkspaceScope(row.workspaceScope);
    const handle = normalizeSessionHandle(row.handle, channelSession);
    return [{
      key: row.key, channel: row.channel, chatId: row.chatId, preview: row.preview,
      ...(channelSession ? { kind: "channel" } : {}), title: isStr(row.title) ? row.title : undefined,
      createdAt: isStr(row.createdAt) ? row.createdAt : null,
      updatedAt: isStr(row.updatedAt) ? row.updatedAt : null,
      ...(isStr(row.modelPreset) ? { modelPreset: row.modelPreset } : {}),
      ...(typeof row.runStartedAt === "number" ? { runStartedAt: row.runStartedAt } : {}),
      ...(workspaceScope ? { workspaceScope } : {}),
      ...(channelSession || typeof row.projectLocked === "boolean" ? { projectLocked: channelSession || row.projectLocked === true } : {}),
      ...(handle ? { handle } : {})
    }];
  });
}

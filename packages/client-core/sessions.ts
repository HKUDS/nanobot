import type { RecoveryState } from "../client-events/notifications";

/** Stable public handle returned by the session-list endpoint. */
export interface SessionHandle {
  id: string;
  name: string;
}

export type CodexFastMode = boolean | "ultrafast";

export interface SessionModelOptions {
  /** Null explicitly inherits the preset/provider value. */
  reasoning_effort: string | null;
  codex_fast_mode: CodexFastMode | null;
}

export type WorkspaceAccessMode = "restricted" | "full";

export interface WorkspaceScopePayload {
  project_path: string;
  project_name?: string;
  access_mode: WorkspaceAccessMode;
  restrict_to_workspace?: boolean;
  sandbox_status?: {
    restrict_to_workspace: boolean;
    workspace_root: string;
    level: string;
    enforced: boolean;
    provider: string;
    provider_label: string;
    summary: string;
  };
}

export interface ChatSummary {
  archived?: boolean;
  kind?: "channel";
  channelPlatformEnabled?: boolean;
  /** Canonical persisted key for HTTP, routing, and caches. */
  key: string;
  channel: string;
  /** WebSocket address: native chat ID or a server-issued opaque channel alias. */
  chatId: string;
  createdAt: string | null;
  updatedAt: string | null;
  /** Latest visible message or display thread activity; never a visit or metadata write. */
  conversationActivityMs?: number | null;
  title?: string;
  preview: string;
  /** Model preset persisted for this session; null means it still follows the global default. */
  modelPreset?: string | null;
  modelOptions?: SessionModelOptions;
  /** Unix epoch seconds when this session currently has a turn in flight. */
  runStartedAt?: number | null;
  /** Durable recovery state that needs attention after an interrupted turn. */
  recoveryState?: RecoveryState | null;
  workspaceScope?: WorkspaceScopePayload | null;
  /** Persisted sessions keep their project; only unpersisted drafts can change it. */
  projectLocked?: boolean;
  /** Stable, server-owned @handle for this session. */
  handle?: SessionHandle | null;
  /** Parent session key if this chat originated as a child subagent session. */
  parentSessionKey?: string | null;
  /** Resolved @handle name of the parent session when available. */
  parentHandle?: string | null;
}

export function isChannelChatAlias(value: unknown): value is `channel.${string}` {
  return typeof value === "string" && /^channel\.[A-Za-z0-9_-]+$/.test(value);
}

export function isSessionKey(key: string): boolean {
  const separator = key.indexOf(":");
  return separator > 0 && separator < key.length - 1;
}

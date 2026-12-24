import type { SessionReadState } from "../client-events/read-state";
import type { RecoveryState } from "../client-events/notifications";

export interface SessionHandle {
  id: string;
  name: string;
}

export type CodexFastMode = boolean | "ultrafast";

export interface SessionModelOptions {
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
  key: string;
  channel: string;
  chatId: string;
  createdAt: string | null;
  updatedAt: string | null;
  title?: string;
  preview: string;
  modelPreset?: string | null;
  modelOptions?: SessionModelOptions;
  runStartedAt?: number | null;
  recoveryState?: RecoveryState | null;
  readState?: SessionReadState;
  workspaceScope?: WorkspaceScopePayload | null;
  projectLocked?: boolean;
  handle?: SessionHandle | null;
  parentSessionKey?: string | null;
  parentHandle?: string | null;
}

export function isChannelChatAlias(value: unknown): value is `channel.${string}` {
  return typeof value === "string" && /^channel\.[A-Za-z0-9_-]+$/.test(value);
}

export function isSessionKey(key: string): boolean {
  const separator = key.indexOf(":");
  return separator > 0 && separator < key.length - 1;
}

import type { ThemeMode } from "@opentui/core"
import type { LocalAttachment } from "../../../packages/client-events/attachments"

import type {
  GatewayConnection,
  MessageOptions,
  RecoveryState,
  WorkspaceScopePayload,
} from "../client"

export interface AppOptions {
  resolveConnection?: () => Promise<GatewayConnection>
  desktopGatewayId?: string
  wsUrl?: string
  bootstrapUrl?: string
  bootstrapSecret?: string
  healthUrl?: string
  apiUrl: string
  apiToken: string
  chatId?: string
  model: string
  modelPreset: string
  workspace: string
  version: string
  access: string
  theme: "auto" | ThemeMode
  initialView?: "config"
  onDetach?: (chatId?: string) => void
  onExit?: (chatId: string) => void
}

export interface ChatClient {
  readonly activeChatId: string
  connect(): void
  close(): void
  send(content: string, options?: MessageOptions): string
  sendAttachments(content: string, options: MessageOptions): Promise<string>
  inspectAttachment(path: string): Promise<LocalAttachment>
  editMessage(sourceId: string, text: string, turnId: string): Promise<void>
  attach(chatId: string): void
  newChat(scope?: WorkspaceScopePayload): void
  forkChat?(sourceChatId: string, beforeUserIndex: number, title?: string): void
  setWorkspaceScope(scope: WorkspaceScopePayload): void
  updateRecovery(
    action: "continue" | "dismiss",
    chatId: string,
    recoveryId: string,
  ): Promise<RecoveryState>
  requestMutation?<T = unknown>(
    action: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>
}

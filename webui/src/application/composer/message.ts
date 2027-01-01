import type {
  OutboundCliAppMention, OutboundMcpPresetMention, OutboundMedia,
  SessionMention, SessionModelOptions, UIMediaAttachment, WorkspaceScopePayload,
} from "@/lib/types";

export interface SendAttachment {
  media: OutboundMedia;
  preview: UIMediaAttachment;
}

export interface SendOptions {
  modelOptions?: SessionModelOptions;
  intent?: "create_automation";
  cliApps?: OutboundCliAppMention[];
  mcpPresets?: OutboundMcpPresetMention[];
  sessionMentions?: SessionMention[];
  quotedContext?: string;
  workspaceScope?: WorkspaceScopePayload | null;
  sideChannel?: boolean;
  createLocalTrigger?: boolean;
  userShell?: boolean;
  finalizeActiveTurn?: boolean;
  continueActiveTurn?: boolean;
}

export interface Message {
  content: string;
  images?: SendAttachment[];
  options?: SendOptions;
}

export type SendMessage = (
  content: string,
  images?: SendAttachment[],
  options?: SendOptions,
) => boolean | void | Promise<boolean | void>;

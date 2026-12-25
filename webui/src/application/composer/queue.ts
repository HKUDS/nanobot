import { isLocalAttachment, type LocalAttachment } from "../../../../packages/client-events/attachments";
import { restorePrompt, pausePrompt, type WaitingPromptStore, type WaitingPrompt, type WaitingRun } from "../../../../packages/client-core/waiting-prompt";
import { attachmentCaption, readAnchors, type AttachmentAnchor } from "@/lib/inline-attachments";
import type { SendAttachment, SendMessage, SendOptions } from "./message";
import { isDraftQuotes, mergeDraftQuotes, quoteText, type DraftQuotes } from "@/lib/composer-draft";
import { isSessionKey } from "@/lib/session-identity";
import type {
  OutboundCliAppMention,
  OutboundMcpPresetMention,
  SessionMention,
} from "@/lib/types";

const QUEUED_PROMPTS_LIMIT = 20;

interface QueuedPromptImage {
  dataUrl?: string;
  local?: LocalAttachment;
  name?: string;
  kind?: LocalAttachment["kind"];
}

export interface QueuedPromptContent {
  text: string;
  anchors?: AttachmentAnchor[];
  images?: QueuedPromptImage[];
  quotedContext?: DraftQuotes;
  sessionMentions?: SessionMention[];
  cliApps?: OutboundCliAppMention[];
  mcpPresets?: OutboundMcpPresetMention[];
}

export interface QueuedPrompt extends QueuedPromptContent, WaitingPrompt {
  id: string;
}

function mergeQueuedPrompt(first: QueuedPrompt, next: QueuedPrompt): QueuedPrompt {
  const prompts = [first, next];
  const mentions = new Map<string, SessionMention>();
  const cliApps = new Map<string, OutboundCliAppMention>();
  const mcpPresets = new Map<string, OutboundMcpPresetMention>();
  for (const prompt of prompts) {
    for (const mention of prompt.sessionMentions ?? []) {
      if (!mentions.has(mention.session_key)) mentions.set(mention.session_key, mention);
    }
    for (const app of prompt.cliApps ?? []) {
      if (!cliApps.has(app.name)) cliApps.set(app.name, app);
    }
    for (const preset of prompt.mcpPresets ?? []) {
      if (!mcpPresets.has(preset.name)) mcpPresets.set(preset.name, preset);
    }
  }
  const shift = first.text ? first.text.length + 1 : 0;
  const anchors = [...(first.anchors ?? []), ...(next.anchors ?? []).map(r => ({ ...r, start: r.start + shift, end: r.end + shift }))];
  const images = prompts.flatMap(prompt => prompt.images ?? []).filter((image, i, all) =>
    !image.local || all.findIndex(other => other.local?.path === image.local!.path) === i);
  const mergedCliApps = [...cliApps.values()];
  const mergedMcpPresets = [...mcpPresets.values()];
  return {
    id: first.id,
    text: prompts.map((prompt) => prompt.text).filter(Boolean).join("\n"),
    ...(anchors.length ? { anchors } : {}),
    images,
    quotedContext: mergeDraftQuotes(first.quotedContext ?? null, next.quotedContext ?? null),
    sessionMentions: [...mentions.values()],
    ...(mergedCliApps.length > 0 ? { cliApps: mergedCliApps } : {}),
    ...(mergedMcpPresets.length > 0 ? { mcpPresets: mergedMcpPresets } : {}),
    autoAfterTurnId: first.autoAfterTurnId,
    autoPaused: prompts.some((prompt) => prompt.autoPaused),
    autoSendPageId: first.autoSendPageId,
  };
}

function normalizeQueuedSessionMentions(value: unknown): SessionMention[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Partial<SessionMention>;
    const name = typeof candidate.name === "string" ? candidate.name.trim().slice(0, 80) : "";
    const sessionKey = candidate.session_key;
    if (
      !name
      || typeof sessionKey !== "string" || !isSessionKey(sessionKey) || sessionKey.length > 512
      || !/^[\p{L}\p{N}_-]+$/u.test(name)
    ) return [];
    return [{
      ...(typeof candidate.id === "string" && /^handle_[a-f0-9]{32}$/i.test(candidate.id)
        ? { id: candidate.id }
        : {}),
      name,
      session_key: sessionKey,
      title: typeof candidate.title === "string" ? candidate.title.trim().slice(0, 160) : "",
    }];
  });
}

function normalizeQueuedCliApps(value: unknown): OutboundCliAppMention[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((item): OutboundCliAppMention[] => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Partial<OutboundCliAppMention>;
    const name = typeof candidate.name === "string" ? candidate.name.trim().slice(0, 80) : "";
    if (!name || seen.has(name)) return [];
    seen.add(name);
    return [{
      name,
      ...(typeof candidate.display_name === "string" ? { display_name: candidate.display_name.trim().slice(0, 160) } : {}),
      ...(typeof candidate.category === "string" ? { category: candidate.category.trim().slice(0, 80) } : {}),
      ...(typeof candidate.entry_point === "string" ? { entry_point: candidate.entry_point.trim().slice(0, 160) } : {}),
      ...(candidate.logo_url === null || typeof candidate.logo_url === "string" ? { logo_url: candidate.logo_url } : {}),
      ...(candidate.brand_color === null || typeof candidate.brand_color === "string" ? { brand_color: candidate.brand_color } : {}),
    }];
  });
}

function normalizeQueuedMcpPresets(value: unknown): OutboundMcpPresetMention[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((item): OutboundMcpPresetMention[] => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Partial<OutboundMcpPresetMention>;
    const name = typeof candidate.name === "string" ? candidate.name.trim().slice(0, 80) : "";
    if (!name || seen.has(name)) return [];
    seen.add(name);
    return [{
      name,
      ...(typeof candidate.display_name === "string" ? { display_name: candidate.display_name.trim().slice(0, 160) } : {}),
      ...(typeof candidate.category === "string" ? { category: candidate.category.trim().slice(0, 80) } : {}),
      ...(typeof candidate.transport === "string" ? { transport: candidate.transport.trim().slice(0, 80) } : {}),
      ...(typeof candidate.status === "string" ? { status: candidate.status.trim().slice(0, 80) } : {}),
      ...(typeof candidate.configured === "boolean" ? { configured: candidate.configured } : {}),
      ...(candidate.logo_url === null || typeof candidate.logo_url === "string" ? { logo_url: candidate.logo_url } : {}),
      ...(candidate.brand_color === null || typeof candidate.brand_color === "string" ? { brand_color: candidate.brand_color } : {}),
    }];
  });
}

function normalizeQueuedPrompt(item: unknown, index: number): QueuedPrompt | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Partial<QueuedPrompt>;
  if (typeof record.text !== "string") return null;
  const anchors = readAnchors(record.anchors);
  const text = anchors.length ? record.text : record.text.trim();
  const images = Array.isArray(record.images)
    ? record.images.flatMap((image): QueuedPromptImage[] => {
        if (!image || typeof image !== "object") return [];
        const candidate = image as Partial<QueuedPromptImage>;
        if (isLocalAttachment(candidate.local)) {
          return [{ local: candidate.local, kind: candidate.local.kind, name: candidate.local.name }];
        }
        if (typeof candidate.dataUrl !== "string" || !candidate.dataUrl.startsWith("data:")) {
          return [];
        }
        const kind = candidate.kind === "file" || candidate.kind === "image" || candidate.kind === "video"
          ? candidate.kind
          : candidate.dataUrl.startsWith("data:image/")
            ? "image"
            : "file";
        return [{
          dataUrl: candidate.dataUrl,
          kind,
          ...(typeof candidate.name === "string" && candidate.name.trim()
            ? { name: candidate.name.trim() }
            : {}),
        }];
      })
    : [];
  const quotedContext = isDraftQuotes(record.quotedContext) ? record.quotedContext : null;
  const sessionMentions = normalizeQueuedSessionMentions(record.sessionMentions);
  const cliApps = normalizeQueuedCliApps(record.cliApps);
  const mcpPresets = normalizeQueuedMcpPresets(record.mcpPresets);
  if (!text && images.length === 0) return null;
  const id = typeof record.id === "string" && record.id.trim()
    ? record.id
    : `queued-prompt-restored-${index}`;
  const prompt: QueuedPrompt = {
    id,
    text,
    ...(anchors.length ? { anchors } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(quotedContext ? { quotedContext } : {}),
    ...(sessionMentions.length > 0 ? { sessionMentions } : {}),
    ...(cliApps.length > 0 ? { cliApps } : {}),
    ...(mcpPresets.length > 0 ? { mcpPresets } : {}),
    ...(typeof record.autoAfterTurnId === "string" && record.autoAfterTurnId.trim()
      ? { autoAfterTurnId: record.autoAfterTurnId.trim() }
      : {}),
    ...(record.autoPaused === true ? { autoPaused: true } : {}),
    ...(typeof record.autoSendPageId === "string" ? { autoSendPageId: record.autoSendPageId } : {}),
  };
  return prompt;
}

export function restoreQueuedPrompt(parsed: unknown, pageId: string): QueuedPrompt | null {
  if (!Array.isArray(parsed)) return null;
  let pending: QueuedPrompt | null = null;
  for (const [index, item] of parsed.slice(0, QUEUED_PROMPTS_LIMIT).entries()) {
    const normalized = normalizeQueuedPrompt(item, index);
    if (!normalized) continue;
    const prompt = restorePrompt(normalized, pageId);
    pending = pending ? mergeQueuedPrompt(pending, prompt) : prompt;
  }
  return pending;
}

export function queuedUploadBytes(image: QueuedPromptImage): number {
  if (image.local) return 0;
  const dataUrl = image.dataUrl ?? "";
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor(base64.length * 3 / 4) - padding;
}

export function queuedImagesToSendImages(images?: QueuedPromptImage[]): SendAttachment[] | undefined {
  if (!images?.length) return undefined;
  return images.flatMap((img): SendAttachment[] => {
    if (img.local) return [{
      media: { path: img.local.path, name: img.local.name },
      preview: { kind: img.local.kind, url: img.local.url, name: img.local.name },
    }];
    if (!img.dataUrl) return [];
    return [{
      media: { data_url: img.dataUrl, ...(img.name ? { name: img.name } : {}) },
      preview: {
        kind: img.kind ?? (img.dataUrl.startsWith("data:image/") ? "image" : img.dataUrl.startsWith("data:video/") ? "video" : "file"),
        url: img.dataUrl, ...(img.name ? { name: img.name } : {}),
      },
    }];
  });
}

export function promptOptions(prompt: QueuedPromptContent, extra?: SendOptions): SendOptions | undefined {
  const quotedContext = quoteText(prompt.quotedContext ?? null);
  const { sessionMentions, cliApps, mcpPresets } = prompt;
  if (!extra && !quotedContext && !sessionMentions?.length && !cliApps?.length && !mcpPresets?.length) return;
  return {
    ...extra,
    ...(quotedContext ? { quotedContext } : {}),
    ...(sessionMentions?.length ? { sessionMentions } : {}),
    ...(cliApps?.length ? { cliApps } : {}),
    ...(mcpPresets?.length ? { mcpPresets } : {}),
  };
}

export interface QueuedPromptDelivery {
  disabled: boolean;
  onSend: SendMessage;
  validate: (prompt: QueuedPromptContent) => boolean;
  onSendAttempt: () => void;
}

type Store = WaitingPromptStore<QueuedPrompt>;

// Commands belong to the snapshot the user saw. In particular, a delayed direct
// send or stale validation failure must not clear or replace newer guidance.
export function queueActions(
  store: Store,
  snapshot: ReturnType<Store["getSnapshot"]>,
  run: WaitingRun,
  { disabled, onSend, validate, onSendAttempt }: QueuedPromptDelivery,
  identity: () => { id: string; autoSendPageId: string },
) {
  const current = () => store.getSnapshot() === snapshot && !snapshot.sending;
  const collect = (content: QueuedPromptContent) => {
    const next: QueuedPrompt = {
      ...content, ...identity(),
      text: content.anchors?.length ? content.text : content.text.trim(),
      ...(run.activeTurnId ? { autoAfterTurnId: run.activeTurnId } : {}),
    };
    return snapshot.prompt ? mergeQueuedPrompt(snapshot.prompt, next) : next;
  };
  const enqueue = (prompt: QueuedPrompt) => {
    if (!current() || !validate(prompt)) return false;
    store.set(prompt);
    return true;
  };
  const clear = () => {
    if (!current()) return false;
    store.set(null);
    return true;
  };
  const send = (prompt: QueuedPrompt, extra?: SendOptions) => {
    if (disabled || !current()) return false;
    if (!validate(prompt)) {
      // A rejected merge leaves both the editor and the existing queue intact.
      if (prompt === snapshot.prompt && current()) store.set(pausePrompt(prompt));
      return false;
    }
    const text = attachmentCaption(prompt.text, prompt.anchors, prompt.images).trim();
    const images = queuedImagesToSendImages(prompt.images);
    const options = promptOptions(prompt, run.isStreaming ? { ...extra, continueActiveTurn: true } : extra);
    const attempted = store.send(snapshot.prompt, prompt, () => (
      options ? onSend(text, images, options) : images?.length ? onSend(text, images) : onSend(text)
    ));
    if (attempted) onSendAttempt();
    return attempted;
  };
  const observe = (switched: boolean) => {
    const ready = store.observe(run, disabled || snapshot.sending || switched);
    if (ready && ready === snapshot.prompt) send(ready);
  };
  return { snapshot, collect, enqueue, clear, pause: store.pause, send, observe };
}

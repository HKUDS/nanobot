import { isLocalAttachment, type LocalAttachment } from "../../../../packages/client-events/attachments";
import { restorePrompt, pausePrompt, type WaitingPromptStore, type WaitingPrompt, type WaitingRun } from "../../../../packages/client-core/waiting-prompt";
import { attachmentCaption, readAnchors, type AttachmentAnchor } from "@/lib/inline-attachments";
import type { SendAttachment, SendMessage, SendOptions } from "./message";
import { isDraftQuotes, mergeDraftQuotes, quoteText, type DraftQuotes } from "@/lib/composer-draft";
import { isSessionKey } from "@/lib/session-identity";
import type { SessionMention } from "@/lib/types";

const QUEUED_PROMPTS_LIMIT = 20;

interface QueuedPromptImage {
  id?: string;
  dataUrl?: string;
  local?: LocalAttachment;
  name?: string;
  kind?: LocalAttachment["kind"];
}

export interface QueuedPromptContent extends Pick<SendOptions, "sessionMentions" | "cliApps" | "mcpPresets"> {
  text: string;
  anchors?: AttachmentAnchor[];
  images?: QueuedPromptImage[];
  quotedContext?: DraftQuotes;
}

export interface QueuedPrompt extends QueuedPromptContent, WaitingPrompt {
  id: string;
}

function mergeQueuedPrompt(first: QueuedPrompt, next: QueuedPrompt): QueuedPrompt {
  const prompts = [first, next];
  function combine<T>(items: (prompt: QueuedPrompt) => T[] | undefined, key: (item: T) => string | undefined) {
    const seen = new Set<string>();
    return prompts.flatMap(prompt => items(prompt) ?? []).filter(item => {
      const id = key(item);
      if (id === undefined) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }
  const shift = first.text ? first.text.length + 1 : 0;
  const anchors = [...(first.anchors ?? []), ...(next.anchors ?? []).map(r => ({ ...r, start: r.start + shift, end: r.end + shift }))];
  const cliApps = combine(prompt => prompt.cliApps, item => item.name);
  const mcpPresets = combine(prompt => prompt.mcpPresets, item => item.name);
  return {
    id: first.id,
    text: prompts.map((prompt) => prompt.text).filter(Boolean).join("\n"),
    ...(anchors.length ? { anchors } : {}),
    images: combine(prompt => prompt.images, image => image.local?.path),
    quotedContext: mergeDraftQuotes(first.quotedContext ?? null, next.quotedContext ?? null),
    sessionMentions: combine(prompt => prompt.sessionMentions, item => item.session_key),
    ...(cliApps.length ? { cliApps } : {}),
    ...(mcpPresets.length ? { mcpPresets } : {}),
    autoAfterTurnId: first.autoAfterTurnId,
    autoPaused: prompts.some((prompt) => prompt.autoPaused),
    autoSendPageId: first.autoSendPageId,
  };
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
}

function clipped(value: unknown, limit = 80) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function normalizeQueuedSessionMentions(value: unknown): SessionMention[] {
  return records(value).flatMap(({ id, name: raw, session_key, title }) => {
    const name = clipped(raw);
    if (typeof session_key !== "string" || !isSessionKey(session_key) || session_key.length > 512) return [];
    if (!/^[\p{L}\p{N}_-]+$/u.test(name)) return [];
    return [{
      ...(typeof id === "string" && /^handle_[a-f0-9]{32}$/i.test(id) ? { id } : {}),
      name, session_key, title: clipped(title, 160),
    }];
  });
}

function capabilities(value: unknown, kind: "cli" | "mcp") {
  const seen = new Set<string>();
  return records(value).flatMap(item => {
    const name = clipped(item.name);
    if (!name || seen.has(name)) return [];
    seen.add(name);
    const { display_name, category, entry_point, transport, status, configured, logo_url, brand_color } = item;
    return [{
      name,
      ...(typeof display_name === "string" ? { display_name: clipped(display_name, 160) } : {}),
      ...(typeof category === "string" ? { category: clipped(category) } : {}),
      ...(kind === "cli" && typeof entry_point === "string" ? { entry_point: clipped(entry_point, 160) } : {}),
      ...(kind === "mcp" && typeof transport === "string" ? { transport: clipped(transport) } : {}),
      ...(kind === "mcp" && typeof status === "string" ? { status: clipped(status) } : {}),
      ...(kind === "mcp" && typeof configured === "boolean" ? { configured } : {}),
      ...(logo_url === null || typeof logo_url === "string" ? { logo_url } : {}),
      ...(brand_color === null || typeof brand_color === "string" ? { brand_color } : {}),
    }];
  });
}

function normalizeQueuedPrompt(item: unknown, index: number): QueuedPrompt | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Partial<QueuedPrompt>;
  if (typeof record.text !== "string") return null;
  const anchors = readAnchors(record.anchors);
  const text = promptText(record.text, anchors);
  const images = records(record.images).flatMap(({ id, local, dataUrl, kind, name }): QueuedPromptImage[] => {
    if (isLocalAttachment(local)) return [{ local, kind: local.kind, name: local.name }];
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return [];
    return [{
      ...(typeof id === "string" ? { id } : {}), dataUrl,
      kind: kind === "file" || kind === "image" || kind === "video" ? kind : dataUrl.startsWith("data:image/") ? "image" : "file",
      ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}),
    }];
  });
  const quotedContext = isDraftQuotes(record.quotedContext) ? record.quotedContext : null;
  const sessionMentions = normalizeQueuedSessionMentions(record.sessionMentions);
  const cliApps = capabilities(record.cliApps, "cli");
  const mcpPresets = capabilities(record.mcpPresets, "mcp");
  if (!text && images.length === 0) return null;
  const id = typeof record.id === "string" && record.id.trim()
    ? record.id
    : `queued-prompt-restored-${index}`;
  return {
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

// Preserve literal bang messages exactly, including whitespace around Markdown images.
function promptText(text: string, anchors?: AttachmentAnchor[]) {
  return anchors?.length || text.trimStart().startsWith("!") ? text : text.trim();
}

export function promptCaption({ text, anchors, images }: QueuedPromptContent) {
  return promptText(attachmentCaption(text, anchors, images));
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
      text: promptText(content.text, content.anchors),
      ...(run.activeTurnId ? { autoAfterTurnId: run.activeTurnId } : {}),
    };
    return snapshot.prompt ? mergeQueuedPrompt(snapshot.prompt, next) : next;
  };
  const replace = (prompt: QueuedPrompt | null) => {
    if (!current() || (prompt && !validate(prompt))) return false;
    store.set(prompt);
    return true;
  };
  const send = (prompt: QueuedPrompt, extra?: SendOptions) => {
    if (disabled || !current()) return false;
    if (!validate(prompt)) {
      // A rejected merge leaves both the editor and the existing queue intact.
      if (prompt === snapshot.prompt && current()) store.set(pausePrompt(prompt));
      return false;
    }
    const text = promptCaption(prompt);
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
  return {
    snapshot, collect, pause: store.pause, send, observe,
    enqueue: (prompt: QueuedPrompt) => replace(prompt),
    clear: () => replace(null),
  };
}

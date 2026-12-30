import { isLocalAttachment, type LocalAttachment } from "../../../../packages/client-events/attachments";
import { restorePrompt, pausePrompt, type WaitingPromptQueue, type WaitingPromptQueueItem, type WaitingRun } from "../../../../packages/client-core/waiting-prompt";
import { attachmentCaption, readAnchors, type AttachmentAnchor } from "@/lib/inline-attachments";
import type { SendAttachment, SendMessage, SendOptions } from "./message";
import { isDraftQuotes, quoteText, type DraftQuotes } from "@/lib/composer-draft";
import { isSessionKey } from "@/lib/session-identity";
import type { SessionMention } from "@/lib/types";

export const QUEUED_PROMPTS_LIMIT = 20;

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

export type QueuedPrompt = QueuedPromptContent & WaitingPromptQueueItem;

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
  const text = anchors.length ? record.text : record.text.trim();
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

export function restoreQueuedPrompts(parsed: unknown, pageId: string): QueuedPrompt[] {
  if (!Array.isArray(parsed)) return [];
  const items: QueuedPrompt[] = [];
  const seenIds = new Set<string>();
  for (const [index, item] of parsed.slice(0, QUEUED_PROMPTS_LIMIT).entries()) {
    const normalized = normalizeQueuedPrompt(item, index);
    if (!normalized) continue;
    const id = seenIds.has(normalized.id) ? `${normalized.id}-${index}` : normalized.id;
    seenIds.add(id);
    items.push(restorePrompt(id === normalized.id ? normalized : { ...normalized, id }, pageId));
  }
  return items;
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

export function promptCaption({ text, anchors, images }: QueuedPromptContent) {
  return attachmentCaption(text, anchors, images).trim();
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

type Store = WaitingPromptQueue<QueuedPrompt>;

// Commands belong to the snapshot the user saw. In particular, a delayed direct
// send or stale validation failure must not clear or replace newer guidance.
export function queueActions(
  store: Store,
  snapshot: ReturnType<Store["getSnapshot"]>,
  run: WaitingRun,
  { disabled, onSend, validate, onSendAttempt }: QueuedPromptDelivery,
  identity: () => { id: string; autoSendPageId: string },
) {
  const sending = snapshot.sendingId !== null;
  const current = () => store.getSnapshot() === snapshot && !sending;
  const collect = (content: QueuedPromptContent): QueuedPrompt => ({
    ...content,
    ...identity(),
    text: content.anchors?.length ? content.text : content.text.trim(),
    ...(run.activeTurnId ? { autoAfterTurnId: run.activeTurnId } : {}),
  });
  const enqueue = (prompt: QueuedPrompt): boolean => {
    if (!current() || snapshot.items.length >= QUEUED_PROMPTS_LIMIT || !validate(prompt)) return false;
    store.set([...snapshot.items, prompt]);
    return true;
  };
  const update = (id: string, nextText: string): boolean => {
    if (!current()) return false;
    const index = snapshot.items.findIndex(item => item.id === id);
    if (index < 0) return false;
    const existing = snapshot.items[index];
    const trimmed = nextText.trim();
    if (!trimmed && !existing.images?.length) return false;
    const unchanged = existing.anchors?.length ? nextText === existing.text : trimmed === existing.text;
    const updated: QueuedPrompt = unchanged ? existing : { ...existing, text: trimmed };
    if (!unchanged) delete updated.anchors;
    if (!validate(updated)) return false;
    if (unchanged) return true;
    store.set(snapshot.items.map((item, i) => (i === index ? updated : item)));
    return true;
  };
  const remove = (id: string): boolean => {
    if (!current()) return false;
    const next = snapshot.items.filter(item => item.id !== id);
    if (next.length === snapshot.items.length) return false;
    store.set(next);
    return true;
  };
  const clear = (): boolean => {
    if (!current()) return false;
    if (snapshot.items.length > 0) store.set([]);
    return true;
  };
  const send = (targetOrId: QueuedPrompt | string, extra?: SendOptions): boolean => {
    if (disabled || !current()) return false;
    const id = typeof targetOrId === "string" ? targetOrId : targetOrId.id;
    const target = snapshot.items.find(item => item.id === id);
    if (!target) return false;
    if (!validate(target)) {
      if (current() && !target.autoPaused) {
        store.set(snapshot.items.map(item => (item.id === target.id ? pausePrompt(item) : item)));
      }
      return false;
    }
    const text = promptCaption(target);
    const images = queuedImagesToSendImages(target.images);
    const options = promptOptions(target, run.isStreaming ? { ...extra, continueActiveTurn: true } : extra);
    const attempted = store.send(
      snapshot.items,
      target.id,
      () => (options ? onSend(text, images, options) : images?.length ? onSend(text, images) : onSend(text)),
      { clearRemainingTurnBinding: !run.isStreaming },
    );
    if (attempted) onSendAttempt();
    return attempted;
  };
  const observe = (switched: boolean) => {
    const ready = store.observe(run, disabled || sending || switched);
    if (ready && ready === snapshot.items[0]) send(ready);
  };
  return {
    snapshot,
    collect,
    pause: store.pause,
    send,
    observe,
    enqueue,
    update,
    remove,
    clear,
  };
}

import { isLocalAttachment, type LocalAttachment } from "../../../../packages/client-events/attachments";
import { pausePrompt, restorePrompt, type WaitingPrompt, type WaitingPromptStore, type WaitingRun } from "../../../../packages/client-core/waiting-prompt";
import { isDraftQuotes, mergeDraftQuotes, quoteText, type DraftQuotes } from "@/lib/composer-draft";
import { attachmentCaption, readAnchors, type AttachmentAnchor } from "@/lib/inline-attachments";
import { isSessionKey } from "@/lib/session-identity";
import type { SessionMention } from "@/lib/types";
import type { SendAttachment, SendMessage, SendOptions } from "./message";
const QUEUED_PROMPTS_LIMIT = 20;
interface QueuedPromptImage { id?: string; dataUrl?: string; local?: LocalAttachment; name?: string; kind?: LocalAttachment["kind"]; }
export interface QueuedPromptContent extends Pick<SendOptions, "sessionMentions" | "cliApps" | "mcpPresets"> {
  text: string; anchors?: AttachmentAnchor[]; images?: QueuedPromptImage[]; quotedContext?: DraftQuotes;
}
export interface QueuedPrompt extends QueuedPromptContent, WaitingPrompt { id: string; }
export interface QueuedPromptDelivery {
  disabled: boolean; onSend: SendMessage; validate: (prompt: QueuedPromptContent) => boolean; onSendAttempt: () => void;
}
type Store = WaitingPromptStore<QueuedPrompt>;
const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
const clipped = (value: unknown, limit = 80) => (typeof value === "string" ? value.trim().slice(0, limit) : "");
const optClipped = (value: unknown, key: string, limit = 80) =>
  typeof value === "string" ? { [key]: clipped(value, limit) } : {};
function mergeQueuedPrompt(first: QueuedPrompt, next: QueuedPrompt): QueuedPrompt {
  const prompts = [first, next];
  const combine = <T>(items: (p: QueuedPrompt) => T[] | undefined, key: (item: T) => string | undefined) => {
    const seen = new Set<string>();
    return prompts.flatMap(p => items(p) ?? []).filter(item => {
      const id = key(item);
      if (id === undefined) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  };
  const shift = first.text ? first.text.length + 1 : 0;
  const anchors = [...(first.anchors ?? []), ...(next.anchors ?? []).map(r => ({ ...r, start: r.start + shift, end: r.end + shift }))];
  const cliApps = combine(p => p.cliApps, i => i.name);
  const mcpPresets = combine(p => p.mcpPresets, i => i.name);
  return {
    id: first.id, text: prompts.map(p => p.text).filter(Boolean).join("\n"),
    ...(anchors.length ? { anchors } : {}), images: combine(p => p.images, i => i.local?.path),
    quotedContext: mergeDraftQuotes(first.quotedContext ?? null, next.quotedContext ?? null),
    sessionMentions: combine(p => p.sessionMentions, i => i.session_key), ...(cliApps.length ? { cliApps } : {}),
    ...(mcpPresets.length ? { mcpPresets } : {}), autoAfterTurnId: first.autoAfterTurnId,
    autoPaused: prompts.some(p => p.autoPaused), autoSendPageId: first.autoSendPageId
  };
}
function normalizeQueuedSessionMentions(value: unknown): SessionMention[] {
  return records(value).flatMap(({ id, name: raw, session_key, title }) => {
    const name = clipped(raw);
    if (typeof session_key !== "string" || !isSessionKey(session_key) || session_key.length > 512 || !/^[\p{L}\p{N}_-]+$/u.test(name)) return [];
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
      name, ...optClipped(display_name, "display_name", 160), ...optClipped(category, "category"),
      ...(kind === "cli" ? optClipped(entry_point, "entry_point", 160) : {}),
      ...(kind === "mcp" ? {
        ...optClipped(transport, "transport"), ...optClipped(status, "status"),
        ...(typeof configured === "boolean" ? { configured } : {}),
      } : {}),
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
  if (!text && !images.length) return null;
  const quotedContext = isDraftQuotes(record.quotedContext) ? record.quotedContext : null;
  const sessionMentions = normalizeQueuedSessionMentions(record.sessionMentions);
  const cliApps = capabilities(record.cliApps, "cli"), mcpPresets = capabilities(record.mcpPresets, "mcp");
  const id = typeof record.id === "string" && record.id.trim() ? record.id : `queued-prompt-restored-${index}`;
  return {
    id, text, ...(anchors.length ? { anchors } : {}), ...(images.length ? { images } : {}),
    ...(quotedContext ? { quotedContext } : {}), ...(sessionMentions.length ? { sessionMentions } : {}),
    ...(cliApps.length ? { cliApps } : {}), ...(mcpPresets.length ? { mcpPresets } : {}),
    ...(typeof record.autoAfterTurnId === "string" && record.autoAfterTurnId.trim() ? { autoAfterTurnId: record.autoAfterTurnId.trim() } : {}),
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
  const dataUrl = image.dataUrl ?? "", base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return Math.floor(base64.length * 3 / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
}
export function queuedImagesToSendImages(images?: QueuedPromptImage[]): SendAttachment[] | undefined {
  if (!images?.length) return undefined;
  return images.flatMap((img): SendAttachment[] => {
    if (img.local) {
      return [{ media: { path: img.local.path, name: img.local.name }, preview: { kind: img.local.kind, url: img.local.url, name: img.local.name } }];
    }
    if (!img.dataUrl) return [];
    const name = img.name ? { name: img.name } : {};
    return [{
      media: { data_url: img.dataUrl, ...name },
      preview: {
        kind: img.kind ?? (img.dataUrl.startsWith("data:image/") ? "image" : img.dataUrl.startsWith("data:video/") ? "video" : "file"),
        url: img.dataUrl, ...name,
      },
    }];
  });
}
export const promptCaption = ({ text, anchors, images }: QueuedPromptContent) => attachmentCaption(text, anchors, images).trim();
export function promptOptions(prompt: QueuedPromptContent, extra?: SendOptions): SendOptions | undefined {
  const quotedContext = quoteText(prompt.quotedContext ?? null);
  const { sessionMentions, cliApps, mcpPresets } = prompt;
  if (!extra && !quotedContext && !sessionMentions?.length && !cliApps?.length && !mcpPresets?.length) return;
  return {
    ...extra, ...(quotedContext ? { quotedContext } : {}), ...(sessionMentions?.length ? { sessionMentions } : {}),
    ...(cliApps?.length ? { cliApps } : {}), ...(mcpPresets?.length ? { mcpPresets } : {}),
  };
}
// Commands belong to the snapshot the user saw. Delayed sends or stale validation must not clear newer guidance.
export function queueActions(
  store: Store, snapshot: ReturnType<Store["getSnapshot"]>, run: WaitingRun,
  { disabled, onSend, validate, onSendAttempt }: QueuedPromptDelivery,
  identity: () => { id: string; autoSendPageId: string },
) {
  const current = () => store.getSnapshot() === snapshot && !snapshot.sending;
  const collect = (content: QueuedPromptContent) => {
    const next: QueuedPrompt = {
      ...content, ...identity(), text: content.anchors?.length ? content.text : content.text.trim(),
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
      if (prompt === snapshot.prompt && current()) store.set(pausePrompt(prompt));
      return false;
    }
    const text = promptCaption(prompt), images = queuedImagesToSendImages(prompt.images);
    const options = promptOptions(prompt, run.isStreaming ? { ...extra, continueActiveTurn: true } : extra);
    const attempted = store.send(snapshot.prompt, prompt, () =>
      options ? onSend(text, images, options) : images?.length ? onSend(text, images) : onSend(text));
    if (attempted) onSendAttempt();
    return attempted;
  };
  const observe = (switched: boolean) => {
    const ready = store.observe(run, disabled || snapshot.sending || switched);
    if (ready && ready === snapshot.prompt) send(ready);
  };
  return { snapshot, collect, pause: store.pause, send, observe, enqueue: replace, clear: () => replace(null) };
}

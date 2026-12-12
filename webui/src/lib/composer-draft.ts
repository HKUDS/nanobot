import { isSessionKey } from "./session-identity";
import type { SessionMention } from "./types";
import { readAnchors, type AttachmentAnchor } from "./inline-attachments";
import { isLocalAttachment, type LocalAttachment } from "../../../packages/client-events/attachments";

export interface QuoteSource {
  unit: string;
  start: number;
  end: number;
}

export interface DraftQuote {
  text: string;
  source?: QuoteSource;
}

// Existing drafts and queued prompts can contain plain text without a source.
export type DraftQuotes = DraftQuote[] | string | null;

export function quoteItems(value: DraftQuotes): DraftQuote[] {
  return typeof value === "string" ? [{ text: value }] : value ?? [];
}

export function mergeDraftQuotes(first: DraftQuotes, next: DraftQuotes): DraftQuotes {
  if (!first || !next || first === next) return first || next;
  const items = quoteItems(first);
  const added = quoteItems(next).filter(({ source }) => !source || !items.some(item =>
    item.source?.unit === source.unit && item.source.start === source.start && item.source.end === source.end));
  return added.length ? [...items, ...added] : first;
}

export function quoteText(value: DraftQuotes): string | null {
  const items = quoteItems(value);
  if (items.length < 2) return items[0]?.text.trim() || null;
  return items.map(({ text }, index) => `[${index + 1}] ${text}`).join("\n\n");
}

/** Ordered attachments retain browser Files in memory and persist local references. */
export interface ComposerDraft {
  text: string;
  attachments: Array<File | LocalAttachment>;
  anchors?: AttachmentAnchor[];
  sessionMentions: SessionMention[];
  quotedContext: DraftQuotes;
}

const STORAGE_PREFIX = "nanobot.composer-draft.v1.";
const MAX_STORED_CHARS = 512 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isDraftQuotes(value: unknown): value is DraftQuotes {
  if (value === null || typeof value === "string") return true;
  return Array.isArray(value) && value.length > 0 && value.every((item: unknown) => {
    if (!isRecord(item) || typeof item.text !== "string" || !item.text.trim()) return false;
    const source = item.source;
    return source === undefined || (isRecord(source) && typeof source.unit === "string"
      && Number.isSafeInteger(source.start) && Number.isSafeInteger(source.end));
  });
}

function readDraft(raw: string): ComposerDraft | undefined {
  if (raw.length > MAX_STORED_CHARS) return undefined;
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || typeof value.text !== "string"
    || !isDraftQuotes(value.quotedContext)
    || !Array.isArray(value.sessionMentions)) return undefined;
  const sessionMentions = value.sessionMentions.flatMap((item: unknown): SessionMention[] => {
    if (!isRecord(item) || typeof item.name !== "string"
      || !/^[\p{L}\p{N}_-]{1,80}$/u.test(item.name)
      || typeof item.session_key !== "string" || !isSessionKey(item.session_key)
      || item.session_key.length > 512 || typeof item.title !== "string") return [];
    return [{
      name: item.name,
      session_key: item.session_key,
      title: item.title.slice(0, 160),
      ...(typeof item.id === "string" && /^handle_[a-f0-9]{32}$/i.test(item.id)
        ? { id: item.id } : {}),
    }];
  });
  const rawAttachments = Array.isArray(value.attachments) ? value.attachments : value.localAttachments;
  const attachments = Array.isArray(rawAttachments) ? rawAttachments.filter(isLocalAttachment) : [];
  const anchors = readAnchors(value.anchors);
  return { text: value.text, quotedContext: value.quotedContext, sessionMentions, attachments, ...(anchors.length ? { anchors } : {}) };
}

function removeStoredDraft(key: string): void {
  try { localStorage.removeItem(STORAGE_PREFIX + key); } catch { /* Storage is optional. */ }
}

export function clearStoredComposerDrafts(): void {
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(STORAGE_PREFIX)) localStorage.removeItem(key);
    }
  } catch { /* Storage is optional. */ }
}

export function hasBrowserFiles(drafts: ReadonlyMap<string, ComposerDraft>): boolean {
  for (const draft of drafts.values()) {
    if (draft.attachments.some(file => !isLocalAttachment(file))) return true;
  }
  return false;
}

export class ComposerDraftStore extends Map<string, ComposerDraft> {
  // Last persisted value read or written by this tab; other tabs share localStorage, not this map.
  private readonly saved = new Map<string, string>();

  private removeOwnSavedDraft(key: string): void {
    const expected = this.saved.get(key);
    this.saved.delete(key);
    try {
      if (expected !== undefined && localStorage.getItem(STORAGE_PREFIX + key) === expected) removeStoredDraft(key);
    } catch { /* Storage is optional. */ }
  }

  discard(key: string): void {
    this.removeOwnSavedDraft(key);
    super.delete(key);
  }

  override get(key: string, persist = false): ComposerDraft | undefined {
    const cached = super.get(key);
    if (cached || !persist) return cached;
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + key);
      if (!raw) return undefined;
      const draft = readDraft(raw);
      if (draft) {
        super.set(key, draft);
        this.saved.set(key, raw);
      }
      return draft;
    } catch {
      return undefined;
    }
  }

  override set(key: string, draft: ComposerDraft, persist = false): this {
    const previous = super.get(key);
    const unchanged = previous
      && previous.text === draft.text
      && previous.anchors === draft.anchors
      && previous.quotedContext === draft.quotedContext
      && previous.attachments.length === draft.attachments.length
      && previous.attachments.every((attachment, index) => attachment === draft.attachments[index])
      && previous.sessionMentions.length === draft.sessionMentions.length
      && previous.sessionMentions.every((mention, index) => mention === draft.sessionMentions[index]);
    // Restoring a composer is not an edit. Pending sends retain this identity across mounts.
    super.set(key, unchanged ? previous : draft);
    if (!persist || unchanged) return this;
    if (!draft.text && !draft.quotedContext && !draft.attachments.some(isLocalAttachment)) {
      this.removeOwnSavedDraft(key);
      return this;
    }
    try {
      const raw = JSON.stringify({
        text: draft.text,
        quotedContext: draft.quotedContext,
        sessionMentions: draft.sessionMentions,
        attachments: draft.attachments.filter(isLocalAttachment),
        anchors: draft.anchors,
      });
      if (raw.length <= MAX_STORED_CHARS) {
        localStorage.setItem(STORAGE_PREFIX + key, raw);
        this.saved.set(key, raw);
      } else this.removeOwnSavedDraft(key);
    } catch {
      // Keep the in-memory edit without restoring this tab's stale version after refresh.
      this.removeOwnSavedDraft(key);
    }
    return this;
  }

  override delete(key: string): boolean {
    this.saved.delete(key);
    removeStoredDraft(key);
    return super.delete(key);
  }
}

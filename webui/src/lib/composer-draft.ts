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

export function composerStoragePrefix(kind: "draft" | "queue", scope?: string) {
  // The origin's own root socket keeps the existing keys. Proxies, native
  // endpoints and non-default sockets must not import those drafts.
  const local = !scope || (typeof location !== "undefined" &&
    scope === `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/`);
  if (local) return kind === "draft" ? "nanobot.composer-draft.v1." : "nanobot.webui.composerQueuedGuidance.v1:";
  const name = kind === "draft" ? "nanobot.composer-draft" : "nanobot.webui.composerQueuedGuidance";
  return `${name}.v2.${encodeURIComponent(scope)}:`;
}
const MAX_STORED_CHARS = 512 * 1024;
export const COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS = 250;

interface PendingDraftWrite {
  draft: ComposerDraft;
  timer: ReturnType<typeof setTimeout>;
}

const pendingStores = new Set<ComposerDraftStore>();
let lifecycleListenersBound = false;

function flushPendingStores(): void {
  for (const store of [...pendingStores]) store.flush();
}

function flushPendingStoresOnHidden(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushPendingStores();
  }
}

function syncLifecycleListeners(): void {
  const shouldBind = pendingStores.size > 0;
  if (shouldBind === lifecycleListenersBound || typeof window === "undefined") return;
  lifecycleListenersBound = shouldBind;
  if (shouldBind) {
    window.addEventListener("pagehide", flushPendingStores);
    window.addEventListener("beforeunload", flushPendingStores);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", flushPendingStoresOnHidden);
    }
  } else {
    window.removeEventListener("pagehide", flushPendingStores);
    window.removeEventListener("beforeunload", flushPendingStores);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", flushPendingStoresOnHidden);
    }
  }
}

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

export function clearStoredComposerDrafts(scope?: string): void {
  const prefix = composerStoragePrefix("draft", scope);
  const queue = composerStoragePrefix("queue", scope);
  ComposerDraftStore.cancelPendingWrites(prefix);
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key && (key.startsWith(prefix) || key.startsWith(queue))) localStorage.removeItem(key);
    }
  } catch { /* Storage is optional. */ }
}

export class ComposerDraftStore extends Map<string, ComposerDraft> {
  // Last persisted value read or written by this tab; other tabs share localStorage, not this map.
  private readonly saved = new Map<string, string>();
  private readonly pending = new Map<string, PendingDraftWrite>();

  private readonly prefix: string;
  private retired = false;

  constructor(entries?: Iterable<readonly [string, ComposerDraft]>, scope?: string) {
    super(entries);
    this.prefix = composerStoragePrefix("draft", scope);
  }

  static cancelPendingWrites(prefix: string): void {
    for (const store of pendingStores) {
      if (store.prefix === prefix) store.cancelAllPending(true);
    }
  }

  retire(logout = false): void {
    if (logout) this.cancelAllPending();
    else this.flush();
    this.retired = true;
    super.clear();
    this.saved.clear();
  }

  private removeStoredDraft(key: string): void {
    if (this.retired) return;
    try { localStorage.removeItem(this.prefix + key); } catch { /* Storage is optional. */ }
  }

  private removeOwnSavedDraft(key: string): void {
    const expected = this.saved.get(key);
    this.saved.delete(key);
    try {
      if (expected !== undefined && localStorage.getItem(this.prefix + key) === expected) this.removeStoredDraft(key);
    } catch { /* Storage is optional. */ }
  }

  private cancelPending(key: string): void {
    const entry = this.pending?.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    if (this.pending.size === 0) {
      pendingStores.delete(this);
      syncLifecycleListeners();
    }
  }

  private cancelAllPending(clearSaved = false): void {
    if (this.pending?.size) {
      for (const entry of this.pending.values()) clearTimeout(entry.timer);
      this.pending.clear();
      pendingStores.delete(this);
      syncLifecycleListeners();
    }
    if (clearSaved) this.saved?.clear();
  }

  private persistDraft(key: string, draft: ComposerDraft): void {
    try {
      const raw = JSON.stringify({
        text: draft.text,
        quotedContext: draft.quotedContext,
        sessionMentions: draft.sessionMentions,
        attachments: draft.attachments.filter(isLocalAttachment),
        anchors: draft.anchors,
      });
      if (raw.length <= MAX_STORED_CHARS) {
        localStorage.setItem(this.prefix + key, raw);
        this.saved.set(key, raw);
      } else this.removeOwnSavedDraft(key);
    } catch {
      // Keep the in-memory edit without restoring this tab's stale version after refresh.
      this.removeOwnSavedDraft(key);
    }
  }

  private schedulePersist(key: string, draft: ComposerDraft): void {
    const existing = this.pending.get(key);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      const current = this.pending.get(key);
      if (!current || current.timer !== timer) return;
      this.pending.delete(key);
      if (this.pending.size === 0) {
        pendingStores.delete(this);
        syncLifecycleListeners();
      }
      this.persistDraft(key, current.draft);
    }, COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS);
    this.pending.set(key, { draft, timer });
    pendingStores.add(this);
    syncLifecycleListeners();
  }

  flush(key?: string): void {
    if (key !== undefined) {
      const entry = this.pending?.get(key);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(key);
      if (this.pending.size === 0) {
        pendingStores.delete(this);
        syncLifecycleListeners();
      }
      this.persistDraft(key, entry.draft);
      return;
    }
    if (!this.pending?.size) return;
    const entries = [...this.pending.entries()];
    for (const [, entry] of entries) clearTimeout(entry.timer);
    this.pending.clear();
    pendingStores.delete(this);
    syncLifecycleListeners();
    for (const [pendingKey, entry] of entries) {
      this.persistDraft(pendingKey, entry.draft);
    }
  }

  discard(key: string): void {
    this.cancelPending(key);
    this.removeOwnSavedDraft(key);
    super.delete(key);
  }

  override get(key: string, persist = false): ComposerDraft | undefined {
    const cached = super.get(key);
    if (cached || !persist || this.retired) return cached;
    try {
      const raw = localStorage.getItem(this.prefix + key);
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
    if (this.retired) return this;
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
    const next = unchanged ? previous : draft;
    super.set(key, next);
    if (!persist) {
      this.cancelPending(key);
      return this;
    }
    if (unchanged) return this;
    if (!next.text && !next.quotedContext && !next.attachments.some(isLocalAttachment)) {
      this.cancelPending(key);
      this.removeOwnSavedDraft(key);
      return this;
    }
    if (next.text.length > MAX_STORED_CHARS) {
      this.cancelPending(key);
      this.removeOwnSavedDraft(key);
      return this;
    }
    this.schedulePersist(key, next);
    return this;
  }

  override delete(key: string): boolean {
    this.cancelPending(key);
    this.saved?.delete(key);
    this.removeStoredDraft(key);
    return super.delete(key);
  }

  override clear(): void {
    this.cancelAllPending();
    if (this.saved) {
      for (const key of [...this.saved.keys()]) this.removeOwnSavedDraft(key);
    }
    super.clear();
  }
}

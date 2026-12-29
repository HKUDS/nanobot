import { isLocalAttachment, type LocalAttachment } from "../../../packages/client-events/attachments";
import { readAnchors, replaceRange, type AttachmentAnchor } from "./inline-attachments";
import { isSessionKey } from "./session-identity";
import type { SessionMention } from "./types";
export interface QuoteSource { unit: string; start: number; end: number; }
export interface DraftQuote { text: string; source?: QuoteSource; }
export type DraftQuotes = DraftQuote[] | string | null;
export interface ComposerDraft {
  text: string; attachments: Array<{ file: File; id: string } | LocalAttachment>;
  anchors?: AttachmentAnchor[]; sessionMentions: SessionMention[]; quotedContext: DraftQuotes;
}
const MAX_STORED_CHARS = 512 * 1024;
export const COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS = 250;
const pendingStores = new Set<ComposerDraftStore>();
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const sameItems = <T>(a: T[], b: T[]) => a.length === b.length && a.every((item, i) => item === b[i]);
export const quoteItems = (value: DraftQuotes): DraftQuote[] => typeof value === "string" ? [{ text: value }] : value ?? [];
export function mergeDraftQuotes(first: DraftQuotes, next: DraftQuotes): DraftQuotes {
  if (!first || !next || first === next) return first || next;
  const items = quoteItems(first);
  const added = quoteItems(next).filter(({ source }) => !source || !items.some(item =>
    item.source?.unit === source.unit && item.source.start === source.start && item.source.end === source.end));
  return added.length ? [...items, ...added] : first;
}
export function quoteText(value: DraftQuotes): string | null {
  const items = quoteItems(value);
  return items.length < 2 ? items[0]?.text.trim() || null : items.map(({ text }, i) => `[${i + 1}] ${text}`).join("\n\n");
}
export function composerStoragePrefix(kind: "draft" | "queue", scope?: string) {
  const local = !scope || (typeof location !== "undefined"
    && scope === `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/`);
  const name = kind === "draft" ? "nanobot.composer-draft" : "nanobot.webui.composerQueuedGuidance";
  return local ? name + (kind === "draft" ? ".v1." : ".v1:") : `${name}.v2.${encodeURIComponent(scope)}:`;
}
function flushPendingStores(event: Event) {
  if (event.type === "visibilitychange" && document.visibilityState !== "hidden") return;
  for (const store of [...pendingStores]) store.flush();
}
function lifecycleListeners(listen: "addEventListener" | "removeEventListener") {
  if (typeof window === "undefined") return;
  window[listen]("pagehide", flushPendingStores);
  window[listen]("beforeunload", flushPendingStores);
  if (typeof document !== "undefined") document[listen]("visibilitychange", flushPendingStores);
}
export function isDraftQuotes(value: unknown): value is DraftQuotes {
  if (value === null || typeof value === "string") return true;
  return Array.isArray(value) && value.length > 0 && value.every((item: unknown) => {
    if (!isRecord(item) || typeof item.text !== "string" || !item.text.trim()) return false;
    const s = item.source;
    return s === undefined || (isRecord(s) && typeof s.unit === "string" && Number.isSafeInteger(s.start) && Number.isSafeInteger(s.end));
  });
}
function readDraft(raw: string): ComposerDraft | undefined {
  if (raw.length > MAX_STORED_CHARS) return undefined;
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || typeof value.text !== "string" || !isDraftQuotes(value.quotedContext)
    || !Array.isArray(value.sessionMentions)) return undefined;
  const sessionMentions = value.sessionMentions.filter(isRecord).flatMap(({ name, session_key, title, id }) => {
    if (typeof name !== "string" || !/^[\p{L}\p{N}_-]{1,80}$/u.test(name) || typeof session_key !== "string"
      || !isSessionKey(session_key) || session_key.length > 512 || typeof title !== "string") return [];
    return [{
      name, session_key, title: title.slice(0, 160),
      ...(typeof id === "string" && /^handle_[a-f0-9]{32}$/i.test(id) ? { id } : {}),
    }];
  });
  const rawAttachments = Array.isArray(value.attachments) ? value.attachments : value.localAttachments;
  const attachments = Array.isArray(rawAttachments) ? rawAttachments.filter(isLocalAttachment) : [];
  const anchors = readAnchors(value.anchors);
  return { text: value.text, quotedContext: value.quotedContext, sessionMentions, attachments, ...(anchors.length ? { anchors } : {}) };
}
export function clearStoredComposerDrafts(scope?: string): void {
  const prefix = composerStoragePrefix("draft", scope), queue = composerStoragePrefix("queue", scope);
  ComposerDraftStore.cancelPendingWrites(prefix);
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && (key.startsWith(prefix) || key.startsWith(queue))) localStorage.removeItem(key);
    }
  } catch { /* Storage is optional. */ }
}
export class ComposerDraftStore extends Map<string, ComposerDraft> {
  private readonly saved = new Map<string, string>();
  private readonly pending = new Map<string, { draft: ComposerDraft; timer: ReturnType<typeof setTimeout> }>();
  private readonly prefix: string;
  private retired = false;
  constructor(entries?: Iterable<readonly [string, ComposerDraft]>, scope?: string) {
    super(entries);
    this.prefix = composerStoragePrefix("draft", scope);
  }
  static cancelPendingWrites(prefix: string): void {
    for (const store of pendingStores) {
      if (store.prefix !== prefix) continue;
      store.cancelPending();
      store.saved.clear();
    }
  }
  retire(logout = false): void {
    if (logout) this.cancelPending();
    else this.flush();
    this.retired = true;
    super.clear();
    this.saved.clear();
  }
  private removeStoredDraft(key: string, force = false): void {
    if (this.retired) return;
    const expected = this.saved.get(key);
    this.saved.delete(key);
    const storageKey = this.prefix + key;
    try {
      if (force || (expected !== undefined && localStorage.getItem(storageKey) === expected)) localStorage.removeItem(storageKey);
    } catch { /* Storage is optional. */ }
  }
  private cancelPending(key?: string) {
    // Map's constructor can call set before field initializers run.
    if (!this.pending?.size || (key !== undefined && !this.pending.has(key))) return [];
    const writes = key === undefined ? [...this.pending] : [[key, this.pending.get(key)!] as const];
    for (const [pendingKey, { timer }] of writes) { clearTimeout(timer); this.pending.delete(pendingKey); }
    if (!this.pending.size) {
      pendingStores.delete(this);
      if (!pendingStores.size) lifecycleListeners("removeEventListener");
    }
    return writes;
  }
  private persistDraft(key: string, draft: ComposerDraft): void {
    try {
      const { quotedContext, sessionMentions } = draft;
      // Browser Files stay in memory, so their inline references must not outlive the page either.
      const uploads = draft.anchors?.filter(r => "uploadId" in r).sort((a, b) => b.start - a.start);
      let stored = { value: draft.text, anchors: draft.anchors ?? [] };
      for (const ref of uploads ?? []) stored = replaceRange(stored, ref, "");
      const raw = JSON.stringify({
        text: stored.value, quotedContext, sessionMentions,
        attachments: draft.attachments.filter(isLocalAttachment), anchors: stored.anchors,
      });
      if (raw.length <= MAX_STORED_CHARS) {
        localStorage.setItem(this.prefix + key, raw);
        this.saved.set(key, raw);
        return;
      }
    } catch { /* Don't leave a stale copy after a failed write. */ }
    this.removeStoredDraft(key);
  }
  flush(key?: string): void {
    for (const [pendingKey, { draft }] of this.cancelPending(key)) this.persistDraft(pendingKey, draft);
  }
  override get(key: string, persist = false): ComposerDraft | undefined {
    const cached = super.get(key);
    if (cached || !persist || this.retired) return cached;
    try {
      const raw = localStorage.getItem(this.prefix + key);
      const draft = raw ? readDraft(raw) : undefined;
      if (draft && raw) { super.set(key, draft); this.saved.set(key, raw); }
      return draft;
    } catch { return undefined; }
  }
  override set(key: string, draft: ComposerDraft, persist = false): this {
    if (this.retired) return this;
    const prev = super.get(key);
    const unchanged = prev && prev.text === draft.text && prev.anchors === draft.anchors
      && prev.quotedContext === draft.quotedContext && prev.attachments.length === draft.attachments.length
      && prev.attachments.every((item, i) => {
        const next = draft.attachments[i];
        return item === next || ("file" in item && "file" in next && item.id === next.id && item.file === next.file);
      })
      && sameItems(prev.sessionMentions, draft.sessionMentions);
    if (!unchanged) super.set(key, draft);
    if (!persist) this.cancelPending(key);
    if (!persist || unchanged) return this;
    if ((!draft.text && !draft.quotedContext && !draft.attachments.some(isLocalAttachment)) || draft.text.length > MAX_STORED_CHARS) {
      this.cancelPending(key);
      this.removeStoredDraft(key);
      return this;
    }
    clearTimeout(this.pending.get(key)?.timer);
    const timer = setTimeout(() => { if (this.pending.get(key)?.timer === timer) this.flush(key); }, COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS);
    this.pending.set(key, { timer, draft });
    if (!pendingStores.size) lifecycleListeners("addEventListener");
    pendingStores.add(this);
    return this;
  }
  discard(key: string): void { this.cancelPending(key); this.removeStoredDraft(key); super.delete(key); }
  override delete(key: string): boolean { this.cancelPending(key); this.removeStoredDraft(key, true); return super.delete(key); }
  override clear(): void {
    this.cancelPending();
    for (const key of [...this.saved.keys()]) this.removeStoredDraft(key);
    super.clear();
  }
}

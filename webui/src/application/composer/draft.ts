import type { ComposerDraft, ComposerDraftStore, DraftQuotes } from "@/lib/composer-draft";

export const NEW_CHAT_DRAFT_KEY = "new:chat";
export const NEW_TEMPORARY_DRAFT_KEY = "new:temporary";

export function isNewChatDraftKey(key: string): boolean {
  return key === NEW_CHAT_DRAFT_KEY || key === NEW_TEMPORARY_DRAFT_KEY;
}

export function isUnsentDraftKey(key: string | null | undefined): boolean {
  return !key || isNewChatDraftKey(key);
}

export function hasDraftContent(draft: ComposerDraft | undefined): draft is ComposerDraft {
  return Boolean(draft && (draft.text || draft.attachments.length || draft.sessionMentions.length || draft.quotedContext));
}

export function draftScope(sessionKey: string | undefined, temporary: boolean, shared: boolean) {
  return {
    draftKey: sessionKey ?? (temporary ? NEW_TEMPORARY_DRAFT_KEY : NEW_CHAT_DRAFT_KEY),
    persistDraft: shared && !temporary,
  };
}

export function migrateNewChatDraft(
  store: ComposerDraftStore,
  fromKey: string,
  toKey: string,
  shared: boolean,
): boolean {
  if (fromKey === toKey || !isNewChatDraftKey(fromKey) || !isNewChatDraftKey(toKey)) return false;
  const source = store.get(fromKey, shared && fromKey === NEW_CHAT_DRAFT_KEY);
  if (!hasDraftContent(source)) return false;
  store.set(toKey, source, shared && toKey === NEW_CHAT_DRAFT_KEY);
  store.delete(fromKey);
  return true;
}

// An unchanged draft retains object identity in ComposerDraftStore, including across remounts.
export function consumeDraft(store: ComposerDraftStore, key: string, submitted: ComposerDraft | undefined) {
  if (store.get(key) !== submitted) return false;
  if (submitted) store.discard(key);
  return true;
}

export function saveDraft(store: ComposerDraftStore, key: string, draft: ComposerDraft, persist: boolean) {
  if (draft.text || draft.attachments.length || draft.quotedContext) store.set(key, draft, persist);
  else store.discard(key);
}

interface RecoveryTarget {
  store: ComposerDraftStore;
  key: string;
  persist: boolean;
  active: () => boolean;
  recall: (turnId: string) => void;
  invalidate: (key: string) => void;
  restored: (quotes: DraftQuotes) => void;
  failed: (message: string, retry?: () => void) => void;
}

interface Upload {
  turnId: string;
  delivery?: Promise<void>;
}

// Bind the failure to the original session, but decide whether to recall or invalidate
// when the upload settles. A newer draft must survive both failure and retry.
export function watchUpload(
  target: RecoveryTarget,
  upload: Upload,
  outgoing: ComposerDraft | undefined,
  resend: () => Upload | null,
) {
  void upload.delivery?.catch((error: unknown) => {
    const { store, key, persist } = target;
    const message = error instanceof Error ? error.message : String(error);
    const current = store.get(key, persist);
    if (outgoing && !current?.text && !current?.attachments.length && !current?.sessionMentions.length && !current?.quotedContext) {
      store.set(key, outgoing, persist);
      if (store.get(key) !== outgoing) return; // retired owner
      if (!target.active()) {
        target.invalidate(key);
        return;
      }
      target.recall(upload.turnId);
      target.restored(outgoing.quotedContext);
      target.failed(message);
    } else if (target.active()) {
      let retried = false;
      target.failed(message, () => {
        if (retried || !target.active()) return;
        retried = true;
        target.recall(upload.turnId);
        const next = resend();
        if (next) watchUpload(target, next, outgoing, resend);
      });
    }
  });
}

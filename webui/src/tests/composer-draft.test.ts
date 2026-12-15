import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS,
  ComposerDraftStore,
  clearStoredComposerDrafts,
  type ComposerDraft,
} from "@/lib/composer-draft";

const key = "websocket:draft-storage-test";
const storageKey = `nanobot.composer-draft.v1.${key}`;
const draft: ComposerDraft = {
  text: "  Keep this draft\n继续编辑",
  quotedContext: "Quoted answer",
  sessionMentions: [{ name: "other", title: "Other topic", session_key: "websocket:other" }],
  attachments: [new File(["attachment"], "draft.txt", { type: "text/plain" })],
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearStoredComposerDrafts();
});

describe("composer draft storage", () => {
  it("restores drafts across stores, tracks identity on edits, and preserves mixed and v1 local attachment order", () => {
    const store = new ComposerDraftStore();
    store.set(key, draft, true);
    expect(store.get(key)).toBe(draft);
    expect(localStorage.getItem(storageKey)).toBeNull();
    store.flush();
    expect(new ComposerDraftStore().get(key, true)).toEqual({ ...draft, attachments: [] });
    expect(new ComposerDraftStore().get("websocket:other", true)).toBeUndefined();
    expect(JSON.parse(localStorage.getItem(storageKey)!).attachments).toEqual([]);

    store.set(key, { ...draft, attachments: [...draft.attachments], sessionMentions: [...draft.sessionMentions] }, true);
    expect(store.get(key)).toBe(draft);
    const edited = { ...draft, text: "edited draft" };
    store.set(key, edited, true);
    expect(store.get(key)).toBe(edited);
    const reverted = { ...draft };
    store.set(key, reverted, true);
    expect(store.get(key)).toBe(reverted);

    clearStoredComposerDrafts();
    const first = { path: "/project/first.png", name: "first.png", size: 8, mime: "image/png", kind: "image" as const, url: "" };
    const last = { ...first, path: "/project/last.png", name: "last.png" };
    const mixed = { ...draft, attachments: [first, draft.attachments[0], last] };
    const mixedStore = new ComposerDraftStore();
    mixedStore.set(key, mixed, true);
    mixedStore.set(key, { ...mixed, attachments: [...mixed.attachments] }, true);
    expect(mixedStore.get(key)).toBe(mixed);
    mixedStore.flush();
    expect(new ComposerDraftStore().get(key, true)?.attachments).toEqual([first, last]);
    const reordered = { ...mixed, attachments: [last, draft.attachments[0], first] };
    mixedStore.set(key, reordered, true);
    expect(mixedStore.get(key)).toBe(reordered);
    mixedStore.flush();
    expect(new ComposerDraftStore().get(key, true)?.attachments).toEqual([last, first]);

    clearStoredComposerDrafts();
    const local = { path: "/project/previous.png", name: "previous.png", size: 8, mime: "image/png", kind: "image", url: "" };
    localStorage.setItem(storageKey, JSON.stringify({ text: "previous draft", quotedContext: null, sessionMentions: [], localAttachments: [local] }));
    expect(new ComposerDraftStore().get(key, true)?.attachments).toEqual([local]);
  });

  it("isolates same-key drafts, including pending writes and sign-out, by host", () => {
    const a = new ComposerDraftStore(undefined, "ws://a/");
    const b = new ComposerDraftStore(undefined, "ws://b/");
    a.set(key, draft, true);
    a.flush();
    expect(b.get(key, true)).toBeUndefined();
    b.set(key, { ...draft, text: "second" }, true);
    a.set(key, { ...draft, text: "pending" }, true);
    clearStoredComposerDrafts("ws://a/");
    a.flush();
    b.flush();
    expect(new ComposerDraftStore(undefined, "ws://a/").get(key, true)).toBeUndefined();
    expect(new ComposerDraftStore(undefined, "ws://b/").get(key, true)?.text).toBe("second");
    clearStoredComposerDrafts("ws://b/");
  });

  it("enforces opt-in persistence, drops discarded text, deletes unloaded drafts, and clears only drafts on logout", () => {
    const optInStore = new ComposerDraftStore();
    optInStore.set(key, draft);
    expect(optInStore.get(key)).toBe(draft);
    optInStore.flush();
    expect(localStorage.getItem(storageKey)).toBeNull();
    const persistedStore = new ComposerDraftStore();
    persistedStore.set(key, draft, true);
    persistedStore.flush();
    expect(localStorage.getItem(storageKey)).not.toBeNull();
    expect(new ComposerDraftStore().get(key, false)).toBeUndefined();

    clearStoredComposerDrafts();
    const discardStore = new ComposerDraftStore();
    discardStore.set(key, draft, true);
    discardStore.flush();
    expect(localStorage.getItem(storageKey)).not.toBeNull();
    discardStore.set(key, { ...draft, text: "pending edit" }, true);
    discardStore.set(key, { ...draft, text: "", quotedContext: null, sessionMentions: [] }, true);
    expect(discardStore.get(key)?.attachments).toEqual(draft.attachments);
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
    discardStore.flush();
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();

    clearStoredComposerDrafts();
    const deleteStore = new ComposerDraftStore();
    deleteStore.set(key, draft, true);
    deleteStore.flush();
    expect(localStorage.getItem(storageKey)).not.toBeNull();
    new ComposerDraftStore().delete(key);
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
    deleteStore.set(key, draft, true);
    deleteStore.flush();
    deleteStore.set("new:chat", draft, true);
    localStorage.setItem("nanobot.test.other", "keep");
    clearStoredComposerDrafts();
    deleteStore.flush();
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
    expect(new ComposerDraftStore().get("new:chat", true)).toBeUndefined();
    expect(localStorage.getItem("nanobot.test.other")).toBe("keep");
    localStorage.removeItem("nanobot.test.other");
  });

  it("ignores malformed saved drafts, drops invalid mention records, and survives unavailable storage", () => {
    for (const raw of ["{", "null", '{"text":42}', '{"text":"draft","quotedContext":{},"sessionMentions":[]}']) {
      localStorage.setItem(storageKey, raw);
      expect(new ComposerDraftStore().get(key, true), raw).toBeUndefined();
    }

    localStorage.setItem(storageKey, JSON.stringify({
      ...draft, sessionMentions: [null, { name: 42 }, ...draft.sessionMentions],
    }));
    expect(new ComposerDraftStore().get(key, true)).toEqual({ ...draft, attachments: [] });

    clearStoredComposerDrafts();
    const store = new ComposerDraftStore();
    store.set(key, draft, true);
    store.flush();
    expect(new ComposerDraftStore().get(key, true)).toEqual({ ...draft, attachments: [] });
    vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
    const updated = { ...draft, text: "latest draft" };
    store.set(key, updated, true);
    store.flush();
    expect(store.get(key)).toBe(updated);
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
    vi.spyOn(localStorage, "getItem").mockImplementation(() => { throw new Error("disabled"); });
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
  });

  it("coalesces rapid edits off the synchronous path, cancels pending timers on removal, and flushes on page lifecycle hide/unload", () => {
    vi.useFakeTimers();
    const setItem = vi.spyOn(localStorage, "setItem");
    const stringify = vi.spyOn(JSON, "stringify");
    const store = new ComposerDraftStore();

    let currentText = "";
    for (const ch of "coalesced draft typing") {
      currentText += ch;
      store.set(key, { ...draft, text: currentText }, true);
      expect(store.get(key)?.text).toBe(currentText);
    }
    expect(setItem).not.toHaveBeenCalled();
    expect(stringify).not.toHaveBeenCalled();

    vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS - 1);
    expect(setItem).not.toHaveBeenCalled();
    store.set(key, { ...draft, text: `${currentText}!` }, true);
    vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS - 1);
    expect(setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(stringify).toHaveBeenCalledTimes(1);
    expect(new ComposerDraftStore().get(key, true)?.text).toBe("coalesced draft typing!");

    // discard() cancels pending debounced writes and removes own saved draft without resurrecting.
    setItem.mockClear();
    store.set(key, { ...draft, text: "unsent edit before discard" }, true);
    store.discard(key);
    expect(store.get(key)).toBeUndefined();
    expect(localStorage.getItem(storageKey)).toBeNull();
    vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS * 2);
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBeNull();

    // delete() cancels pending debounced writes and prevents resurrection.
    store.set(key, { ...draft, text: "unsent edit before delete" }, true);
    store.delete(key);
    expect(store.get(key)).toBeUndefined();
    expect(localStorage.getItem(storageKey)).toBeNull();
    vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS * 2);
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBeNull();

    // clear() cancels all pending debounced writes and clears saved drafts.
    store.set(key, { ...draft, text: "saved before clear" }, true);
    store.flush();
    setItem.mockClear();
    store.set("new:chat", { ...draft, text: "pending before clear" }, true);
    store.clear();
    expect(store.size).toBe(0);
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(localStorage.getItem("nanobot.composer-draft.v1.new:chat")).toBeNull();
    vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS * 2);
    expect(setItem).not.toHaveBeenCalled();

    // Lifecycle events flush pending drafts synchronously on hidden visibility, pagehide, and beforeunload.
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    store.set(key, { ...draft, text: "flushed on hidden" }, true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(setItem).not.toHaveBeenCalled();
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(new ComposerDraftStore().get(key, true)?.text).toBe("flushed on hidden");

    store.set(key, { ...draft, text: "flushed on pagehide" }, true);
    window.dispatchEvent(new Event("pagehide"));
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(new ComposerDraftStore().get(key, true)?.text).toBe("flushed on pagehide");

    store.set(key, { ...draft, text: "flushed on beforeunload" }, true);
    window.dispatchEvent(new Event("beforeunload"));
    expect(setItem).toHaveBeenCalledTimes(3);
    expect(new ComposerDraftStore().get(key, true)?.text).toBe("flushed on beforeunload");
    Reflect.deleteProperty(document, "visibilityState");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import { ComposerDraftStore, clearStoredComposerDrafts, hasBrowserFiles, type ComposerDraft } from "@/lib/composer-draft";

const key = "websocket:draft-storage-test";
const storageKey = `nanobot.composer-draft.v1.${key}`;
const draft: ComposerDraft = {
  text: "  Keep this draft\n继续编辑",
  quotedContext: "Quoted answer",
  sessionMentions: [{ name: "other", title: "Other topic", session_key: "websocket:other" }],
  attachments: [new File(["attachment"], "draft.txt", { type: "text/plain" })],
};

afterEach(() => {
  vi.restoreAllMocks();
  clearStoredComposerDrafts();
});

describe("composer draft storage", () => {
  it("restores drafts across stores, tracks identity on edits, and preserves mixed and v1 local attachment order", () => {
    const store = new ComposerDraftStore();
    store.set(key, draft, true);
    expect(store.get(key)).toBe(draft);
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
    expect(hasBrowserFiles(mixedStore)).toBe(true);
    const restored = new ComposerDraftStore();
    expect(restored.get(key, true)?.attachments).toEqual([first, last]);
    expect(hasBrowserFiles(restored)).toBe(false);
    const reordered = { ...mixed, attachments: [last, draft.attachments[0], first] };
    mixedStore.set(key, reordered, true);
    expect(mixedStore.get(key)).toBe(reordered);
    expect(new ComposerDraftStore().get(key, true)?.attachments).toEqual([last, first]);

    clearStoredComposerDrafts();
    const local = { path: "/project/previous.png", name: "previous.png", size: 8, mime: "image/png", kind: "image", url: "" };
    localStorage.setItem(storageKey, JSON.stringify({ text: "previous draft", quotedContext: null, sessionMentions: [], localAttachments: [local] }));
    expect(new ComposerDraftStore().get(key, true)?.attachments).toEqual([local]);
  });

  it("enforces opt-in persistence, drops discarded text, deletes unloaded drafts, and clears only drafts on logout", () => {
    const optInStore = new ComposerDraftStore();
    optInStore.set(key, draft);
    expect(optInStore.get(key)).toBe(draft);
    expect(localStorage.getItem(storageKey)).toBeNull();
    optInStore.set(key, draft, true);
    expect(new ComposerDraftStore().get(key, false)).toBeUndefined();

    clearStoredComposerDrafts();
    const discardStore = new ComposerDraftStore();
    discardStore.set(key, draft, true);
    discardStore.set(key, { ...draft, text: "", quotedContext: null, sessionMentions: [] }, true);
    expect(discardStore.get(key)?.attachments).toEqual(draft.attachments);
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();

    clearStoredComposerDrafts();
    const deleteStore = new ComposerDraftStore();
    deleteStore.set(key, draft, true);
    new ComposerDraftStore().delete(key);
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
    deleteStore.set(key, draft, true);
    deleteStore.set("new:chat", draft, true);
    localStorage.setItem("nanobot.test.other", "keep");
    clearStoredComposerDrafts();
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
    vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
    const updated = { ...draft, text: "latest draft" };
    store.set(key, updated, true);
    expect(store.get(key)).toBe(updated);
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
    vi.spyOn(localStorage, "getItem").mockImplementation(() => { throw new Error("disabled"); });
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
  });
});

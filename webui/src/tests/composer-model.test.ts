import { describe, expect, it, vi } from "vitest";
import { WaitingPromptStore } from "../../../packages/client-core/waiting-prompt";
import { FirstMessageDelivery, trackSubmission } from "@/application/composer/delivery";
import { draftScope, watchUpload } from "@/application/composer/draft";
import { queueActions, restoreQueuedPrompt, type QueuedPrompt } from "@/application/composer/queue";
import { planSubmission, promptTextBytes, sendDraft, utf8Bytes } from "@/application/composer/submission";
import { formatTextLimitBudget } from "@/components/thread/useComposerValidation";
import { ComposerDraftStore } from "@/lib/composer-draft";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const draft = (text: string) => ({ text, attachments: [], sessionMentions: [], quotedContext: null });
const request = {
  content: "hello", prompt: "preview", draftKey: "new:chat", persistDraft: false,
  workspaceScope: null, modelPreset: null, transition: (enter: () => void) => enter(),
  finishTransition: () => {}, moveOptions: () => {},
};

describe("first-message delivery", () => {
  it("cancels before entry and ignores late assignment and creation during a replacement attempt", async () => {
    const first = new FirstMessageDelivery<string>(new ComposerDraftStore());
    let enter!: () => void;
    const create = vi.fn(async () => "not-created");
    const beforeEntry = first.open({ ...request, transition: callback => { enter = callback; }, create });
    first.cancel();
    enter();
    expect(await beforeEntry).toBe(false);
    expect(create).not.toHaveBeenCalled();

    const old = deferred<string>();
    let assign!: (id: string) => void;
    const moveOptions = vi.fn();
    const cancelled = first.open({ ...request, moveOptions, create: (_scope, _message, _preset, assigned) => {
      assign = assigned!;
      return old.promise;
    } });
    first.cancel();
    expect(await cancelled).toBe(false);
    const next = first.open({ ...request, create: async () => "next" });
    assign("old");
    old.resolve("old");
    await old.promise;
    expect(moveOptions).not.toHaveBeenCalled();
    expect(first.getSnapshot()).toMatchObject({ landingChatId: null, pendingFirstTargetChatId: "next" });
    first.cancel();
    expect(await next).toBe(false);
  });

  it("lands once, only on the created chat, waits for delivery and preserves a newer welcome draft", async () => {
    const store = new ComposerDraftStore([[request.draftKey, draft("hello")]]);
    const first = new FirstMessageDelivery<string>(store);
    const upload = deferred<void>();
    const send = vi.fn(() => ({ turnId: "turn", sideChannel: false, delivery: upload.promise }));
    const create = deferred<string>();
    const result = first.open({ ...request, create: (_scope, _message, _preset, assigned) => {
      assigned?.("created");
      return create.promise;
    } });
    first.land("created", send);
    expect(send).not.toHaveBeenCalled();
    store.set(request.draftKey, draft("new"));
    create.resolve("created");
    await create.promise;
    first.land("other", send);
    expect(send).not.toHaveBeenCalled();
    first.land("created", send);
    first.land("created", send);
    expect(send).toHaveBeenCalledOnce();
    expect(store.get(request.draftKey)?.text).toBe("new");
    upload.reject(new Error("lost"));
    expect(await result).toBe(false);
  });
});

describe("draft handoff", () => {
  it("only clears the same accepted draft, never a replacement with identical text", async () => {
    const store = new ComposerDraftStore([["chat", draft("again")]]);
    const pending = deferred<boolean>();
    const reset = vi.fn();
    const sent = sendDraft({ content: "again", preserveContext: false }, () => pending.promise, store, "chat", reset);
    store.discard("chat");
    store.set("chat", draft("again"));
    pending.resolve(true);
    await sent;
    expect(store.has("chat")).toBe(true);
    expect(reset).not.toHaveBeenCalled();
  });

  it("restores the original temporary session off-screen without recalling the active chat or persisting", async () => {
    const store = new ComposerDraftStore();
    const { draftKey: key, persistDraft: persist } = draftScope("websocket:temp", true, true);
    const target = { key, store, persist, active: () => false, recall: vi.fn(), invalidate: vi.fn(), restored: vi.fn(), failed: vi.fn() };
    const upload = deferred<void>();
    watchUpload(target, { turnId: "turn", delivery: upload.promise }, draft("old"), vi.fn());
    upload.reject(new Error("offline"));
    await Promise.resolve();
    expect(persist).toBe(false);
    expect(store.get(key)?.text).toBe("old");
    expect(target.invalidate).toHaveBeenCalledWith(key);
    expect(target.recall).not.toHaveBeenCalled();
    expect(target.failed).not.toHaveBeenCalled();
  });

  it("does not transfer viewport ownership to a continuation or a side channel", () => {
    const record = vi.fn();
    const message = { content: "reply", options: { continueActiveTurn: true } };
    trackSubmission("chat", { sideChannel: false, turnId: "id" }, message, undefined, record, vi.fn());
    trackSubmission("chat", { sideChannel: true }, { content: "/help" }, undefined, record, vi.fn());
    expect(record).not.toHaveBeenCalled();
    expect(planSubmission({ text: "!cmd", quotedContext: "quote" }, {
      isStreaming: false, isUserShell: true, canStop: false, slashCommands: [], maxTextBytes: 256,
    }).kind).toBe("shellContext");
  });

  it("measures UTF-8 prompt bytes and formats inline text-limit budgets across B, KB, and MB limits", () => {
    expect(utf8Bytes("abc")).toBe(3);
    expect(utf8Bytes("你好")).toBe(6);
    expect(utf8Bytes("🚀")).toBe(4);
    expect(promptTextBytes({ text: "  hello  " })).toBe(5);
    expect(promptTextBytes({ text: "hello", quotedContext: "quote" })).toBeGreaterThan(5);

    expect(formatTextLimitBudget(6, 4)).toEqual({ used: "6", max: "4 B" });
    expect(formatTextLimitBudget(55_500, 64 * 1024)).toEqual({ used: "54.2", max: "64 KB" });
    expect(formatTextLimitBudget(64 * 1024, 64 * 1024)).toEqual({ used: "64.0", max: "64 KB" });
    expect(formatTextLimitBudget(64 * 1024 + 1, 64 * 1024)).toEqual({ used: "64.1", max: "64 KB" });
    expect(formatTextLimitBudget(80_282, 64 * 1024)).toEqual({ used: "78.4", max: "64 KB" });
    expect(formatTextLimitBudget(1537, 1536)).toEqual({ used: "1.6", max: "1.5 KB" });
    expect(formatTextLimitBudget(1024 * 1024 + 1, 1024 * 1024)).toEqual({ used: "1.1", max: "1 MB" });
  });
});

describe("guidance handoff to client-core", () => {
  it("preserves order, first owner, anchor offsets and pause across mixed-page history", () => {
    const restored = restoreQueuedPrompt([
      { id: "a", text: "one", autoSendPageId: "here", cliApps: [{ name: "cli", display_name: "first" }] },
      { id: "b", text: "two", autoSendPageId: "away", anchors: [{ start: 0, end: 3, path: "/file" }], cliApps: [{ name: "cli" }] },
    ], "here");
    expect(restored).toMatchObject({ id: "a", text: "one\ntwo", autoPaused: true,
      anchors: [{ start: 4, end: 7, path: "/file" }], cliApps: [{ name: "cli", display_name: "first" }] });
  });

  it("rejects stale edits, dispatches on matching completion only and retains failed guidance in order", () => {
    const store = new WaitingPromptStore<QueuedPrompt>(null, {
      persistent: true, pageId: () => "page", retired: () => false, persist: vi.fn(), retain: vi.fn(), release: vi.fn(),
    });
    const onSend = vi.fn(() => false);
    const actions = (completedTurnIds?: string[]) => queueActions(store, store.getSnapshot(), {
      isStreaming: !completedTurnIds, activeTurnId: completedTurnIds ? null : "active", completedTurnIds,
    }, { disabled: false, validate: () => true, onSend, onSendAttempt: vi.fn() }, () => ({ id: "first", autoSendPageId: "page" }));
    const stale = actions();
    stale.enqueue(stale.collect({ text: "first" }));
    actions().enqueue(actions().collect({ text: "second" }));
    expect(stale.clear()).toBe(false);
    expect(stale.enqueue(stale.collect({ text: "late" }))).toBe(false);
    actions(["other"]).observe(false);
    expect(onSend).not.toHaveBeenCalled();
    actions(["active"]).observe(false);
    actions(["active"]).observe(false);
    expect(onSend).toHaveBeenCalledOnce();
    expect(onSend).toHaveBeenCalledWith("first\nsecond");
    expect(store.getSnapshot().prompt).toMatchObject({ autoPaused: true, text: "first\nsecond" });
  });
});

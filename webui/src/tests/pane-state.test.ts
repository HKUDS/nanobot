import { describe, expect, it } from "vitest";
import { FilePreviewStore } from "@/application/pane/file-previews";
import { Pane, paneSidebar } from "@/application/pane/pane";
import { paneTarget, paneView } from "@/application/pane/view";

const a = { key: "websocket:a", chatId: "a" };
const b = { key: "websocket:b", chatId: "b" };

describe("Pane", () => {
  it("keeps the side slot, dismissal and submitted turn local even for two views of the same chat", () => {
    const files = new FilePreviewStore();
    const left = new Pane(a.key, false, files);
    const right = new Pane(a.key, false, files);
    left.recordSubmittedTurn("a", "sent");
    left.setInspector("subagent", true);
    right.setInspector("context", true);
    expect(left.getSnapshot()).toMatchObject({ slot: "subagent", subagentDismissToken: 0, submitted: { turnId: "sent" } });
    expect(right.getSnapshot()).toMatchObject({ slot: "context", subagentDismissToken: 1, submitted: null });
    expect(right.pendingTurn("a")).toBeUndefined();
    left.visit(b.key, false, files);
    expect(left.getSnapshot().submitted).toBeNull();
    expect(left.pendingTurn("a")).toBe("sent");
    left.forgetPendingTurn("a");
    expect(left.pendingTurn("a")).toBeUndefined();
    expect(right.getSnapshot().slot).toBe("context");
  });

  it("retains only the exiting file frame, never lets a stale exit dismiss its replacement", () => {
    const files = new FilePreviewStore();
    const pane = new Pane(a.key, false, files);
    const sidebar = () => paneSidebar(pane.getSnapshot(), a.key, files.get(a.key));
    pane.openFile("one");
    pane.openFile("two");
    expect(pane.closeFile("file:two")).toBeUndefined();
    expect(sidebar()).toMatchObject({ active: { value: "one" }, closing: false });
    const firstExit = pane.closeFile()!;
    expect(files.get(a.key).tabs).toEqual([]);
    expect(sidebar()).toMatchObject({ active: { value: "one" }, closing: true, open: true });
    pane.openFile("two");
    const secondExit = pane.closeFile("file:two")!;
    firstExit();
    expect(sidebar()).toMatchObject({ active: { value: "two" }, closing: true });
    pane.setInspector("subagent", true);
    secondExit();
    expect(sidebar()).toMatchObject({ active: undefined, closing: false, contextOpen: false, open: true });
    pane.setInspector("context", true);
    pane.setInspector("subagent", false);
    expect(sidebar().contextOpen).toBe(true);
    pane.openFile("three");
    pane.setInspector("context", false);
    expect(sidebar()).toMatchObject({ active: { value: "three" }, contextOpen: false });
    pane.closeFile()!();
    expect(sidebar().open).toBe(false);
  });

  it("carries only docked context across visits, without discarding the destination's hidden tabs", () => {
    const files = new FilePreviewStore();
    const pane = new Pane(a.key, false, files);
    pane.openFile("a.txt");
    files.open(b.key, "b.txt");
    pane.setInspector("context", true);
    expect(files.get(a.key).tabs).toEqual([]);
    pane.visit(b.key, false, files);
    const read = () => paneSidebar(pane.getSnapshot(), b.key, files.get(b.key));
    expect(read()).toMatchObject({ contextOpen: true, active: undefined });
    pane.visit(b.key, true, files);
    expect(read()).toMatchObject({ contextOpen: false, active: { value: "b.txt" } });
    pane.setInspector("context", true);
    pane.visit(a.key, true, files);
    expect(pane.getSnapshot().slot).toBe("files");
    pane.setInspector("subagent", true);
    pane.visit(b.key, false, files);
    expect(read().open).toBe(false);
  });
});

describe("pane view identity", () => {
  const welcome = {
    target: paneTarget(null, null, false), draftKey: "new:chat", landingChatId: null,
    hasMessages: false, hasOpeningPrompt: false, loading: false, failed: false,
  };
  const chat = { ...welcome, target: paneTarget(a, null, false), draftKey: a.key };

  it("distinguishes a stream in flight from history and preview ownership", () => {
    expect(paneTarget(null, a.key, false)).toMatchObject({
      streamChatId: "a", chatId: null, historyKey: a.key, previewSessionKey: null, waitingForSession: true,
    });
    expect(paneTarget(a, null, true)).toMatchObject({ historyKey: null, previewSessionKey: a.key });
    expect(paneTarget({ ...b, kind: "channel" }, a.key, false)).toMatchObject({
      streamChatId: "b", historyKey: b.key, previewSessionKey: null,
    });
  });

  it("transfers only the opening draft's form on assignment and ignores stale welcome messages", () => {
    const hero = paneView(null, { ...welcome, hasMessages: true });
    expect(hero.welcomeViewport).toBe(true);
    const sending = { openingDraftKey: welcome.draftKey, hasOpeningPrompt: true };
    const opening = paneView(hero.identity, { ...welcome, ...sending });
    expect(opening).toMatchObject({ opening: true, showFirstPrompt: true, welcomeViewport: false });
    const landed = paneView(opening.identity, { ...chat, ...sending, landingChatId: "a" });
    expect(landed.identity.form).toBe(hero.identity.form);
    expect(landed.showFirstPrompt).toBe(true);
    const switched = paneView(landed.identity, { ...welcome, draftKey: "new:temporary", ...sending });
    expect(switched.showFirstPrompt).toBe(false);
    expect(switched.identity.form).not.toBe(landed.identity.form);
  });

  it("never returns to a cold placeholder after the conversation first mounts", () => {
    const loading = { ...chat, loading: true };
    const cold = paneView(null, loading);
    expect(cold.welcomeViewport).toBe(true);
    const loaded = paneView(cold.identity, { ...chat, hasMessages: true });
    expect(paneView(loaded.identity, loading).welcomeViewport).toBe(false);
    expect(paneView(loaded.identity, { ...chat, failed: true })).toMatchObject({
      initialHistoryFailed: true, showHeroComposer: false,
    });
  });
});

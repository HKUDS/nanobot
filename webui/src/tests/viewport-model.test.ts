import { describe, expect, it, vi } from "vitest";
import { HistoryAnchor } from "@/application/viewport/history-anchor";
import { MessageLayout, projectHistory, targetWindowSize } from "@/application/viewport/history-window";
import { ViewportNavigation } from "@/application/viewport/navigation";
import { ViewportScroll, type ScrollContext } from "@/application/viewport/scroll";
import type { UIMessage } from "@/lib/types";

function message(id: string, role: UIMessage["role"] = "user", turnId = id): UIMessage {
  return { id, role, turnId, content: id, createdAt: 1 };
}

describe("history window", () => {
  it("counts only delivered prompts but keeps failed rows in the rail order", () => {
    const failed: UIMessage = { ...message("failed"), deliveryStatus: "failed" };
    const view = projectHistory([message("a"), failed, message("c"), { ...failed, id: "d" }], 2);
    expect(view).toMatchObject({ hiddenMessageCount: 2, hiddenUsers: 1, latestPromptId: "c", railUserIds: "a\nfailed\nc\nd" });
  });

  it("extends search up to but not across the prior turn and skips geometry only for a stable streaming tail", () => {
    const messages = [message("old", "assistant"), message("trace", "assistant", "turn"), message("hit", "assistant", "turn"),
      ...Array.from({ length: 125 }, (_, i) => message(String(i)))];
    expect(targetWindowSize(messages, { id: "hit", query: "hit" })).toBe(127);
    expect(targetWindowSize(messages, { id: "hit" })).toBe(126);
    const layout = new MessageLayout();
    const tail = [{ ...message("answer", "assistant"), isStreaming: true }];
    expect(layout.commit(tail, true, "composer")).toBe(true);
    expect(layout.commit([{ ...tail[0], content: "more" }], true, "composer")).toBe(false);
    expect(layout.commit(tail, true, "new composer")).toBe(true);
    expect(layout.commit([message("prompt"), ...tail], true, "new composer")).toBe(true);
  });
});

describe("history anchor", () => {
  it("keeps one row through clamped corrections and slot release, yielding to native user scrolling", () => {
    const port = { scrollTop: 200, scrollHeight: 900, clientHeight: 500 };
    let top = 210;
    const visibleRow = vi.fn(() => ({ identity: "row", scrollTop: port.scrollTop, offsetTop: top - port.scrollTop }));
    const jumpTo = vi.fn((next: number) => { port.scrollTop = next; });
    const anchor = new HistoryAnchor({ visibleRow, offsetTop: () => top - port.scrollTop, jumpTo });
    anchor.beforePrepend(port);
    top += 300;
    anchor.afterRender(port, false);
    expect(port.scrollTop).toBe(400);
    anchor.reconcile(port);
    expect(jumpTo).toHaveBeenCalledTimes(1);
    anchor.releaseHeader(48);
    anchor.reconcile(port);
    expect(port.scrollTop).toBe(352);
    port.scrollTop = 150;
    top += 90;
    anchor.reconcile(port);
    expect(visibleRow).toHaveBeenCalledTimes(2);
    expect(port.scrollTop).toBe(150);
  });

  it("consumes a height fallback exactly once, even during streaming, and clears it on reset", () => {
    const port = { scrollTop: 40, scrollHeight: 700, clientHeight: 500 };
    const jumpTo = vi.fn();
    const anchor = new HistoryAnchor({ visibleRow: () => null, offsetTop: () => null, jumpTo });
    anchor.beforePrepend(port);
    port.scrollHeight += 100;
    anchor.afterRender(port, true);
    expect(jumpTo).toHaveBeenCalledWith(140);
    anchor.afterRender(port, false);
    anchor.beforePrepend(port);
    anchor.reset();
    anchor.afterRender(port, false);
    expect(jumpTo).toHaveBeenCalledTimes(1);
  });
});

function navigation() {
  const motion = {
    takeUserControl: vi.fn(), navigateHistoryToPrompt: vi.fn(), followOpeningLayout: vi.fn(), finishOpeningLayout: vi.fn(),
    updateTurn: vi.fn(), anchorSubmittedPrompt: vi.fn(), updateSubmittedPromptId: vi.fn(),
  };
  const view = {
    findPrompt: vi.fn(() => false), clearAnchor: vi.fn(), clearPrepend: vi.fn(), resetHeader: vi.fn(),
    scrollToEnd: vi.fn(), oversized: vi.fn(() => true), setCount: vi.fn(),
  };
  return { model: new ViewportNavigation(null, motion, view), motion, view };
}

describe("viewport destinations", () => {
  it("prefers mounted prompts, then cursors, then live rows; an obsolete frame cannot hijack a new target", () => {
    const { model, motion, view } = navigation();
    const index = { prompts: [{ id: "a", cursor: "page" }], cancel: vi.fn(), jump: vi.fn(), latest: vi.fn(), window: {} };
    model.jump("a", [], index);
    expect(index.jump).toHaveBeenCalledWith("a");
    model.jump("b", [message("b")], index);
    expect(index.latest).toHaveBeenCalledOnce();
    view.findPrompt.mockReturnValue(true);
    const stale = model.promptFrame();
    const cancel = model.target({ id: "c" }, [message("c")]);
    stale?.();
    expect(motion.navigateHistoryToPrompt).not.toHaveBeenCalled();
    model.promptFrame()?.();
    expect(motion.navigateHistoryToPrompt).toHaveBeenCalledWith("c");
    expect(model.pending).toBe(false);
    cancel();
    model.jump("a", [], index);
    expect(index.jump).toHaveBeenCalledOnce();
    expect(motion.navigateHistoryToPrompt).toHaveBeenLastCalledWith("a");
  });

  it("holds the running opening only until the frame fits and updates canonical prompt IDs without re-anchoring", () => {
    const { model, motion } = navigation();
    expect(model.changeConversation("thread", true)).toBe(false);
    model.open("thread", true, [message("a")], true);
    model.updateTurn([message("a")], "turn", true, null);
    const jump = vi.fn();
    model.finishOpening(700, 600, true, jump);
    expect(motion.finishOpeningLayout).not.toHaveBeenCalled();
    model.finishOpening(600, 600, true, jump);
    model.finishOpening(500, 600, true, jump);
    expect(jump).toHaveBeenCalledOnce();
    model.updateTurn([message("local", "user", "turn")], "turn", true, "turn");
    model.updateTurn([message("canonical", "user", "turn")], "turn", true, null);
    expect(motion.anchorSubmittedPrompt).toHaveBeenCalledOnce();
    expect(motion.updateSubmittedPromptId).toHaveBeenCalledWith("canonical");
    expect(model.changeConversation("other", false)).toBe(true);
    expect(model.pending).toBe(true);
  });
});

function scrolling() {
  const port = { scrollTop: 200, clientHeight: 600, scrollHeight: 1200 };
  const state: ScrollContext = {
    conversationReady: true, hasMessages: true, messageCount: 150, hiddenMessageCount: 30,
    loadingOlder: false, hasMoreBefore: true, olderError: null, onLoadOlder: vi.fn(), historySlotKey: null,
  };
  const view = {
    current: () => state, destinations: { pending: false, jumping: false }, endTop: () => 600, firstKey: () => "first",
    setAtTop: vi.fn(), resetHeader: vi.fn(), holdHeader: vi.fn(), capture: vi.fn(), clearAnchor: vi.fn(), observeAnchor: vi.fn(),
    beforePrepend: vi.fn(), expand: vi.fn(), returnToLive: vi.fn(), updateVisibility: vi.fn(),
  };
  let suppressed = false;
  const motion = {
    takeUserControl: vi.fn(), handleUserScrollIntent: vi.fn(), observeScroll: () => "user" as const,
    isBrowsingHistory: () => true, isAutoFollowSuppressed: () => suppressed,
    setAutoFollowSuppressed: vi.fn((value: boolean) => { suppressed = value; }),
  };
  const spring = { wheel: () => false, leaveBoundary: vi.fn(), startTouch: vi.fn(), moveTouch: vi.fn(), endTouch: () => true };
  return { port, state, view, motion, spring, scroll: new ViewportScroll(view, motion, spring) };
}

describe("viewport scroll ownership", () => {
  it("prefetches local rows but waits for a touch release before fetching remote history", () => {
    const { port, state, view, scroll } = scrolling();
    scroll.scroll(port, false);
    expect(view.expand).not.toHaveBeenCalled();
    scroll.scroll(port);
    expect(view.expand.mock.calls[0][0](120)).toBe(150);
    state.hiddenMessageCount = 0;
    port.scrollTop = 0;
    scroll.startTouch();
    scroll.scroll(port);
    scroll.intent(port, -180, "touch");
    expect(state.onLoadOlder).not.toHaveBeenCalled();
    scroll.endTouch(port, false);
    expect(state.onLoadOlder).toHaveBeenCalledOnce();
  });

  it("pages a detached window and returns to live only on forward movement with no pending jump", () => {
    const { port, state, view, scroll } = scrolling();
    state.navigation = { window: { hasMoreAfter: true }, newer: vi.fn(), loading: false, error: null, target: null };
    port.scrollTop = 580;
    scroll.scroll(port);
    expect(state.navigation.newer).toHaveBeenCalledOnce();
    state.navigation.window = { hasMoreAfter: false };
    port.scrollTop = 570;
    scroll.scroll(port);
    view.destinations.jumping = true;
    scroll.intent(port, 1, "keyboard");
    expect(view.returnToLive).not.toHaveBeenCalled();
    view.destinations.jumping = false;
    port.scrollTop = 590;
    scroll.scroll(port);
    expect(view.returnToLive).toHaveBeenCalledOnce();
  });

  it("suppresses passive return-to-live and forwards interaction holds to motion", () => {
    const { port, state, view, motion, scroll } = scrolling();
    state.navigation = { window: { hasMoreAfter: true }, newer: vi.fn(), loading: false, error: null, target: null };
    scroll.setAutoFollowSuppressed(true);
    expect(motion.setAutoFollowSuppressed).toHaveBeenCalledWith(true);
    port.scrollTop = 500;
    scroll.scroll(port);
    expect(state.navigation.newer).toHaveBeenCalledOnce();
    state.navigation.window = { hasMoreAfter: false };
    port.scrollTop = 570;
    scroll.scroll(port);
    port.scrollTop = 590;
    scroll.scroll(port);
    expect(view.returnToLive).not.toHaveBeenCalled();
    scroll.intent(port, 1, "keyboard");
    expect(view.returnToLive).not.toHaveBeenCalled();

    scroll.setAutoFollowSuppressed(false);
    expect(motion.setAutoFollowSuppressed).toHaveBeenLastCalledWith(false);
    port.scrollTop = 595;
    scroll.scroll(port);
    expect(view.returnToLive).toHaveBeenCalledOnce();
  });
});

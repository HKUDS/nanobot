import type { UIMessage } from "@/lib/types";
import { INITIAL_HISTORY_WINDOW, targetWindowSize, type PromptTarget } from "./history-window";

interface PromptIndex {
  prompts: readonly { id: string; cursor?: string }[];
  window: object | null;
  cancel(): void;
  latest(): void;
  jump(id: string): void;
}

interface NavigationView {
  findPrompt(id: string): boolean;
  resetHeader(): void;
  clearAnchor(): void;
  clearPrepend(): void;
  setCount(count: number | ((previous: number) => number)): void;
  scrollToEnd(smooth: boolean): void;
  oversized(): boolean;
}

interface NavigationMotion {
  takeUserControl(): void;
  navigateHistoryToPrompt(id: string): void;
  followOpeningLayout(): void;
  finishOpeningLayout(): void;
  updateTurn(id: string | null, streaming: boolean): void;
  anchorSubmittedPrompt(id: string): void;
  updateSubmittedPromptId(id: string): void;
}

/** Owns destinations across renders. A prompt may need a page fetch, a wider window, then a frame. */
export class ViewportNavigation {
  private pendingLatest = true;
  private pendingPrompt: string | null = null;
  private anchoredTurn: string | null = null;
  private opening: UIMessage[] | "await-layout" | null = null;

  constructor(
    private identity: string | null,
    private readonly motion: NavigationMotion,
    private readonly view: NavigationView,
  ) {}

  get pending() { return this.pendingLatest || !!this.pendingPrompt; }
  get jumping() { return !!this.pendingPrompt; }

  changeConversation(identity: string | null, fromWelcome: boolean) {
    if (identity === this.identity) return false;
    const adopting = fromWelcome && this.identity === null;
    this.identity = identity;
    if (adopting) return false;
    this.pendingLatest = true;
    this.anchoredTurn = this.opening = null;
    this.view.clearPrepend();
    return true;
  }

  returnToLive(index: PromptIndex | undefined) {
    index?.latest();
    if (!index?.window) return this.view.scrollToEnd(true);
    this.pendingLatest = true;
    this.view.setCount(INITIAL_HISTORY_WINDOW);
  }

  private claimPrompt() {
    this.view.clearPrepend();
    this.pendingLatest = false;
  }

  private navigate(id: string) {
    if (!this.view.findPrompt(id)) return false;
    this.view.clearAnchor();
    this.view.resetHeader();
    this.motion.navigateHistoryToPrompt(id);
    return true;
  }

  jump(id: string, latest: UIMessage[], index?: PromptIndex) {
    index?.cancel();
    this.pendingPrompt = null;
    if (this.navigate(id)) return;
    if (index?.prompts.some((prompt) => prompt.id === id && prompt.cursor)) {
      this.motion.takeUserControl();
      return index.jump(id);
    }
    const start = latest.findIndex((message) => message.id === id);
    if (start < 0) return;
    if (index?.window) index.latest();
    this.motion.takeUserControl();
    this.pendingPrompt = id;
    this.view.setCount((count) => Math.max(count, latest.length - start));
  }

  target(target: PromptTarget, messages: UIMessage[]) {
    this.claimPrompt();
    this.pendingPrompt = target.id;
    this.motion.takeUserControl();
    this.view.setCount(targetWindowSize(messages, target));
    return () => { if (this.pendingPrompt === target.id) this.pendingPrompt = null; };
  }

  promptFrame() {
    const id = this.pendingPrompt;
    if (!id || !this.view.findPrompt(id)) return;
    return () => {
      if (this.pendingPrompt === id && this.navigate(id)) this.pendingPrompt = null;
    };
  }

  open(key: string | null, hasMessages: boolean, messages: UIMessage[], running: boolean) {
    if (!this.pendingLatest) return;
    if (!key) this.pendingLatest = false;
    this.view.scrollToEnd(false);
    if (!key || !hasMessages) return;
    this.pendingLatest = false;
    if (running) {
      this.opening = messages;
      this.motion.followOpeningLayout();
      // A direct answer append bypasses updateTurn but also ends the opening snapshot.
      return () => this.advanceOpening();
    }
  }

  private advanceOpening() {
    // During welcome handoff the scrollport can briefly be as tall as the transcript.
    this.opening = this.view.oversized() ? "await-layout" : null;
    if (!this.opening) this.motion.finishOpeningLayout();
  }

  updateTurn(messages: UIMessage[], active: string | null, streaming: boolean, submitted: string | null) {
    if (Array.isArray(this.opening) && this.opening !== messages) this.advanceOpening();
    this.motion.updateTurn(active, streaming);
    const turn = submitted ?? this.anchoredTurn;
    const prompt = turn && messages.find((message) => message.role === "user" && message.turnId === turn);
    if (!prompt) return;
    if (!submitted || this.anchoredTurn === submitted) return this.motion.updateSubmittedPromptId(prompt.id);
    this.anchoredTurn = submitted;
    this.claimPrompt();
    if (this.opening === "await-layout") this.opening = null;
    this.view.resetHeader();
    this.motion.anchorSubmittedPrompt(prompt.id);
  }

  finishOpening(height: number, frame: number, following: boolean, jump: () => void) {
    if (this.opening !== "await-layout" || height <= 0 || height > frame) return;
    this.opening = null;
    if (following) {
      jump();
      this.motion.finishOpeningLayout();
    }
  }
}

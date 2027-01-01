import type { SendAttachment, SendOptions } from "@/application/composer/message";
import { hasPendingAgentActivity } from "@/lib/activity-timeline";
import type { NanobotClient } from "@/lib/nanobot-client";
import { mountedTurnPrompt } from "@/lib/received-turn-reply";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import { ThreadTranscript, type ThreadTranscriptSnapshot } from "@/lib/thread-transcript";
import type { InboundEvent, UIMessage } from "@/lib/types";
import { createSendingMessage, deliver, type DeliveryClient, type SubmittedTurn } from "./delivery";
import { ThreadHistory, type HistoryClient, type HistorySource } from "./history";
import { LiveThread, type ThreadSnapshot } from "./live-thread";
import type { StreamClock } from "./stream-batch";

type ThreadClient = DeliveryClient & HistoryClient & Pick<NanobotClient,
  "onStatus" | "connectionSession" | "onTranscript" | "onChat" | "onRunStatus" | "onError"
  | "restorePendingRun" | "getRunTurnId" | "finishRunLocally" | "stops" | "requestMutation">;

interface ThreadScope {
  client: ThreadClient;
  chatId: string | null;
  history?: HistorySource;
  cache?: ThreadMessageCache;
  temporary?: boolean;
  readOnly?: boolean;
  initialMessages?: UIMessage[];
  clock: StreamClock;
}

interface ThreadEffects {
  onFailure?: (failure: { failure_kind?: string; failure_error_kind?: string }) => void;
  onTurnEnd?: () => void;
  onDetach?: (messages: UIMessage[]) => void;
}

export function hasPendingActivity(messages: UIMessage[], completed: readonly string[]) {
  if (!completed.length) return hasPendingAgentActivity(messages);
  const ended = new Set(completed);
  return hasPendingAgentActivity(messages.filter((row) => !row.turnId || !ended.has(row.turnId)));
}

/** Only an unmerged, mounted answer can take text updates directly. The row
 * reference is the subscription token: a late frame cannot target a reused id. */
export class AnswerStream {
  private active?: { row: UIMessage; render: (row: UIMessage) => void };
  private nextAppend?: () => void;

  onNextAppend(listener: () => void) {
    this.nextAppend = listener;
    return () => { if (this.nextAppend === listener) this.nextAppend = undefined; };
  }

  observe(row: UIMessage, render: (row: UIMessage) => void) {
    const active = this.active = { row, render };
    return () => { if (this.active === active) this.active = undefined; };
  }

  append(prior: UIMessage, row: UIMessage) {
    const active = this.active;
    if (active?.row !== prior || row === prior || row.source !== prior.source
      || row.streamId !== prior.streamId || row.turnId !== prior.turnId
      || row.projectionStartSeq !== prior.projectionStartSeq || row.turnPhase !== prior.turnPhase
      || row.responseInputIds?.length !== prior.responseInputIds?.length
      || row.responseInputIds?.some((id, i) => id !== prior.responseInputIds?.[i])) return false;
    active.row = row;
    this.nextAppend?.();
    this.nextAppend = undefined;
    active.render(row);
    return true;
  }
}

/** A single mounted transcript subscriber. The client owns runs and stops, including while detached. */
export class ThreadSession {
  readonly messagesKey: string | null;
  effects: ThreadEffects = {};
  private readonly generation: number;
  private readonly history?: ThreadHistory;
  private preview?: { saved?: ThreadTranscriptSnapshot; live: LiveThread };
  private live?: LiveThread;
  readonly answerStream = new AnswerStream();
  private notify?: (prior?: UIMessage) => void;

  constructor(private readonly scope: ThreadScope) {
    const { client, chatId, history } = scope;
    this.messagesKey = history?.key ?? chatId;
    this.generation = chatId ? client.getRunGeneration(chatId) : 0;
    if (history) this.history = new ThreadHistory(history, client, chatId, {
      current: () => this.current,
      replace: () => this.replace(),
      publish: this.publish,
      save: () => this.save(),
    });
  }

  // A keyed pane can render before its predecessor flushes on detach. Adopt the preview only if
  // the checkpoint is still current when we attach.
  private get current() {
    if (!this.live) {
      const saved = this.messagesKey ? this.scope.cache?.get(this.messagesKey) : undefined;
      this.live = this.preview && this.preview.saved === saved ? this.preview.live : this.createLive(this.scope.initialMessages, saved);
      this.preview = undefined;
    }
    return this.live;
  }

  private createLive(messages?: UIMessage[], saved?: ThreadTranscriptSnapshot) {
    const { history, clock, temporary } = this.scope;
    const owner = new ThreadTranscript(messages, saved, { recordLiveContributions: !temporary });
    owner.paging = { ...owner.paging, loading: !!history && !owner.paging.version,
      hasMoreBefore: history ? owner.paging.hasMoreBefore : false };
    return new LiveThread(owner, clock, this.publish);
  }

  private replace() {
    this.live?.batch.discard();
    this.live = this.createLive();
    return this.live;
  }

  private save() {
    if (this.messagesKey) this.scope.cache?.set(this.messagesKey, this.current.transcript.save());
  }

  getSnapshot = () => {
    if (this.live) return this.live.getSnapshot();
    if (!this.preview) {
      const saved = this.messagesKey ? this.scope.cache?.peek(this.messagesKey) : undefined;
      this.preview = { saved, live: this.createLive(this.scope.initialMessages, saved) };
    }
    return this.preview.live.getSnapshot();
  };
  private publish = (prior?: UIMessage) => { this.notify?.(prior); };

  restorePending(turnId: string | null) {
    const { chatId, client } = this.scope;
    if (chatId) client.restorePendingRun(chatId, this.generation, turnId);
  }

  attach(listener: (snapshot: ThreadSnapshot) => void): () => void {
    const { chatId, client, history } = this.scope;
    let published: ThreadSnapshot | undefined;
    this.notify = prior => {
      const next = this.current.getSnapshot();
      if (next === published) return;
      const tail = next.messages.at(-1);
      if (prior && tail && published?.messages.at(-1) === prior && published.history === next.history
        && tail.id === prior.id && this.answerStream.append(prior, tail)) {
        published = next;
        if (this.messagesKey) this.scope.cache?.updateLoadedAnswer(this.messagesKey, tail);
        return;
      }
      listener(published = next);
    };
    const unsubscribe: Array<() => void> = [];
    if (chatId && !this.scope.readOnly) {
      unsubscribe.push(client.onError((error) => {
        if (error.chatId && error.chatId !== chatId) return;
        this.current.reject(error);
        this.publish();
      }));
    } else if (!chatId && history?.key.startsWith("websocket:")) {
      unsubscribe.push(client.onChat(history.key.slice("websocket:".length), (ev) => {
        if (ev.event === "history_invalidated") this.history?.invalidate();
      }));
    }
    this.history?.refresh();
    if (chatId && !this.scope.readOnly) {
      unsubscribe.push(client.onStatus((status) => {
        if (status !== "open") {
          this.current.disconnect();
          this.publish();
        } else if (client.connectionSession) this.current.transcript.markConnected(client.connectionSession);
      }), client.onTranscript(chatId, (ev) => this.receive(chatId, ev),
        (turn, disconnected) => this.current.readReply(turn, disconnected),
        (turn) => mountedTurnPrompt(this.current.transcript.messages, turn)));
      // Both subscriptions replay synchronously. Let pending text join the checkpoint's open
      // stream before an already-idle run can reset its cursor.
      unsubscribe.push(client.onRunStatus((id, state) => {
        if (id !== chatId || state.active) return;
        this.current.settle();
        this.publish();
      }));
    } else if (chatId) {
      this.current.disconnect();
    }
    this.publish();
    return () => {
      this.notify = undefined;
      for (const off of unsubscribe) off();
      this.history?.detach();
      if (chatId) {
        this.current.flush();
        this.effects.onDetach?.(this.current.transcript.messages);
        this.save();
      }
    };
  }

  private receive(chatId: string, ev: InboundEvent) {
    if (ev.event === "history_invalidated") {
      if (this.history) this.history.invalidate();
      else { this.replace(); this.publish(); }
      return;
    }
    if (ev.event === "turn_failure_notice") {
      this.effects.onFailure?.(ev);
      return;
    }
    const active = ev.event === "retry_status" ? this.scope.client.getRunTurnId(chatId) : undefined;
    this.current.receive(chatId, ev, active);
    this.publish();
    if (ev.event === "turn_end") {
      if (ev.outcome === "failed" && ev.failure_kind !== "model") this.effects.onFailure?.(ev);
      this.effects.onTurnEnd?.();
    }
  }

  send = (content: string, images?: SendAttachment[], options: SendOptions = {},
    prepared?: ReturnType<typeof createSendingMessage>): SubmittedTurn | null => {
    const { chatId, client } = this.scope;
    if (!this.notify || !chatId || (!images?.length && !content.trim())) return null;
    const input = prepared ?? createSendingMessage(content, images, options);
    const live = this.current;
    live.streamError = null;
    live.flush();
    if (options.finalizeActiveTurn) {
      client.finishRunLocally(chatId);
      live.retryStatus = null;
    }
    live.delivery.stage(input, options);
    this.publish();
    return deliver(client, chatId, input, images, options);
  };

  recallTurn = (turnId: string) => {
    if (!this.notify) return;
    if (this.current.recall(turnId)) this.save();
    this.publish();
    this.history?.fillGap();
  };

  dismissStreamError = () => {
    this.current.streamError = null;
    this.publish();
  };

  stop = () => {
    const { chatId, client } = this.scope;
    if (this.notify && chatId) client.stops.request(chatId, (command) => client.sendMessage(chatId, command));
  };

  private async recover(action: "continue" | "dismiss") {
    const { chatId, client } = this.scope;
    const state = this.current.recoveryState;
    if (this.notify && chatId && state) {
      await client.requestMutation(`recovery.${action}`, { chat_id: chatId, recovery_id: state.recovery_id });
    }
  }

  continueRecovery = () => this.recover("continue");
  dismissRecovery = () => this.recover("dismiss");
  refreshHistory = () => { if (this.notify) this.history?.refresh(); };
  loadOlder = async () => { if (this.notify) await this.history?.loadOlder(); };
  loadTraceDetails = async (refs: string[]) => this.notify && this.history ? this.history.loadTraceDetails(refs) : [];
}

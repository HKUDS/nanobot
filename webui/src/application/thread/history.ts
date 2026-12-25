import { persistedCanonicalRunState } from "@/lib/canonical-run-snapshot";
import type { NanobotClient } from "@/lib/nanobot-client";
import { historyContentSnapshot, sameHistoryContent } from "@/lib/thread-display-projection";
import type { ThreadRead } from "@/lib/thread-transcript";
import type { ThreadProjectionEvent, WebuiThreadPersistedPayload } from "@/lib/types";
import type { LiveThread } from "./live-thread";

type Page = WebuiThreadPersistedPayload | null;
type Detail = { ref: string; events: ThreadProjectionEvent[] };

export interface HistorySource {
  key: string;
  latest(signal: AbortSignal): Promise<Page>;
  older(before: string, signal: AbortSignal): Promise<Page>;
  detail(ref: string): Promise<{ events: ThreadProjectionEvent[] }>;
}

export type HistoryClient = Pick<NanobotClient, "threadCache" | "clearGoalState" | "getRunGeneration"
  | "canReconcileCanonicalCompletion" | "reconcileCanonicalCompletion" | "fenceCanonicalCompletedTurns"
  | "settleCompletedRunLifecycle" | "getRunState">;

interface HistoryTarget {
  current(): LiveThread;
  replace(): LiveThread;
  publish(): void;
  save(): void;
}

function generationChanged(body: Page, live: LiveThread) {
  const next = body?.page?.history_generation;
  const current = live.transcript.paging.historyGeneration;
  return next && current && current !== next;
}

/** One active latest reader/cache listener per mounted history. A replacement fences all old work,
 * but an ordinary refresh does not interrupt detail expansion on the same transcript. */
export class ThreadHistory {
  private stopLatest?: () => void;
  private invalidated?: ThreadRead;
  private older?: { live: LiveThread; read: ThreadRead; controller: AbortController };
  private details = new Map<string, Promise<Detail | null>>();

  constructor(private readonly source: HistorySource, private readonly client: HistoryClient,
    private readonly chatId: string | null, private readonly target: HistoryTarget) {}

  detach() {
    this.stopLatest?.();
    this.stopLatest = undefined;
    this.cancelOlder();
    this.details.clear();
  }

  private cancelOlder() {
    const pending = this.older;
    if (!pending) return;
    this.older = undefined;
    pending.controller.abort();
    pending.live.transcript.finishRead(pending.read);
  }

  private replace() {
    this.cancelOlder();
    this.details.clear();
    return this.target.replace();
  }

  invalidate() {
    this.detach();
    const live = this.replace();
    // Begin before any post-edit events. Open the request after the client's invalidation dispatch
    // (which itself cancels all outstanding requests for this chat).
    this.invalidated = live.transcript.begin("initial");
    this.refresh();
  }

  refresh() {
    this.stopLatest?.();
    this.cancelOlder();
    const { source, client, chatId, target } = this;
    const { key } = source;
    const generation = chatId ? client.getRunGeneration(chatId) : 0;
    const revision = target.current().transcript.liveRevision;
    const cached = !this.invalidated && client.threadCache.get(key);
    if (cached && !target.current().transcript.paging.version) {
      this.install(cached, target.current().transcript.begin("initial"), revision, generation, true);
    }
    const live = target.current();
    const read = live.transcript.begin(live.transcript.paging.version ? "latest" : "initial");
    const controller = new AbortController();
    const { signal } = controller;
    let publishing = false;
    const unsubscribe = client.threadCache.subscribe(key, (body) => {
      if (publishing) return;
      controller.abort();
      this.cancelOlder();
      const owner = target.current().transcript;
      this.install(body, owner.begin("latest"), revision, generation);
      this.fillGap();
    });
    this.stopLatest = () => { unsubscribe(); controller.abort(); };
    target.publish();
    const request = async () => {
      if (this.invalidated) await Promise.resolve();
      if (signal.aborted) return;
      try {
        const body = await source.latest(signal);
        if (signal.aborted || live !== target.current()) return;
        this.install(body, read, revision, generation, false, () => {
          publishing = true;
          try {
            if (body) client.threadCache.set(key, body);
            else client.threadCache.delete(key);
          } finally { publishing = false; }
        });
      } catch (error) {
        if (signal.aborted || live !== target.current()) return;
        live.transcript.finishRead(read, (error as Error).message);
        target.publish();
      }
      this.fillGap();
    };
    void request();
    this.fillGap();
  }

  private install(body: Page, read: ThreadRead, revision: number, generation: number,
    seed = false, writeCache?: () => void) {
    const { target, client, chatId } = this;
    const previous = target.current();
    previous.flush();
    const changed = generationChanged(body, previous);
    if (changed && chatId) client.clearGoalState(chatId);
    const live = changed ? this.replace() : previous;
    const owner = live.transcript;
    const accepted = owner.accept(body, changed ? owner.begin("initial") : this.invalidated ?? read);
    if (accepted) {
      this.invalidated = undefined;
      if (changed) live.replayAfterReplacement(previous, revision);
      owner.finishReconnect();
      target.save();
    }
    live.execSourceMessages = owner.messages;
    writeCache?.();
    if (chatId && body && !seed) {
      if (body.page?.record_range) {
        if (accepted) this.settleFragment(live);
      } else if (!owner.hasPendingFragmentGap) {
        const { snapshot, completedTurnIds } = persistedCanonicalRunState(body);
        if (accepted && !snapshot.hasPendingToolCalls
          && client.canReconcileCanonicalCompletion(chatId, generation, completedTurnIds, snapshot)
          && client.reconcileCanonicalCompletion(chatId, generation, completedTurnIds, snapshot)) {
          live.retryStatus = null;
        } else client.fenceCanonicalCompletedTurns(chatId, completedTurnIds);
      }
    }
    target.publish();
  }

  private settleFragment(live: LiveThread) {
    const { chatId, client } = this;
    const completed = live.transcript.fragmentCompletedTurnIds;
    if (!chatId || !completed.length) return;
    client.settleCompletedRunLifecycle(chatId, completed);
    if (!client.getRunState(chatId)?.active) live.retryStatus = null;
  }

  fillGap() {
    const owner = this.target.current().transcript;
    const p = owner.paging;
    if (p.version && p.hasMoreBefore && !p.loading && !p.loadingOlder && !p.olderError
      && (owner.hasPendingFragmentGap || (!owner.messages.length && !p.error))) void this.loadOlder();
  }

  async loadOlder() {
    const live = this.target.current();
    const owner = live.transcript;
    if (!owner.paging.beforeCursor || !owner.paging.hasMoreBefore || owner.paging.loadingOlder) return;
    const controller = new AbortController();
    const operation = { live, read: owner.begin("older"), controller };
    this.older = operation;
    this.target.publish();
    try {
      while (this.older === operation) {
        const body = await this.source.older(operation.read.before!, controller.signal);
        if (this.older !== operation) return;
        if (generationChanged(body, live)) {
          this.refresh();
          return;
        }
        live.flush();
        const previous = historyContentSnapshot(owner.messages, owner.paging.forkBoundaryMessageCount);
        const accepted = owner.accept(body, operation.read);
        const more = accepted && owner.paging.hasMoreBefore && (owner.hasPendingFragmentGap
          || sameHistoryContent(previous, historyContentSnapshot(owner.messages, owner.paging.forkBoundaryMessageCount)));
        if (more) operation.read = owner.begin("older");
        live.execSourceMessages = owner.messages;
        if (accepted) {
          this.target.save();
          this.settleFragment(live);
        }
        this.target.publish();
        if (!more) break;
      }
    } catch (error) {
      if (this.older !== operation) return;
      owner.finishRead(operation.read, (error as Error).message);
      this.target.publish();
    } finally {
      if (this.older === operation) this.older = undefined;
    }
  }

  async loadTraceDetails(refs: string[]) {
    const details = await Promise.all(refs.map((ref) => {
      const existing = this.details.get(ref);
      if (existing) return existing;
      const request: Promise<Detail | null> = this.source.detail(ref).then(({ events }) => {
        if (this.details.get(ref) !== request) return null;
        const live = this.target.current();
        live.flush();
        live.transcript.expandDetail(ref, events);
        live.execSourceMessages = live.transcript.messages;
        this.target.publish();
        return { ref, events };
      }).catch((error: unknown) => {
        if (this.details.get(ref) !== request) return null;
        throw error;
      }).finally(() => {
        if (this.details.get(ref) === request) this.details.delete(ref);
      });
      this.details.set(ref, request);
      return request;
    }));
    return details.filter((detail) => detail !== null);
  }
}

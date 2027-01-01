import { useEffect } from "react";

import { persistedCanonicalRunState } from "@/lib/canonical-run-snapshot";
import { fetchLatestWebuiThread } from "@/lib/latest-thread-request";
import type { NanobotClient } from "@/lib/nanobot-client";

const RECONNECT_READ_CONCURRENCY = 4;

export function useReconnectRuns(client: NanobotClient, getToken: () => string): void {
  useEffect(() => {
    let controller: AbortController | null = null;
    const unsubscribe = client.onStatus((status) => {
      controller?.abort();
      controller = null;
      if (status !== "open") return;
      const chats = client.getUnsettledRunChatIds();
      if (chats.length === 0) return;
      controller = new AbortController();
      const signal = controller.signal;
      const jobs = chats.map((chatId) => ({
        chatId,
        generation: client.getRunGeneration(chatId),
        turnId: client.getRunTurnId(chatId),
      }));
      const recover = async ({ chatId, generation, turnId }: typeof jobs[number]) => {
        const key = client.sessionKeyForChat(chatId);
        if (!key) return;
        const body = await fetchLatestWebuiThread(client, getToken(), key, chatId, signal);
        if (!body || signal.aborted) return;
        const { completedTurnIds, snapshot } = persistedCanonicalRunState(body);
        const mounted = client.hasTranscript(chatId);
        if (body.page?.record_range) {
          if (client.canReconcileCanonicalCompletion(chatId, generation, completedTurnIds, snapshot)) {
            client.threadCache.set(key, body);
          }
          if (!mounted) client.settleCompletedRunLifecycle(chatId, completedTurnIds);
          return;
        }
        const explicitlyCompleted = turnId !== null && completedTurnIds.includes(turnId);
        const canCache = (explicitlyCompleted || (!snapshot.hasPendingToolCalls && !snapshot.activeTurnId))
          && (!turnId || explicitlyCompleted || snapshot.observedTurnIds.includes(turnId))
          && client.canReconcileCanonicalCompletion(chatId, generation, completedTurnIds, snapshot);
        if (canCache) client.threadCache.set(key, body);
        client.settleCompletedRunLifecycle(chatId, completedTurnIds);
        if (!mounted && canCache && !snapshot.hasPendingToolCalls && !snapshot.activeTurnId) {
          client.reconcileCanonicalCompletion(chatId, generation, completedTurnIds, snapshot);
        }
      };
      let nextJob = 0;
      const worker = async () => {
        while (!signal.aborted) {
          const job = jobs[nextJob++];
          if (!job) return;
          try {
            await recover(job);
          } catch {
            // A failed read leaves this run unresolved; other chats can recover.
          }
        }
      };
      void Promise.allSettled(Array.from({ length: Math.min(RECONNECT_READ_CONCURRENCY, jobs.length) }, worker));
    });
    return () => {
      controller?.abort();
      unsubscribe();
    };
  }, [client, getToken]);
}

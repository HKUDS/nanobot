import { useMemo, useRef } from "react";
import { composerUsageSnapshots, type ComposerUsageSnapshot } from "@/lib/model-request";
import type { ComposerContextUsage, ComposerRoundUsage } from "@/components/thread/ComposerUsagePopover";
import type { useNanobotStream } from "@/hooks/useNanobotStream";
import type { RoundUsage } from "@/lib/types";
import { composerContextSnapshots } from "@/lib/context-graph";

function latestComposerContextUsage(messages: ComposerUsageSnapshot[]): ComposerContextUsage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.compacted) {
      return message.estimatedContextTokens !== undefined
        ? { contextTokens: message.estimatedContextTokens, contextWindowTokens: message.contextWindowTokens, estimated: true }
        : null;
    }
    const contextTokens = message.usage?.context_tokens;
    if (
      typeof contextTokens !== "number"
      || !Number.isFinite(contextTokens)
      || contextTokens < 0
    ) {
      continue;
    }
    return {
      contextTokens,
      ...(typeof message.contextWindowTokens === "number"
        ? { contextWindowTokens: message.contextWindowTokens }
        : {}),
    };
  }
  return null;
}

function recentComposerRoundUsage(messages: ComposerUsageSnapshot[]): ComposerRoundUsage[] {
  const recent: ComposerRoundUsage[] = [];
  const seenTurns = new Set<string>();
  for (let index = messages.length - 1; index >= 0 && recent.length < 8; index -= 1) {
    const message = messages[index];
    if (message.compacted) break;
    const turnKey = message.turnId || message.id;
    if (seenTurns.has(turnKey)) {
      continue;
    }

    const rounds: RoundUsage[] = message.roundUsages ?? [];
    if (!rounds.length) continue;
    seenTurns.add(turnKey);
    for (let roundIndex = rounds.length - 1; roundIndex >= 0; roundIndex -= 1) {
      const round = rounds[roundIndex];
      const inputTokens = round.prompt_tokens;
      if (
        recent.length >= 8
        || typeof inputTokens !== "number"
        || !Number.isFinite(inputTokens)
        || inputTokens <= 0
      ) {
        continue;
      }
      const cachedTokens = round.cached_tokens;
      const generationMs = round.generation_ms;
      recent.push({
        inputTokens,
        ...(typeof cachedTokens === "number" && Number.isFinite(cachedTokens)
          ? { cachedTokens }
          : {}),
        ...(typeof generationMs === "number" && Number.isFinite(generationMs)
          ? { generationMs }
          : {}),
      });
    }
  }
  return recent.reverse();
}

/** Keep usage and context graph identities stable across text-only stream flushes. */
export function useThreadUsage({ messages, modelRequests, messagesReady }: Pick<
  ReturnType<typeof useNanobotStream>, "messages" | "modelRequests" | "messagesReady"
>) {
  const usageSourceRef = useRef<{
    messagesReady: boolean;
    modelRequests: typeof modelRequests;
    signature: string;
    usageSnapshots: ReturnType<typeof composerUsageSnapshots>;
    contextGraphSnapshots: ReturnType<typeof composerContextSnapshots>;
  } | null>(null);
  const { usageSnapshots, contextGraphSnapshots } = useMemo(() => {
    if (!messagesReady) {
      const empty = { usageSnapshots: [] as ReturnType<typeof composerUsageSnapshots>, contextGraphSnapshots: [] as ReturnType<typeof composerContextSnapshots> };
      usageSourceRef.current = {
        messagesReady: false,
        modelRequests,
        signature: "",
        ...empty,
      };
      return empty;
    }
    // Streaming text deltas never change usage or context-graph snapshots.
    let signature = "";
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      if (m.kind === "compaction" && m.compaction?.phase === "succeeded") {
        signature += `c:${m.id}:${m.turnId ?? ""}:${m.compaction.turnSeq ?? ""}|`;
      } else if (m.role === "assistant" && m.kind !== "trace" && !m.isStreaming) {
        signature += `a:${m.id}:${m.turnId ?? ""}:${m.completedAt ?? ""}:${m.usage ? 1 : 0}:${m.roundUsages?.length ?? 0}|`;
      } else if (m.turnId && modelRequests.has(m.turnId)) {
        signature += `t:${m.turnId}:${m.id}|`;
      }
    }
    const prev = usageSourceRef.current;
    if (prev && prev.messagesReady && prev.modelRequests === modelRequests && prev.signature === signature) {
      return { usageSnapshots: prev.usageSnapshots, contextGraphSnapshots: prev.contextGraphSnapshots };
    }
    const nextUsage = composerUsageSnapshots(messages, modelRequests);
    const nextContext = composerContextSnapshots(messages, modelRequests);
    usageSourceRef.current = {
      messagesReady: true,
      modelRequests,
      signature,
      usageSnapshots: nextUsage,
      contextGraphSnapshots: nextContext,
    };
    return { usageSnapshots: nextUsage, contextGraphSnapshots: nextContext };
  }, [messages, modelRequests, messagesReady]);
  const composerContextUsage = useMemo(
    () => latestComposerContextUsage(usageSnapshots),
    [usageSnapshots],
  );
  const composerRoundUsage = useMemo(
    () => recentComposerRoundUsage(usageSnapshots),
    [usageSnapshots],
  );
  return { composerContextUsage, composerRoundUsage, contextGraphSnapshots, hasHistory: usageSnapshots.length > 0 };
}

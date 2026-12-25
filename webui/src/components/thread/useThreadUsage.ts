import { useMemo, useRef } from "react";
import { composerUsageSnapshots, type ComposerUsageSnapshot } from "@/lib/model-request";
import type { ComposerContextUsage, ComposerRoundUsage } from "./ComposerUsagePopover";
import type { useNanobotStream } from "@/hooks/useNanobotStream";
import { composerContextSnapshots } from "@/lib/context-graph";

type UsageSource = Pick<ReturnType<typeof useNanobotStream>, "messages" | "modelRequests" | "messagesReady">;

function summarize(snapshots: ComposerUsageSnapshot[]) {
  let composerContextUsage: ComposerContextUsage | null = null;
  const recent: ComposerRoundUsage[] = [];
  const seen = new Set<string>();
  for (let i = snapshots.length - 1; i >= 0 && (!composerContextUsage || recent.length < 8); i--) {
    const { compacted, estimatedContextTokens, contextWindowTokens, usage, turnId, id, roundUsages } = snapshots[i];
    if (compacted) {
      if (!composerContextUsage && estimatedContextTokens !== undefined) {
        composerContextUsage = { contextTokens: estimatedContextTokens, contextWindowTokens, estimated: true };
      }
      break;
    }
    const contextTokens = usage?.context_tokens;
    if (!composerContextUsage && contextTokens !== undefined && Number.isFinite(contextTokens) && contextTokens >= 0) {
      composerContextUsage = { contextTokens };
      if (typeof contextWindowTokens === "number") composerContextUsage.contextWindowTokens = contextWindowTokens;
    }
    const turn = turnId || id;
    if (!roundUsages?.length || seen.has(turn) || recent.length === 8) continue;
    seen.add(turn);
    for (let j = roundUsages.length - 1; j >= 0 && recent.length < 8; j--) {
      const { prompt_tokens: inputTokens, cached_tokens, generation_ms } = roundUsages[j];
      if (inputTokens === undefined || !Number.isFinite(inputTokens) || inputTokens <= 0) continue;
      const round: ComposerRoundUsage = { inputTokens };
      if (Number.isFinite(cached_tokens)) round.cachedTokens = cached_tokens;
      if (Number.isFinite(generation_ms)) round.generationMs = generation_ms;
      recent.push(round);
    }
  }
  return { composerContextUsage, composerRoundUsage: recent.reverse(), hasHistory: snapshots.length > 0 };
}

export function useThreadUsage({ messages, modelRequests, messagesReady }: UsageSource) {
  // Streaming text changes the message array but not the sources of either projection.
  const cache = useRef<{
    modelRequests: typeof modelRequests;
    signature: string;
    value: ReturnType<typeof summarize> & { contextGraphSnapshots: ReturnType<typeof composerContextSnapshots> };
  }>();
  return useMemo(() => {
    if (!messagesReady) {
      cache.current = undefined;
      return { ...summarize([]), contextGraphSnapshots: [] };
    }
    let signature = "";
    for (const m of messages) {
      if (m.kind === "compaction" && m.compaction?.phase === "succeeded") {
        signature += `c:${m.id}:${m.turnId ?? ""}:${m.compaction.turnSeq ?? ""}|`;
      } else if (m.role === "assistant" && m.kind !== "trace" && !m.isStreaming) {
        signature += `a:${m.id}:${m.turnId ?? ""}:${m.completedAt ?? ""}:${m.usage ? 1 : 0}:${m.roundUsages?.length ?? 0}|`;
      } else if (m.turnId && modelRequests.has(m.turnId)) {
        signature += `t:${m.turnId}:${m.id}|`;
      }
    }
    const prev = cache.current;
    if (prev && prev.modelRequests === modelRequests && prev.signature === signature) return prev.value;
    const value = {
      ...summarize(composerUsageSnapshots(messages, modelRequests)),
      contextGraphSnapshots: composerContextSnapshots(messages, modelRequests),
    };
    cache.current = { modelRequests, signature, value };
    return value;
  }, [messages, modelRequests, messagesReady]);
}

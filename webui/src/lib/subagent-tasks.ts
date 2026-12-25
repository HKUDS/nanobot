import type { ChatSummary, UIMessage } from "./types";
export {
  isActiveSubagentTask,
  isLiveSubagentTask,
  isSubagentDecisionOption,
  isSubagentPendingQuestion,
  isSubagentTask,
  isWaitingSubagentTask,
  type ObservedSubagentTask,
  type SubagentDecisionOption,
  type SubagentDeliveryMode,
  type SubagentPendingQuestion,
} from "../../../packages/client-core/subagent-tasks";

export function resolveParentSession(
  session: Pick<ChatSummary, "parentSessionKey" | "parentHandle"> | null | undefined,
  liveParent: { handle?: { name: string } | null; title?: string | null } | null | undefined,
): { key: string; label: string; navigable: boolean } | null {
  const key = session?.parentSessionKey ?? null;
  if (!key) return null;
  const handle = liveParent?.handle?.name ?? session?.parentHandle ?? null;
  const label = handle ? `@${handle}` : (liveParent?.title || null);
  return label ? { key, label, navigable: Boolean(liveParent) } : null;
}

export function latestSubagentInputKey(messages: readonly UIMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user" && !message.sessionMessage) {
      return message.turnId ? `user:${message.turnId}` : `replay:${message.id}`;
    }
  }
  return null;
}

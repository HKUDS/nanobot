import type { CanonicalRunSnapshot } from "../../../packages/client-core/client-run-ledger";
import type { WebuiThreadPersistedPayload } from "./types";

export function persistedCanonicalRunState(body: WebuiThreadPersistedPayload): {
  completedTurnIds: string[];
  snapshot: CanonicalRunSnapshot;
} {
  // User identities and explicit completion are wire facts, not rendered messages.
  const snapshot: CanonicalRunSnapshot = {
    observedTurnIds: Array.from(new Set(body.events.flatMap((event) => (
      event.event === "user_message" && event.turn_id ? [event.turn_id] : []
    )))),
    hasPendingToolCalls: body.has_pending_tool_calls !== false,
    activeTurnId: typeof body.active_turn_id === "string" ? body.active_turn_id : null,
  };
  const completedTurnIds = Array.isArray(body.completed_turn_ids)
    ? body.completed_turn_ids.filter(
        (turnId): turnId is string => typeof turnId === "string" && turnId.length > 0,
      )
    : [];
  return { completedTurnIds: Array.from(new Set(completedTurnIds)), snapshot };
}

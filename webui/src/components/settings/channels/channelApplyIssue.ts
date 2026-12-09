import type { NanobotFeaturesPayload } from "@/lib/types";

/** A successful config write need not have reached the running channel. */
export function channelApplyIssue(payload?: NanobotFeaturesPayload): string | null {
  const action = payload?.last_action;
  return action && (action.ok === false || action.hot_reload === false) ? action.message : null;
}

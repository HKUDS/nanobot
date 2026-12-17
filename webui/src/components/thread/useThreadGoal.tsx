import { useCallback, useMemo } from "react";
import { GoalIsland, useNarrowGoalViewport } from "@/components/thread/GoalIsland";
import { useClient } from "@/providers/ClientProvider";
import type { TFunction } from "i18next";
import type { GoalStateWsPayload } from "@/lib/types";

export function useThreadGoal(
  chatId: string | null,
  historyKey: string | null,
  currentGoalState: GoalStateWsPayload | undefined,
  online: boolean,
  t: TFunction,
) {
  const { client } = useClient();
  const cancelGoal = useCallback(async () => {
    if (!chatId || client.status !== "open") throw new Error(t("thread.composer.cancelGoalOffline"));
    await client.sendSystemCommand(chatId, "/cancel_goal").catch(() => {
      throw new Error(t("thread.composer.cancelGoalFailed"));
    });
    const remainingGoal = client.getGoalState(chatId);
    if (remainingGoal?.active || remainingGoal?.status === "blocked") {
      throw new Error(t("thread.composer.cancelGoalFailed"));
    }
  }, [chatId, client, t]);
  const narrowGoalViewport = useNarrowGoalViewport();
  const hasVisibleGoal = Boolean(currentGoalState && (currentGoalState.active || currentGoalState.status === "blocked"));
  const goalElement = useMemo(
    () => hasVisibleGoal && !narrowGoalViewport && currentGoalState
      ? <GoalIsland key={historyKey} goal={currentGoalState} cancelDisabled={!online} onCancel={cancelGoal} />
      : undefined,
    [cancelGoal, currentGoalState, hasVisibleGoal, historyKey, narrowGoalViewport, online],
  );
  const footerGoalElement = useMemo(
    () => hasVisibleGoal && narrowGoalViewport && currentGoalState
      ? <GoalIsland key={historyKey} goal={currentGoalState} cancelDisabled={!online} onCancel={cancelGoal} placement="footer" />
      : undefined,
    [cancelGoal, currentGoalState, hasVisibleGoal, historyKey, narrowGoalViewport, online],
  );
  return { goalElement, footerGoalElement };
}

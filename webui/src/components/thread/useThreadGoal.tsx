import { Suspense, useCallback, useMemo } from "react";
import { useNarrowGoalViewport } from "./useNarrowGoalViewport";
import { useClient } from "@/providers/ClientProvider";
import type { TFunction } from "i18next";
import { lazyNamed } from "@/lib/lazy-with-preload";
import type { GoalStateWsPayload } from "@/lib/types";

const GoalIsland = lazyNamed(() => import("@/components/thread/GoalIsland"), m => m.GoalIsland);

export function preloadGoalIsland(): Promise<void> {
  return GoalIsland.preload();
}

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
  const footer = useNarrowGoalViewport();
  const visible = currentGoalState && (currentGoalState.active || currentGoalState.status === "blocked");
  const island = useMemo(() => visible && currentGoalState ? (
    <Suspense fallback={null}>
      <GoalIsland key={historyKey} goal={currentGoalState} cancelDisabled={!online} onCancel={cancelGoal}
        placement={footer ? "footer" : "header"} />
    </Suspense>
  ) : undefined, [cancelGoal, currentGoalState, visible, historyKey, footer, online]);
  return { goalElement: footer ? undefined : island, footerGoalElement: footer ? island : undefined };
}

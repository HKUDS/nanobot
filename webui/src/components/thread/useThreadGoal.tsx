import { Suspense, useCallback, useMemo, useSyncExternalStore } from "react";
import { useClient } from "@/providers/ClientProvider";
import type { TFunction } from "i18next";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import type { GoalStateWsPayload } from "@/lib/types";

const GoalIsland = lazyWithPreload(() =>
  import("@/components/thread/GoalIsland").then(({ GoalIsland: component }) => ({ default: component })),
);

export function preloadGoalIsland(): Promise<void> {
  return GoalIsland.preload();
}

const NARROW_MEDIA_QUERY = "(max-width: 767px)";

function subscribeNarrowViewport(onStoreChange: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mql = window.matchMedia(NARROW_MEDIA_QUERY);
  mql.addEventListener("change", onStoreChange);
  return () => mql.removeEventListener("change", onStoreChange);
}

function getNarrowViewportSnapshot() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(NARROW_MEDIA_QUERY).matches;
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
  const narrowGoalViewport = useSyncExternalStore(subscribeNarrowViewport, getNarrowViewportSnapshot, () => false);
  const hasVisibleGoal = Boolean(currentGoalState && (currentGoalState.active || currentGoalState.status === "blocked"));
  const goalElement = useMemo(
    () => hasVisibleGoal && !narrowGoalViewport && currentGoalState
      ? <Suspense fallback={null}><GoalIsland key={historyKey} goal={currentGoalState} cancelDisabled={!online} onCancel={cancelGoal} /></Suspense>
      : undefined,
    [cancelGoal, currentGoalState, hasVisibleGoal, historyKey, narrowGoalViewport, online],
  );
  const footerGoalElement = useMemo(
    () => hasVisibleGoal && narrowGoalViewport && currentGoalState
      ? <Suspense fallback={null}><GoalIsland key={historyKey} goal={currentGoalState} cancelDisabled={!online} onCancel={cancelGoal} placement="footer" /></Suspense>
      : undefined,
    [cancelGoal, currentGoalState, hasVisibleGoal, historyKey, narrowGoalViewport, online],
  );
  return { goalElement, footerGoalElement };
}

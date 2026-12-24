import { useCallback, useRef } from "react";
import type { ComposerDraftStore } from "@/lib/composer-draft";
import { readShellRoute, type ShellView } from "@/shell-route";
import type { useToast, ToastNotice } from "@/components/ui/toast";
import { AutomationDeleteToastDetails } from "@/components/AutomationDeleteToastDetails";
import type { useSessions } from "@/hooks/useSessions";
import type { FilePreviewStore } from "@/hooks/useFilePreviewState";
import { forgetTaskNotifications } from "@/components/TaskNotifications";
import type { ChatSummary, SessionDeleteItem, SessionAutomationJob } from "@/lib/types";
import type { TFunction } from "i18next";
import type { WorkbenchTabState } from "@/lib/types";
import type { Navigate } from "./useShellNavigation";

interface SessionDeletionOptions {
  t: TFunction;
  showToast: NonNullable<ReturnType<typeof useToast>>;
  deleteChat: ReturnType<typeof useSessions>["deleteChat"];
  activeKey: string | null;
  view: ShellView;
  setDeletingKeys: React.Dispatch<React.SetStateAction<Set<string>>>;
  topicSessions: readonly ChatSummary[];
  filePreviewStore: FilePreviewStore;
  navigate: Navigate;
  activeTabState: WorkbenchTabState | null;
  draftStore: ComposerDraftStore;
}

export function useSessionDeletion({
  t, showToast, deleteChat, activeKey, view, setDeletingKeys, topicSessions, filePreviewStore,
  navigate, activeTabState, draftStore,
}: SessionDeletionOptions) {
  const deleteContext = useRef({ topicSessions, activeKey, activeTabState, view });
  deleteContext.current = { topicSessions, activeKey, activeTabState, view };
  const pendingDeleteKeys = useRef(new Set<string>());
  const onRequestDeleteMany = useCallback((requested: SessionDeleteItem[]) => {
    const pending = pendingDeleteKeys.current;
    const live = new Set(deleteContext.current.topicSessions
      .filter(session => session.kind !== "channel").map(session => session.key));
    const unique = requested.filter(item => {
      if (!live.has(item.key) || pending.has(item.key)) return false;
      pending.add(item.key);
      return true;
    });
    if (!unique.length) return;

    function reveal(items: SessionDeleteItem[]) {
      setDeletingKeys(current => {
        const next = new Set(current);
        for (const item of items) next.delete(item.key);
        return next;
      });
    }

    function stage(items: SessionDeleteItem[], confirmedByKey?: ReadonlyMap<string, string[]>): ToastNotice {
      const keys = new Set(items.map(item => item.key));
      setDeletingKeys(current => new Set([...current, ...keys]));
      const { topicSessions: listed, activeKey: active, activeTabState: tab, view } = deleteContext.current;
      let rollbackNavigation: (() => void) | undefined;
      if (view === "chat" && active && keys.has(active)) {
        const previousRoute = readShellRoute();
        const index = listed.findIndex(session => session.key === active);
        const available = new Set(listed.filter(session => !keys.has(session.key)).map(session => session.key));
        const fallback = tab?.paneKeys.find(key => available.has(key))
          ?? listed.slice(index + 1).find(session => available.has(session.key))?.key
          ?? listed.slice(0, index).reverse().find(session => available.has(session.key))?.key ?? null;
        navigate({ view: "chat", activeKey: fallback, settingsSection: "overview" }, { replace: true });
        const fallbackHash = window.location.hash;
        rollbackNavigation = () => {
          if (window.location.hash === fallbackHash) {
            navigate(previousRoute, { replace: true, animate: false });
          }
        };
      }
      return {
        message: t(items.length === 1 ? "toast.pendingDeleteSingle" : "toast.pendingDelete", { count: items.length }),
        detail: items.length === 1 ? items[0].label : undefined,
        tone: "pending",
        action: { label: t("toast.undo"), run: () => {
          for (const item of items) pending.delete(item.key);
          reveal(items);
          rollbackNavigation?.();
        } },
        onExpire: () => { commitBatch(items, confirmedByKey); },
      };
    }

    function commitBatch(items: SessionDeleteItem[], confirmedByKey?: ReadonlyMap<string, string[]>) {
      const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const blockedDedupeKey = `delete-blocked-${batchId}`;
      const failedDedupeKey = `delete-failed-${batchId}`;
      const blockedGroups: Array<{ item: SessionDeleteItem; jobs: SessionAutomationJob[] }> = [];
      const failedItems: SessionDeleteItem[] = [];

      function buildBlockedNotice(): ToastNotice {
        const snapshot = [...blockedGroups];
        const totalJobs = snapshot.reduce((sum, group) => sum + group.jobs.length, 0);
        const cancelAll = () => {
          for (const group of blockedGroups) pending.delete(group.item.key);
          blockedGroups.length = 0;
        };
        return {
          message: snapshot.length === 1
            ? t("toast.confirmDeleteAutomationsSingle")
            : t("toast.confirmDeleteAutomationsMany", { count: snapshot.length }),
          tone: "pending",
          persistent: true,
          dedupeKey: blockedDedupeKey,
          details: {
            label: totalJobs === 1 ? t("toast.automationCountSingle") : t("toast.automationCount", { count: totalJobs }),
            render: controller => (
              <AutomationDeleteToastDetails
                groups={snapshot}
                onExcludeSession={(key) => {
                  pending.delete(key);
                  const idx = blockedGroups.findIndex((group) => group.item.key === key);
                  if (idx >= 0) blockedGroups.splice(idx, 1);
                  if (!blockedGroups.length) controller.dismiss();
                  else controller.update(buildBlockedNotice());
                }}
              />
            ),
          },
          secondaryAction: { label: t("common.cancel"), run: cancelAll },
          action: {
            label: t("chat.delete"),
            tone: "destructive",
            run: () => {
              const confirmedItems = [...blockedGroups];
              blockedGroups.length = 0;
              const nextConfirmed = new Map(confirmedItems.map((group) => [
                group.item.key,
                group.jobs.map((job) => job.id),
              ]));
              return stage(confirmedItems.map((group) => group.item), nextConfirmed);
            },
          },
        };
      }

      function reportFailed(item: SessionDeleteItem) {
        if (!failedItems.some((entry) => entry.key === item.key)) {
          failedItems.push(item);
        }
        const snapshot = [...failedItems];
        const detail = snapshot.map((entry) => entry.label).join(", ");
        showToast({
          message: snapshot.length === 1
            ? t("toast.deleteFailedSingle")
            : t("toast.deleteFailedMany", { count: snapshot.length }),
          detail,
          tone: "error",
          dedupeKey: failedDedupeKey,
          action: {
            label: t("common.retry"),
            run: () => {
              const retryItems = [...failedItems];
              failedItems.length = 0;
              const retryLive = new Set(deleteContext.current.topicSessions
                .filter(session => session.kind !== "channel").map(session => session.key));
              const eligible = retryItems.filter((entry) => {
                if (!retryLive.has(entry.key) || pending.has(entry.key)) return false;
                pending.add(entry.key);
                return true;
              });
              if (!eligible.length) return;
              setDeletingKeys(current => new Set([...current, ...eligible.map(entry => entry.key)]));
              commitBatch(eligible, confirmedByKey);
            },
          },
        });
      }

      for (const item of items) {
        const confirmedAutomationIds = confirmedByKey?.get(item.key);
        void (async () => {
          try {
            const result = confirmedAutomationIds
              ? await deleteChat(item.key, { confirmedAutomationIds })
              : await deleteChat(item.key);
            if (result.deleted) {
              forgetTaskNotifications(item.key);
              filePreviewStore.delete(item.key);
              draftStore.delete(item.key);
            } else if (result.blocked_by_automations && result.automations?.length) {
              reveal([item]);
              const existingIdx = blockedGroups.findIndex((group) => group.item.key === item.key);
              if (existingIdx >= 0) blockedGroups[existingIdx] = { item, jobs: result.automations };
              else blockedGroups.push({ item, jobs: result.automations });
              showToast(buildBlockedNotice());
              return;
            } else {
              pending.delete(item.key);
              reveal([item]);
              reportFailed(item);
              return;
            }
          } catch {
            pending.delete(item.key);
            reveal([item]);
            reportFailed(item);
            return;
          }
          pending.delete(item.key);
          reveal([item]);
        })();
      }
    }

    showToast(stage(unique));
  }, [deleteChat, draftStore, filePreviewStore, navigate, showToast, t]);

  return onRequestDeleteMany;
}

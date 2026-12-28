import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { isUnsentDraftKey } from "@/application/composer/draft";
import { AutomationDeleteToastDetails } from "@/components/AutomationDeleteToastDetails";
import { useToast, type ToastNotice } from "@/components/ui/toast";
import type { SessionDeleteItem, SessionAutomationJob } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import { overviewShellRoute, readShellRoute } from "@/shell-route";
import type { useOverview } from "./useOverview";
import type { ShellCatalog } from "./useShellCatalog";
import { chatRoute, type ShellNavigation } from "./useShellNavigation";
import type { TemporaryChats } from "./useTemporaryChats";
import type { VisiblePanes } from "./useVisiblePanes";

export function useSessionDeletion(catalog: ShellCatalog, nav: ShellNavigation, temporary: TemporaryChats,
  panes: VisiblePanes, overview: ReturnType<typeof useOverview>) {
  const { t } = useTranslation();
  const showToast = useToast()!;
  const { client } = useClient();
  const { sidebar, archive, source, topicSessions, sessionsByKey, archivedPaneKeys, titleForSession, setDeletingKeys } = catalog;
  const { draftStore, filePreviewStore } = temporary.caches;
  const { navigate, localVisible, route: { view, activeKey } } = nav;
  const { activeDialogues, intelligence } = overview;
  const archiveFallback = useRef<{ hash: string } | null>(null);
  useEffect(() => {
    if (!localVisible || archiveFallback.current?.hash !== window.location.hash) archiveFallback.current = null;
  }, [activeKey, localVisible, view]);
  useEffect(() => () => { archiveFallback.current = null; }, []);

  function navigateForArchive(keys: string[]) {
    const route = readShellRoute();
    if (!localVisible || route.view !== "chat" || !route.activeKey || !keys.includes(route.activeKey)) return;
    const sibling = panes.tab?.paneKeys.find(key => !keys.includes(key) && !archivedPaneKeys.has(key) && sessionsByKey.has(key));
    const project = intelligence.byKey.get(route.activeKey)?.project.id;
    const remaining = activeDialogues.filter(({ key }) => !keys.includes(key) && (sessionsByKey.has(key) || temporary.get(key)));
    const related = remaining.filter(({ key }) => project && intelligence.byKey.get(key)?.project.id === project);
    const next = sibling ?? related.find(({ reason }) => reason === "recovery" || reason === "updated")?.key
      ?? related[0]?.key ?? remaining[0]?.key;
    navigate(next ? chatRoute(next) : overviewShellRoute(), { animate: false });
    const fallback = { hash: window.location.hash };
    archiveFallback.current = fallback;
    return () => {
      if (archiveFallback.current === fallback && window.location.hash === fallback.hash) navigate(route, { animate: false, replace: true });
    };
  }
  function onArchiveMany(keys: string[], archived: boolean) {
    if (sidebar.loading && !sidebar.loadError) return;
    const candidates = new Set(keys.filter(key => !isUnsentDraftKey(key)));
    if (!candidates.size) return;
    const batch = archive.start(topicSessions.filter(row => candidates.has(row.key)), archived,
      (affected, value) => client.archiveSessions(affected, value), () => {
        showToast({ message: t("toast.archiveFailed"), tone: "error", dedupeKey: "archive-failed" });
      }, navigateForArchive, unsent => {
        for (const key of source.forgetOptimisticChats(unsent)) draftStore.delete(key);
      });
    if (!batch) return;
    const { selected, undo, expire, forward } = batch;
    const count = selected.length;
    const notice: ToastNotice = {
      tone: "success", detail: count === 1 ? titleForSession(selected[0]) : undefined,
      message: archived ? t(count === 1 ? "toast.archivedSingle" : "toast.archived", { count })
        : t(count === 1 ? "toast.unarchivedSingle" : "toast.unarchived", { count }),
      onExpire: expire, action: { label: t("toast.undo"), run: undo },
    };
    const handle = showToast({ ...notice, tone: "pending", persistent: Boolean(forward) });
    void forward?.then(saved => { if (saved) handle.update(notice); else handle.dismiss(); });
  }

  // A blocked delete is visible again, but stays reserved until cancelled or confirmed.
  const pending = useRef(new Set<string>()).current;
  const latest = useRef({ catalog, nav, panes });
  latest.current = { catalog, nav, panes };
  function reserve(items: SessionDeleteItem[]) {
    const { sessionsByKey } = latest.current.catalog;
    return items.filter(({ key }) => {
      const row = sessionsByKey.get(key);
      if (!row || row.kind === "channel" || pending.has(key)) return false;
      pending.add(key);
      return true;
    });
  }
  function reveal(keys: ReadonlySet<string> | string[], blocked = false) {
    if (!blocked) for (const key of keys) pending.delete(key);
    setDeletingKeys(current => {
      const next = new Set(current);
      for (const key of keys) next.delete(key);
      return next;
    });
  }
  type Confirmed = ReadonlyMap<string, string[]>;
  function stage(items: SessionDeleteItem[], confirmed?: Confirmed, retry = false): ToastNotice | void {
    if (!items.length) return;
    const keys = new Set(items.map(row => row.key));
    setDeletingKeys(current => new Set([...current, ...keys]));
    if (retry) return commit(items, confirmed);
    const { catalog, panes, nav } = latest.current;
    const { activeKey, view } = nav.route;
    let restore: (() => void) | undefined;
    if (view === "chat" && activeKey && keys.has(activeKey)) {
      const listed = catalog.topicSessions;
      const index = listed.findIndex(row => row.key === activeKey);
      const available = (key: string) => !keys.has(key) && catalog.sessionsByKey.has(key);
      const fallback = panes.tab?.paneKeys.find(available)
        ?? listed.slice(index + 1).find(row => available(row.key))?.key
        ?? listed.slice(0, index).reverse().find(row => available(row.key))?.key;
      restore = nav.replaceChat(fallback ?? null, true);
    }
    return {
      message: t(items.length === 1 ? "toast.pendingDeleteSingle" : "toast.pendingDelete", { count: items.length }),
      detail: items.length === 1 ? items[0].label : undefined, tone: "pending",
      action: { label: t("toast.undo"), run: () => {
        reveal(keys);
        restore?.();
      } },
      onExpire: () => commit(items, confirmed),
    };
  }

  function commit(items: SessionDeleteItem[], confirmed?: Confirmed) {
    const batch = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const blocked = new Map<string, { item: SessionDeleteItem; jobs: SessionAutomationJob[] }>();
    const failed: SessionDeleteItem[] = [];
    function confirmation(): ToastNotice {
      const groups = [...blocked.values()];
      const count = groups.reduce((sum, group) => sum + group.jobs.length, 0);
      return {
        message: groups.length === 1 ? t("toast.confirmDeleteAutomationsSingle")
          : t("toast.confirmDeleteAutomationsMany", { count: groups.length }),
        tone: "pending", persistent: true, dedupeKey: `delete-blocked-${batch}`,
        details: {
          label: count === 1 ? t("toast.automationCountSingle") : t("toast.automationCount", { count }),
          render: controller => <AutomationDeleteToastDetails groups={groups} onExcludeSession={key => {
            pending.delete(key);
            blocked.delete(key);
            if (blocked.size) controller.update(confirmation());
            else controller.dismiss();
          }} />,
        },
        secondaryAction: { label: t("common.cancel"), run: () => {
          for (const key of blocked.keys()) pending.delete(key);
          blocked.clear();
        } },
        action: { label: t("chat.delete"), tone: "destructive", run: () => {
          const accepted = [...blocked.values()];
          blocked.clear();
          const ids = new Map(accepted.map(({ item, jobs }) => [item.key, jobs.map(job => job.id)]));
          return stage(accepted.map(group => group.item), ids);
        } },
      };
    }
    function reportFailed(item: SessionDeleteItem) {
      failed.push(item);
      showToast({
        message: failed.length === 1 ? t("toast.deleteFailedSingle") : t("toast.deleteFailedMany", { count: failed.length }),
        detail: failed.map(row => row.label).join(", "), tone: "error", dedupeKey: `delete-failed-${batch}`,
        action: { label: t("common.retry"), run: () => stage(reserve(failed.splice(0)), confirmed, true) },
      });
    }
    async function remove(item: SessionDeleteItem) {
      const { key } = item;
      const confirmedAutomationIds = confirmed?.get(key);
      try {
        const result = confirmedAutomationIds ? await source.deleteChat(key, { confirmedAutomationIds }) : await source.deleteChat(key);
        if (result.deleted) {
          filePreviewStore.delete(key);
          draftStore.delete(key);
        } else if (result.blocked_by_automations && result.automations?.length) {
          blocked.set(key, { item, jobs: result.automations });
          showToast(confirmation());
        } else reportFailed(item);
      } catch {
        reportFailed(item);
      } finally {
        reveal([key], blocked.has(key));
      }
    }
    for (const item of items) void remove(item);
  }
  function onRequestDeleteMany(requested: SessionDeleteItem[]) {
    const notice = stage(reserve(requested));
    if (notice) showToast(notice);
  }
  return { onArchiveMany, onRequestDeleteMany };
}

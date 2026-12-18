import { useCallback, useEffect, useState } from "react";
import { type ShellRoute } from "@/shell-route";
import { type WorkbenchState } from "@/components/workbench/workbench-model";
import type { useToast } from "@/components/ui/toast";
import { useSessions } from "@/hooks/useSessions";
import { useSidebarState } from "@/hooks/useSidebarState";
import type { TFunction } from "i18next";

interface ShellCatalogOptions {
  t: TFunction;
  showToast: NonNullable<ReturnType<typeof useToast>>;
  localActive: boolean;
  initialRoute: ShellRoute;
}

export function useShellCatalog({ t, showToast, localActive, initialRoute }: ShellCatalogOptions) {
  const [includeArchived, setIncludeArchived] = useState(
    () => initialRoute.view === "overview",
  );
  const {
    sessions,
    loading,
    archivedKeys: serverArchivedKeys,
    archivesLoaded,
    error: sessionsError,
    refresh,
    createChat,
    forkChat,
    deleteChat,
    forgetOptimisticChats,
  } = useSessions(includeArchived);
  // Failed reads retain an empty list or partial reload cache, not proof of deletion.
  const sessionsLoaded = !loading && sessionsError === null;
  const catalogLoaded = sessionsLoaded && archivesLoaded;
  const {
    state: sidebarState,
    loading: sidebarStateLoading,
    loadError: sidebarStateLoadError,
    retryLoad: retrySidebarStateLoad,
    saveError: sidebarStateSaveError,
    retrySave: retrySidebarStateSave,
    update: updateSidebarState,
    updateConfirmed: saveSidebarState,
    rename: saveSessionTitle,
  } =
    useSidebarState(sessions, catalogLoaded);
  useEffect(() => {
    if (!localActive || !sessionsError || loading) return;
    const controller = showToast({
      message: t("app.error.sessionsLoadFailed"),
      detail: sessionsError,
      tone: "error",
      persistent: true,
      dedupeKey: "sessions-load-failed",
      action: {
        label: t("common.retry"),
        run: () => {
          void refresh();
        },
      },
    });
    return () => controller.dismiss();
  }, [loading, localActive, refresh, sessionsError, showToast, t]);
  useEffect(() => {
    if (!localActive || !sidebarStateLoadError) return;
    const controller = showToast({
      message: t("app.error.sidebarStateLoadFailed"),
      detail: sidebarStateLoadError,
      tone: "error",
      persistent: true,
      dedupeKey: "sidebar-state-load-failed",
      action: {
        label: t("common.retry"),
        run: () => {
          retrySidebarStateLoad();
        },
      },
    });
    return () => controller.dismiss();
  }, [localActive, retrySidebarStateLoad, showToast, sidebarStateLoadError, t]);
  useEffect(() => {
    if (!localActive || !sidebarStateSaveError) return;
    const controller = showToast({
      message: t("app.error.sidebarStateSaveFailed"),
      detail: sidebarStateSaveError,
      tone: "error",
      persistent: true,
      dedupeKey: "sidebar-state-save-failed",
      action: {
        label: t("common.retry"),
        run: () => {
          retrySidebarStateSave();
        },
      },
    });
    return () => controller.dismiss();
  }, [localActive, retrySidebarStateSave, showToast, sidebarStateSaveError, t]);
  const workbenchState = sidebarState.workbench;
  const updateWorkbenchState = useCallback((
    updater: (current: WorkbenchState) => WorkbenchState,
  ) => {
    void updateSidebarState((current) => {
      const next = updater(current.workbench);
      return next === current.workbench ? current : { ...current, workbench: next };
    });
  }, [updateSidebarState]);

  return {
    setIncludeArchived, sessions, loading, serverArchivedKeys, archivesLoaded, sessionsError,
    refresh, createChat, forkChat, deleteChat, forgetOptimisticChats, sessionsLoaded,
    catalogLoaded, sidebarState, sidebarStateLoading, sidebarStateLoadError, updateSidebarState,
    saveSidebarState, saveSessionTitle, workbenchState, updateWorkbenchState,
  };
}

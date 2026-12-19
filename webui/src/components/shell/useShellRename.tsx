import { lazy, Suspense, useCallback, useRef, useState } from "react";
import { renameWorkbenchTab, type WorkbenchState } from "@/components/workbench/workbench-model";
import type { useToast, ToastController } from "@/components/ui/toast";
import type { useSidebarState } from "@/hooks/useSidebarState";
import type { TFunction } from "i18next";

const RenameDialog = lazy(async () => {
  const module = await import("@/components/RenameDialog");
  return { default: module.RenameDialog };
});

interface ShellRenameOptions {
  t: TFunction;
  showToast: NonNullable<ReturnType<typeof useToast>>;
  updateSidebarState: ReturnType<typeof useSidebarState>["update"];
  saveSessionTitle: ReturnType<typeof useSidebarState>["rename"];
  updateWorkbenchState: (updater: (state: WorkbenchState) => WorkbenchState) => void;
  nativeSessionKeys: Set<string>;
}

export function useShellRename({
  t, showToast, updateSidebarState, saveSessionTitle, updateWorkbenchState, nativeSessionKeys,
}: ShellRenameOptions) {
  const [pendingTabRename, setPendingTabRename] = useState<{
    key: string;
    label: string;
    returnFocus: HTMLElement | null;
  } | null>(null);
  const lastTabRenameRef = useRef<{ key: string; label: string; returnFocus: HTMLElement | null } | null>(null);
  if (pendingTabRename) lastTabRenameRef.current = pendingTabRename;
  const [pendingProjectRename, setPendingProjectRename] = useState<{
    key: string;
    label: string;
    returnFocus: HTMLElement | null;
  } | null>(null);
  const lastProjectRenameRef = useRef<{ key: string; label: string; returnFocus: HTMLElement | null } | null>(null);
  if (pendingProjectRename) lastProjectRenameRef.current = pendingProjectRename;

  type RenameIntent = { notice?: ToastController };
  const renameIntents = useRef(new Map<string, RenameIntent>());
  const onRequestRename = useCallback(async (key: string, title: string) => {
    if (!nativeSessionKeys.has(key)) return;
    renameIntents.current.get(key)?.notice?.dismiss();
    const intent: RenameIntent = {};
    renameIntents.current.set(key, intent);
    const isLatest = () => renameIntents.current.get(key) === intent;
    const release = () => { if (isLatest()) renameIntents.current.delete(key); };
    try {
      await saveSessionTitle(key, title);
      release();
    } catch {
      if (!isLatest()) return;
      intent.notice = showToast({
        tone: "error", message: t("chat.renameFailed"), detail: title,
        action: { label: t("common.retry"), run: () => { if (isLatest()) void onRequestRename(key, title); } },
        secondaryAction: { label: t("common.dismiss"), run: release },
      });
    }
  }, [nativeSessionKeys, saveSessionTitle, showToast, t]);

  const captureDialogReturnFocus = useCallback((): HTMLElement | null => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const menu = active?.closest<HTMLElement>('[role="menu"]');
    if (menu?.id) {
      for (const candidate of document.querySelectorAll<HTMLElement>("[aria-controls]")) {
        if (candidate.getAttribute("aria-controls") === menu.id) return candidate;
      }
    }
    const openTrigger = document.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]');
    if (openTrigger) return openTrigger;
    return active && active !== document.body ? active : null;
  }, []);

  const onRequestRenameTab = useCallback((key: string, label: string) => {
    setPendingTabRename({ key, label, returnFocus: captureDialogReturnFocus() });
  }, [captureDialogReturnFocus]);

  const onConfirmTabRename = useCallback((title: string) => {
    if (!pendingTabRename) return;
    updateWorkbenchState((current) => (
      renameWorkbenchTab(current, pendingTabRename.key, title)
    ));
    setPendingTabRename(null);
  }, [pendingTabRename, updateWorkbenchState]);

  const onRequestRenameProject = useCallback((key: string, label: string) => {
    setPendingProjectRename({ key, label, returnFocus: captureDialogReturnFocus() });
  }, [captureDialogReturnFocus]);

  const onConfirmProjectRename = useCallback(
    (title: string) => {
      if (!pendingProjectRename) return;
      const key = pendingProjectRename.key;
      setPendingProjectRename(null);
      void updateSidebarState((current) => {
        const projectNameOverrides = { ...current.project_name_overrides };
        const cleaned = title.trim();
        if (cleaned) {
          projectNameOverrides[key] = cleaned;
        } else {
          delete projectNameOverrides[key];
        }
        return {
          ...current,
          project_name_overrides: projectNameOverrides,
        };
      });
    },
    [pendingProjectRename, updateSidebarState],
  );

  const tabRenameDialog = lastTabRenameRef.current ? (
    <Suspense fallback={null}>
      <RenameDialog
        open={Boolean(pendingTabRename)}
        title={(pendingTabRename ?? lastTabRenameRef.current).label}
        returnFocusTo={(pendingTabRename ?? lastTabRenameRef.current).returnFocus}
        dialogTitle={t("workbench.renameGroupTitle")}
        description={t("workbench.renameGroupDescription")}
        placeholder={t("workbench.renameGroupPlaceholder")}
        onCancel={() => setPendingTabRename(null)}
        onConfirm={onConfirmTabRename}
      />
    </Suspense>
  ) : null;
  const projectRenameDialog = lastProjectRenameRef.current ? (
    <Suspense fallback={null}>
      <RenameDialog
        open={Boolean(pendingProjectRename)}
        title={(pendingProjectRename ?? lastProjectRenameRef.current).label}
        returnFocusTo={(pendingProjectRename ?? lastProjectRenameRef.current).returnFocus}
        dialogTitle={t("chat.renameProjectTitle")}
        description={t("chat.renameProjectDescription")}
        placeholder={t("chat.renameProjectPlaceholder")}
        allowEmpty
        onCancel={() => setPendingProjectRename(null)}
        onConfirm={onConfirmProjectRename}
      />
    </Suspense>
  ) : null;

  return {
    onRequestRename, onRequestRenameTab, onRequestRenameProject, tabRenameDialog,
    projectRenameDialog,
  };
}

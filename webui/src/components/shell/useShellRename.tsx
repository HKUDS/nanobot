import { lazy, Suspense, useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { renameWorkbenchTab } from "@/application/shell/workbench-model";
import { useToast, type ToastController } from "@/components/ui/toast";
import type { ShellCatalog } from "./useShellCatalog";

const RenameDialog = lazy(() => import("@/components/RenameDialog").then(module => ({ default: module.RenameDialog })));

function returnFocus() {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const menu = active?.closest<HTMLElement>('[role="menu"]');
  if (menu?.id) {
    for (const candidate of document.querySelectorAll<HTMLElement>("[aria-controls]")) {
      if (candidate.getAttribute("aria-controls") === menu.id) return candidate;
    }
  }
  return document.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]')
    ?? (active === document.body ? null : active);
}

function useRenameDialog(project: boolean, save: (key: string, title: string) => void) {
  const { t } = useTranslation();
  const [target, setTarget] = useState<{
    key: string; label: string; focus: HTMLElement | null; open: boolean;
  } | null>(null);
  const request = useCallback((key: string, label: string) => {
    setTarget({ key, label, focus: returnFocus(), open: true });
  }, []);
  const close = () => setTarget(current => current && { ...current, open: false });
  const dialog = target && (
    <Suspense fallback={null}>
      <RenameDialog
        open={target.open}
        title={target.label}
        returnFocusTo={target.focus}
        dialogTitle={t(project ? "chat.renameProjectTitle" : "workbench.renameGroupTitle")}
        description={t(project ? "chat.renameProjectDescription" : "workbench.renameGroupDescription")}
        placeholder={t(project ? "chat.renameProjectPlaceholder" : "workbench.renameGroupPlaceholder")}
        allowEmpty={project}
        onCancel={close}
        onConfirm={title => {
          if (target.open) save(target.key, title);
          close();
        }}
      />
    </Suspense>
  );
  return { request, dialog };
}

export function useShellRename({ sidebar: { rename, update }, updateWorkbenchState, nativeSessionKeys }: ShellCatalog) {
  const { t } = useTranslation();
  const showToast = useToast()!;
  type Intent = { notice?: ToastController };
  const intents = useRef(new Map<string, Intent>());
  const onRequestRename = useCallback(async (key: string, title: string) => {
    if (!nativeSessionKeys.has(key)) return;
    intents.current.get(key)?.notice?.dismiss();
    const intent: Intent = {};
    intents.current.set(key, intent);
    const isLatest = () => intents.current.get(key) === intent;
    const release = () => { if (isLatest()) intents.current.delete(key); };
    try {
      await rename(key, title);
      release();
    } catch {
      if (!isLatest()) return;
      intent.notice = showToast({
        tone: "error", message: t("chat.renameFailed"), detail: title,
        action: { label: t("common.retry"), run: () => { if (isLatest()) void onRequestRename(key, title); } },
        secondaryAction: { label: t("common.dismiss"), run: release },
      });
    }
  }, [nativeSessionKeys, rename, showToast, t]);
  const tab = useRenameDialog(false, (key, title) => updateWorkbenchState(current => renameWorkbenchTab(current, key, title)));
  const project = useRenameDialog(true, (key, title) => {
    update(current => {
      const names = { ...current.project_name_overrides };
      if (title.trim()) names[key] = title.trim();
      else delete names[key];
      return { ...current, project_name_overrides: names };
    });
  });
  return { onRequestRename, onRequestRenameTab: tab.request, onRequestRenameProject: project.request,
    tabDialog: tab.dialog, projectDialog: project.dialog };
}

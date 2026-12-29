import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  compactAlert,
} from "@/components/ui/alert-dialog";

export function useUnsavedDialogGuard({ dirty, busy = false, onDiscard }: {
  dirty: boolean;
  busy?: boolean;
  onDiscard: () => void;
}) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const pendingAction = useRef<(() => void) | null>(null);
  const pendingCancel = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!dirty && confirming) {
      const onCancel = pendingCancel.current;
      pendingAction.current = null;
      pendingCancel.current = null;
      setConfirming(false);
      onCancel?.();
    }
  }, [dirty, confirming]);

  const cancel = useCallback(() => {
    const onCancel = pendingCancel.current;
    pendingAction.current = null;
    pendingCancel.current = null;
    setConfirming(false);
    onCancel?.();
  }, []);

  const confirm = useCallback(() => {
    const action = pendingAction.current ?? onDiscard;
    pendingAction.current = null;
    pendingCancel.current = null;
    setConfirming(false);
    action();
  }, [onDiscard]);

  const requestDismiss = useCallback((action?: () => void, onCancel?: () => void) => {
    if (busy || confirming) {
      onCancel?.();
      return;
    }
    if (!dirty) {
      (action ?? onDiscard)();
      return;
    }
    pendingAction.current = action ?? onDiscard;
    pendingCancel.current = onCancel ?? null;
    setConfirming(true);
  }, [busy, confirming, dirty, onDiscard]);

  const guardEvent = useCallback((event: { preventDefault: () => void }, action?: () => void) => {
    if (busy || confirming) {
      event.preventDefault();
      return true;
    }
    if (!dirty) return false;
    event.preventDefault();
    pendingAction.current = action ?? onDiscard;
    pendingCancel.current = null;
    setConfirming(true);
    return true;
  }, [busy, confirming, dirty, onDiscard]);

  const confirmation = (
    <AlertDialog open={confirming} onOpenChange={(open) => { if (!open && !busy) cancel(); }}>
      <AlertDialogContent className={compactAlert.content}>
        <AlertDialogHeader className={compactAlert.header}>
          <AlertDialogTitle className={compactAlert.title}>{t("settings.exit.unsavedTitle")}</AlertDialogTitle>
          <AlertDialogDescription className="text-ui">{t("settings.exit.unsavedDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={compactAlert.footer}>
          <AlertDialogCancel className={compactAlert.cancel} disabled={busy} onClick={cancel}>
            {t("settings.actions.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction className={compactAlert.destructive} disabled={busy} onClick={confirm}>
            {t("settings.actions.discardChanges")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { confirming, cancel, requestDismiss, guardEvent, confirmation };
}

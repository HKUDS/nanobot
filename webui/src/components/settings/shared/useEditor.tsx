import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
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
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { compactModalFooter } from "@/components/ui/layer-parts";
import { useUnsavedDialogGuard } from "./useUnsavedDialogGuard";

export type EditorSaveConfirmation = {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
};

export type EditorOptions = {
  value: string;
  disabled?: boolean;
  onSave: (value: string) => void | Promise<void>;
  saveLabel?: string;
  saveUnchanged?: boolean;
  validate?: (value: string, t: TFunction) => string | undefined;
  confirmSave?: (value: string, t: TFunction) => EditorSaveConfirmation | null;
};

export function useEditor<T extends HTMLInputElement | HTMLTextAreaElement>(
  options: EditorOptions, close: () => void, errorId: string, validate?: (value: string, t: TFunction) => string | undefined,
) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(options.value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saveConfirm, setSaveConfirm] = useState<EditorSaveConfirmation | null>(null);
  const input = useRef<T>(null);
  useEffect(() => {
    if (error && !saving) input.current?.focus();
  }, [error, saving]);
  function change(value: string) {
    setDraft(value);
    setError("");
    setSaveConfirm(null);
  }
  async function commitSave() {
    setSaveConfirm(null);
    setSaving(true);
    setError("");
    try {
      await options.onSave(draft);
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }
  async function save() {
    if (saving || options.disabled) return;
    const problem = (validate ?? options.validate)?.(draft, t);
    if (problem !== undefined) return setError(problem);
    if (!options.saveUnchanged && draft === options.value) return close();
    const confirmationPrompt = options.confirmSave?.(draft, t);
    if (confirmationPrompt) {
      setSaveConfirm(confirmationPrompt);
      return;
    }
    await commitSave();
  }
  const dirty = draft !== options.value;
  const dismissGuard = useUnsavedDialogGuard({ dirty, busy: saving, onDiscard: close });
  const guard = (event: Event) => {
    if (saveConfirm !== null) {
      event.preventDefault();
      return;
    }
    dismissGuard.guardEvent(event);
  };
  const content = {
    showCloseButton: !saving,
    onOpenAutoFocus(event: Event) {
      event.preventDefault();
      input.current?.focus();
    },
    onEscapeKeyDown: guard,
    onPointerDownOutside: guard,
  };
  const field = { value: draft, disabled: saving, onChange: change };
  const invalid = { "aria-invalid": Boolean(error), "aria-describedby": error ? errorId : undefined };
  const alert = error && <p id={errorId} role="alert" className="break-words text-xs text-destructive">{error}</p>;
  const footer = (submit = false) => (
    <DialogFooter className={compactModalFooter}>
      <Button type="button" variant="ghost" disabled={saving} onClick={close}>{t("settings.actions.cancel")}</Button>
      <Button type={submit ? "submit" : "button"} disabled={saving || (submit && options.disabled)}
        onClick={submit ? undefined : () => void save()}>
        {saving ? t("settings.actions.saving") : options.saveLabel ?? t("settings.actions.save")}
      </Button>
    </DialogFooter>
  );
  const confirmation = (
    <>
      {dismissGuard.confirmation}
      <AlertDialog open={saveConfirm !== null} onOpenChange={(open) => { if (!open && !saving) setSaveConfirm(null); }}>
        <AlertDialogContent className={compactAlert.content}>
          <AlertDialogHeader className={compactAlert.header}>
            <AlertDialogTitle className={compactAlert.title}>{saveConfirm?.title}</AlertDialogTitle>
            <AlertDialogDescription className="text-ui">{saveConfirm?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className={compactAlert.footer}>
            <AlertDialogCancel className={compactAlert.cancel} disabled={saving}>
              {saveConfirm?.cancelLabel ?? t("settings.actions.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction className={compactAlert.destructive} disabled={saving} onClick={() => void commitSave()}>
              {saveConfirm?.confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
  return {
    t, input, field, save, content, invalid, alert, footer,
    requestClose: dismissGuard.requestDismiss,
    confirmation,
  };
}

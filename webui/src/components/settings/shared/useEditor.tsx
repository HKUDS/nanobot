import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { compactModalFooter } from "@/components/ui/layer-parts";
import { useUnsavedDialogGuard } from "./useUnsavedDialogGuard";

export type EditorOptions = {
  value: string;
  disabled?: boolean;
  onSave: (value: string) => void | Promise<void>;
  saveLabel?: string;
  saveUnchanged?: boolean;
  validate?: (value: string, t: TFunction) => string | undefined;
  validateLive?: boolean;
};

export function useEditor<T extends HTMLInputElement | HTMLTextAreaElement>(
  options: EditorOptions, close: () => void, errorId: string, validateArg?: (value: string, t: TFunction) => string | undefined,
) {
  const validate = validateArg ?? options.validate;
  const { t } = useTranslation();
  const [draft, setDraft] = useState(options.value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<T>(null);
  useEffect(() => {
    if (error && !saving) input.current?.focus();
  }, [error, saving]);
  const liveError = options.validateLive && validate ? (validate(draft, t) ?? "") : "";
  const activeError = liveError || error;
  function change(value: string) {
    setDraft(value);
    setError("");
  }
  async function save() {
    if (saving || options.disabled) return;
    const problem = validate?.(draft, t);
    if (problem !== undefined) return setError(problem);
    if (!options.saveUnchanged && draft === options.value) return close();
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
  const dirty = draft !== options.value;
  const dismissGuard = useUnsavedDialogGuard({ dirty, busy: saving, onDiscard: close });
  const guard = (event: Event) => { dismissGuard.guardEvent(event); };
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
  const invalid = { "aria-invalid": Boolean(activeError), "aria-describedby": activeError ? errorId : undefined };
  const alert = activeError && <p id={errorId} role="alert" className="break-words text-xs text-destructive">{activeError}</p>;
  const footer = (submit = false) => (
    <DialogFooter className={compactModalFooter}>
      <Button type="button" variant="ghost" disabled={saving} onClick={close}>{t("settings.actions.cancel")}</Button>
      <Button type={submit ? "submit" : "button"} disabled={saving || Boolean(liveError) || (submit && options.disabled)}
        onClick={submit ? undefined : () => void save()}>
        {saving ? t("settings.actions.saving") : options.saveLabel ?? t("settings.actions.save")}
      </Button>
    </DialogFooter>
  );
  return {
    t, input, field, save, content, invalid, alert, footer,
    requestClose: dismissGuard.requestDismiss,
    confirmation: dismissGuard.confirmation,
  };
}

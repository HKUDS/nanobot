import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Pencil, Trash2 } from "@/icons";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";

export function ApiKeyField({ hint, removable, disabled, saving, saveLabel, onSave, onCancel }: {
  hint?: string | null;
  removable: boolean;
  disabled: boolean;
  saving: boolean;
  saveLabel?: string;
  onSave: (key: string) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  // Keep plaintext local to this provider's editor, never in the autosaved form.
  const [draft, setDraft] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const groupRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const masked = !!hint && draft === null;
  const wasMasked = useRef(masked);
  useEffect(() => {
    if (wasMasked.current !== masked) {
      (masked ? editRef : inputRef).current?.focus({ preventScroll: true });
      wasMasked.current = masked;
    }
  }, [masked]);

  function cancel() {
    setDraft(null);
    setVisible(false);
    onCancel?.();
  }

  useEffect(() => {
    const group = groupRef.current;
    if (draft === null || !group || saving) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || !event.composedPath().includes(group)) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  });

  async function save(value: string) {
    if (!await onSave(value)) return;
    setDraft(current => current === draft ? null : current);
    setVisible(false);
  }

  const Icon = masked ? Pencil : visible ? EyeOff : Eye;
  const label = t("settings.byok.apiKey");
  const input = <Input ref={inputRef} aria-label={label} type={visible ? "text" : "password"} value={draft ?? ""}
    onChange={event => setDraft(event.target.value)} placeholder={t("settings.byok.apiKeyPlaceholder")}
    autoComplete="new-password" className="h-9 rounded-full ps-4 pe-11 text-[13px]" />;
  return (
    <div ref={groupRef} className="w-full space-y-1.5">
      <div className="relative">
        {motionAllowed || masked ? (
          <BlurMorph variant="block" contentKey={masked ? "masked" : "editing"}
            className={masked ? "flex h-9 items-center rounded-full glass-control border ps-4 pe-11 text-[13px] text-muted-foreground" : undefined}>
            {masked ? hint : input}
          </BlurMorph>
        ) : input}
        <Button ref={editRef} type="button" variant="ghost" size="icon"
          onClick={() => masked ? setDraft("") : setVisible(!visible)}
          aria-label={t(masked ? "settings.actions.edit" : visible ? "settings.byok.hideApiKey" : "settings.byok.showApiKey")}
          className="absolute end-1 top-1/2 h-7 w-7 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground">
          <BlurMorph contentKey={masked ? "edit" : visible ? "visible" : "hidden"} variant="icon">
            <Icon className="h-3.5 w-3.5" aria-hidden />
          </BlurMorph>
        </Button>
      </div>
      {!masked && (draft !== null || saveLabel) && (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {hint && removable && <Button type="button" variant="ghost" size="icon" disabled={disabled || saving}
            aria-label={t("settings.channels.removeSavedSecret")} className="me-auto size-8 rounded-full text-destructive"
            onClick={() => setConfirmRemove(true)}>
            <Trash2 className="size-3.5" aria-hidden />
          </Button>}
          <Button type="button" variant="ghost" size="sm" disabled={saving} className="rounded-full" onClick={cancel}>
            {t(hint ? "settings.byok.keepExistingKey" : "settings.actions.cancel")}
          </Button>
          <Button type="button" size="sm" disabled={disabled || saving || !draft?.trim()} className="rounded-full"
            onClick={() => { if (draft?.trim()) void save(draft.trim()); }}>
            {saveLabel ?? t("settings.actions.save")}
          </Button>
        </div>
      )}
      {confirmRemove && <AlertDialog open onOpenChange={setConfirmRemove}>
        <AlertDialogContent className={compactAlert.content}>
          <AlertDialogHeader className={compactAlert.header}>
            <AlertDialogTitle>{t("settings.channels.confirmRemoveSecretTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.channels.confirmRemoveSecretDescription", { fields: label })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className={compactAlert.footer}>
            <AlertDialogCancel>{t("settings.actions.cancel")}</AlertDialogCancel>
            <AlertDialogAction className={compactAlert.destructive} disabled={disabled || saving} onClick={() => void save("")}>
              {t("settings.channels.confirmRemoveSecretAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
    </div>
  );
}

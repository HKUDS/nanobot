import { useEffect, useRef, type InputHTMLAttributes } from "react";
import type { ValueField } from "./SettingsControls";
import { Eye, EyeOff, Pencil } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";

export function ApiKeyField({ value, hint, visible, onChange, onToggle, onEdit, onCancel, className, ...inputProps }: ValueField & {
  hint?: string | null;
  visible: boolean;
  onToggle: () => void;
  onEdit?: () => void;
  onCancel?: () => void;
  className?: string;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "aria-label" | "autoComplete" | "autoCapitalize" | "autoCorrect" | "spellCheck">) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const groupRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const wasMasked = useRef(!!onEdit);
  const restoreEditFocus = useRef(false);
  useEffect(() => {
    if (wasMasked.current && !onEdit) inputRef.current?.focus({ preventScroll: true });
    else if (!wasMasked.current && onEdit && restoreEditFocus.current) {
      editRef.current?.focus({ preventScroll: true });
      restoreEditFocus.current = false;
    }
    wasMasked.current = !!onEdit;
  }, [onEdit]);

  function cancel() {
    if (!onCancel) return;
    restoreEditFocus.current = true;
    onCancel();
  }

  useEffect(() => {
    const group = groupRef.current;
    if (!onCancel || !group || onEdit) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || !event.composedPath().includes(group)) return;
      event.preventDefault();
      event.stopPropagation();
      restoreEditFocus.current = true;
      onCancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel, onEdit]);

  const Icon = onEdit ? Pencil : visible ? EyeOff : Eye;
  const iconKey = onEdit ? "edit" : visible ? "visible" : "hidden";
  const maskedClass = "flex h-9 items-center rounded-full glass-control border ps-4 pe-11 text-[13px] text-muted-foreground";
  const maskedText = hint ?? t("settings.byok.configuredKeyHint");
  const inputField = (
    <Input ref={inputRef} type={visible ? "text" : "password"} value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={t(hint ? "settings.byok.apiKeyConfiguredPlaceholder" : "settings.byok.apiKeyPlaceholder")}
      {...inputProps}
      className="h-9 rounded-full ps-4 pe-11 text-[13px]" />
  );
  return (
    <div ref={groupRef} className={cn("space-y-1.5", className)} data-settings-edit-group={onEdit ? undefined : ""}>
      <div className="relative">
        {motionAllowed || onEdit ? (
          <BlurMorph variant="block" contentKey={onEdit ? "masked" : "editing"} className={onEdit ? maskedClass : undefined}>
            {onEdit ? maskedText : inputField}
          </BlurMorph>
        ) : inputField}
        <Button ref={onEdit ? editRef : undefined} type="button" variant="ghost" size="icon"
          onMouseDown={onEdit ? undefined : (event) => event.preventDefault()}
          onClick={onEdit ?? onToggle}
          aria-label={t(onEdit ? "settings.actions.edit" : visible ? "settings.byok.hideApiKey" : "settings.byok.showApiKey")}
          className="absolute end-1 top-1/2 h-7 w-7 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground">
          <BlurMorph contentKey={iconKey} variant="icon">
            <Icon className="h-3.5 w-3.5" aria-hidden />
          </BlurMorph>
        </Button>
      </div>
      {onCancel && !onEdit && (
        <div className="flex justify-end px-1">
          <button type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={cancel}
            className="rounded-sm text-[12px] font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {t("settings.byok.keepExistingKey", "Keep existing")}
          </button>
        </div>
      )}
    </div>
  );
}

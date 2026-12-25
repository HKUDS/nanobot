import type { InputHTMLAttributes } from "react";
import type { ValueField } from "./SettingsControls";
import { Eye, EyeOff, Pencil } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";

export function ApiKeyField({ value, hint, visible, onChange, onToggle, onEdit, className, ...inputProps }: ValueField & {
  hint?: string | null;
  visible: boolean;
  onToggle: () => void;
  onEdit?: () => void;
  className?: string;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "aria-label" | "autoComplete" | "autoCapitalize" | "autoCorrect" | "spellCheck">) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const Icon = onEdit ? Pencil : visible ? EyeOff : Eye;
  const iconKey = onEdit ? "edit" : visible ? "visible" : "hidden";
  const maskedClass = "flex h-9 items-center rounded-full glass-control border ps-4 pe-11 text-[13px] text-muted-foreground";
  const maskedText = hint ?? t("settings.byok.configuredKeyHint");
  const inputField = (
    <Input type={visible ? "text" : "password"} value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={t(hint ? "settings.byok.apiKeyConfiguredPlaceholder" : "settings.byok.apiKeyPlaceholder")}
      {...inputProps}
      className="h-9 rounded-full pr-11 text-[13px]" />
  );
  return (
    <div className={cn("relative", className)}>
      {motionAllowed || onEdit ? (
        <BlurMorph variant="block" contentKey={onEdit ? "masked" : "editing"} className={onEdit ? maskedClass : undefined}>
          {onEdit ? maskedText : inputField}
        </BlurMorph>
      ) : inputField}
      <Button type="button" variant="ghost" size="icon" onClick={onEdit ?? onToggle}
        aria-label={t(onEdit ? "settings.actions.edit" : visible ? "settings.byok.hideApiKey" : "settings.byok.showApiKey")}
        className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground">
        <BlurMorph contentKey={iconKey} variant="icon">
          <Icon className="h-3.5 w-3.5" aria-hidden />
        </BlurMorph>
      </Button>
    </div>
  );
}

import type { InputHTMLAttributes, Ref } from "react";
import { useTranslation } from "react-i18next";

import { SavedSecret } from "@/components/settings/SavedSecret";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { SecretInput } from "@/components/ui/secret-input";
import { cn } from "@/lib/utils";

export function ApiKeyField({
  value, hint, visible, onChange, onToggle, onEdit, className, editLabel, inputRef, ...inputProps
}: {
  value: string;
  hint?: string | null;
  visible: boolean;
  onChange: (value: string) => void;
  onToggle: () => void;
  onEdit?: () => void;
  className?: string;
  editLabel?: string;
  inputRef?: Ref<HTMLInputElement>;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "id" | "aria-label" | "autoComplete" | "autoCapitalize" | "autoCorrect" | "spellCheck">) {
  const { t } = useTranslation();
  return (
    <div className={cn("relative", className)}>
      <BlurMorph contentKey={onEdit ? "masked" : "editing"} variant="block">
        {onEdit ? (
          <SavedSecret hint={hint ?? t("settings.byok.configuredKeyHint")}
            editLabel={editLabel ?? t("settings.actions.edit")} onEdit={onEdit} />
        ) : (
          <SecretInput ref={inputRef} value={value} visible={visible} onToggle={onToggle}
            toggleLabel={t(visible ? "settings.byok.hideApiKey" : "settings.byok.showApiKey")}
            onChange={(event) => onChange(event.target.value)}
            placeholder={t(hint ? "settings.byok.apiKeyConfiguredPlaceholder" : "settings.byok.apiKeyPlaceholder")}
            {...inputProps}
            className="h-9 rounded-full ps-4 pe-11 text-[13px]" />
        )}
      </BlurMorph>
    </div>
  );
}

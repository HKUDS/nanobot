import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff } from "@/icons";
import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import type { ChannelConfigField } from "@/channel-plugins/catalog";
import { channelFieldInputId } from "@/components/settings/channels/CredentialForm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AnimatedPresencePanel,
  BlurMorph,
} from "@/components/ui/motion-primitives";

type LinearSecretFieldProps = {
  field: ChannelConfigField;
  configured: boolean;
  disabled: boolean;
  value: string;
  onChange: (key: string, value: string) => void;
  editing: boolean;
  onEditingChange: (key: string, editing: boolean) => void;
  error?: string;
  saving?: boolean;
};

export function LinearSecretField({
  field, configured, disabled, value, onChange, editing, onEditingChange, error, saving = false,
}: LinearSecretFieldProps) {
  const { t } = useTranslation();
  const tx = channelTranslator(t, "linear");
  const [visible, setVisible] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const inputId = channelFieldInputId(field.key);
  const displaySaved = configured && !editing;
  const locked = disabled || saving;

  useEffect(() => {
    if (!value) setVisible(false);
  }, [value]);

  useEffect(() => {
    if (locked) return;
    if (editing) inputRef.current?.focus();
    else if (restoreFocus.current) {
      replaceRef.current?.focus();
      restoreFocus.current = false;
    }
  }, [editing, locked, configured]);

  const startEditing = () => {
    setVisible(false);
    onEditingChange(field.key, true);
  };

  const cancel = () => {
    if (locked) return;
    setVisible(false);
    restoreFocus.current = configured;
    onChange(field.key, "");
    onEditingChange(field.key, false);
  };

  const inputElement = (
    <div className="relative min-w-0 flex-1">
      <Input ref={inputRef} id={inputId} type={visible ? "text" : "password"}
        value={value} autoComplete="off" spellCheck={false} disabled={locked}
        placeholder={tx("custom.enterSecret", "Enter secret")}
        aria-invalid={!!error} aria-describedby={error ? `${inputId}-error` : undefined}
        onChange={event => onChange(field.key, event.target.value)}
        onKeyDown={event => {
          if (event.key === "Escape" && !event.defaultPrevented && (editing || value)) {
            event.preventDefault(); event.stopPropagation(); cancel();
          }
        }}
        className="h-10 rounded-full border-border/40 bg-background pe-10 text-base sm:h-9 sm:text-[13px]" />
      {value ? <Button type="button" variant="ghost" size="icon" disabled={locked}
        aria-label={visible ? t("settings.channels.hideSecret", { defaultValue: "Hide secret" })
          : t("settings.channels.showSecret", { defaultValue: "Show secret" })}
        onClick={() => setVisible(current => !current)}
        className="absolute end-1 top-1/2 h-8 w-8 -translate-y-1/2 rounded-full text-muted-foreground">
        <BlurMorph contentKey={visible ? "visible" : "hidden"} variant="icon">
          {visible ? <EyeOff className="h-3.5 w-3.5" aria-hidden /> : <Eye className="h-3.5 w-3.5" aria-hidden />}
        </BlurMorph>
      </Button> : null}
    </div>
  );

  return <div className="grid grid-cols-1 items-start gap-y-1.5 sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] sm:gap-x-4 sm:gap-y-0">
    <label id={`${inputId}-label`} htmlFor={displaySaved ? undefined : inputId}
      className="flex min-w-0 items-center self-start text-[11px] font-medium text-foreground/85 sm:min-h-9">
      {field.label}
    </label>
    <div className="min-w-0" role="group" aria-labelledby={`${inputId}-label`} aria-busy={saving}>
      <BlurMorph contentKey={displaySaved ? "saved" : "edit"} variant="block">
        {displaySaved ? (
          <div className="flex min-h-10 items-center justify-between gap-2 rounded-full border border-border/40 bg-background ps-3 pe-1 sm:min-h-9">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5">
              <span aria-hidden className="text-[13px] tracking-[0.12em] text-foreground/70">••••••••</span>
              <span role="status" className="text-[11px] text-muted-foreground">
                {tx("custom.secretSaved", "Saved")}
              </span>
            </div>
            <Button ref={replaceRef} type="button" variant="ghost" size="sm" disabled={disabled}
              aria-label={tx("custom.replaceSecretLabel", "Replace {{name}}", { name: field.label })}
              className="h-8 shrink-0 rounded-full px-2.5 text-[12px] text-muted-foreground hover:text-foreground"
              onClick={startEditing}>
              {tx("custom.replaceSecret", "Replace")}
            </Button>
          </div>
        ) : (
          <div>
            <div className="flex items-center gap-1.5">
              {inputElement}
              {configured && editing ? (
                <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={cancel}
                  className="h-9 shrink-0 rounded-full px-3 text-[12px] text-muted-foreground">
                  {t("settings.actions.cancel", { defaultValue: "Cancel" })}
                </Button>
              ) : null}
            </div>
            <AnimatedPresencePanel open={Boolean(error)}>
              {error ? <p id={`${inputId}-error`} role="alert" className="mt-1.5 text-[12px] leading-5 text-destructive">
                {error}
              </p> : null}
            </AnimatedPresencePanel>
          </div>
        )}
      </BlurMorph>
    </div>
  </div>;
}

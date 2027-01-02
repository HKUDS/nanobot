import { useId, type ChangeEvent, type ReactNode } from "react";
import { LayoutGroup } from "motion/react";
import { Eye, EyeOff } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { AnimatedPresencePanel, BlurMorph, SegmentedHighlight } from "@/components/ui/motion-primitives";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { ChannelConfigField } from "@/channel-plugins/catalog";
import { ToggleButton } from "@/components/ui/toggle-button";
import { cn } from "@/lib/utils";

type Values = Record<string, string>;

function channelFieldValue(field: ChannelConfigField, values?: Values): string {
  const value = values?.[field.key] ?? field.defaultValue;
  if (value !== undefined) return value;
  if (field.optional && field.kind === "enum" && !field.options?.some((option) => option.value === "")) return "";
  return field.options?.[0]?.value ?? "";
}

export function channelFieldInputId(key: string): string {
  return `channel-field-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

export function defaultChannelFieldValues(fields: ChannelConfigField[], configValues?: Values): Values {
  return Object.fromEntries(fields.map((field) => [field.key, channelFieldValue(field, configValues)]));
}

export function channelValuesForSave(fields: ChannelConfigField[], values: Values): Values {
  const payload = defaultChannelFieldValues(fields, values);
  for (const field of fields) {
    if (field.secret && !payload[field.key]?.trim()) delete payload[field.key];
  }
  return payload;
}

export function channelValuesForSubmit(
  fields: ChannelConfigField[],
  values: Values,
  touchedFields: Set<string>,
  clearedSecrets: Set<string> = new Set(),
): Record<string, string | null> {
  const payload: Record<string, string | null> = {};
  for (const field of fields) {
    const value = channelFieldValue(field, values);
    if (field.secret && clearedSecrets.has(field.key)) payload[field.key] = null;
    else if (field.secret && !value.trim()) continue;
    else if (touchedFields.has(field.key) || (value.trim() && !field.options?.length)) payload[field.key] = value;
  }
  return payload;
}

export type CredentialFormProps = {
  fields: ChannelConfigField[];
  values: Values;
  configuredFields?: Set<string>;
  visibleSecrets: Record<string, boolean>;
  onChange: (key: string, value: string) => void;
  onFieldBlur?: (key: string) => void;
  onToggleSecret: (key: string) => void;
  onSaveSecret?: (key: string) => void;
  savingSecret?: string;
  errors?: Values;
  clearedSecrets?: Set<string>;
  compact?: boolean;
  disabled?: boolean;
};

export function CredentialForm({
  fields, values, configuredFields, visibleSecrets, onChange, onFieldBlur, onToggleSecret, onSaveSecret, savingSecret,
  errors, clearedSecrets, compact = false, disabled = false,
}: CredentialFormProps) {
  const { t } = useTranslation();
  const layoutGroupId = useId();

  function renderField(field: ChannelConfigField) {
    const { key, options, label, description } = field;
    const id = channelFieldInputId(key);
    const error = errors?.[key];
    const errorId = error ? `${id}-error` : undefined;
    const descriptionId = description ? `${id}-description` : undefined;
    const [summary, ...details] = description?.split("\n\n") ?? [];
    const aria = {
      "aria-invalid": Boolean(error),
      "aria-describedby": [descriptionId, errorId].filter(Boolean).join(" ") || undefined,
    };
    const clear = clearedSecrets?.has(key);
    const change = (next: string) => onChange(key, next);
    const onBlur = () => onFieldBlur?.(key);
    const selected = channelFieldValue(field, values);
    const header = (
      <span className="flex items-center justify-between gap-2 text-[11px] font-medium text-foreground/85">
        <span>{label}</span>
        {clear ? (
          <span className="font-normal text-destructive">{t("settings.channels.secretWillBeRemoved", "Will be removed")}</span>
        ) : field.optional && !compact ? (
          <span className="font-normal text-muted-foreground">{t("settings.channels.optional", "Optional")}</span>
        ) : null}
      </span>
    );
    const messages = <>
      {description && (
        <div id={descriptionId} className="mt-1.5 text-pretty text-[11px] leading-4 text-muted-foreground">
          {details.length ? <details>
            <summary className="cursor-pointer py-1 hover:text-foreground">{summary}</summary>
            <p className="whitespace-pre-line">{details.join("\n\n")}</p>
          </details> : description}
        </div>
      )}
      <AnimatedPresencePanel open={Boolean(error)}>
        {error && <span id={errorId} role="alert" className="mt-1 block text-[11px] leading-4 text-destructive">{error}</span>}
      </AnimatedPresencePanel>
    </>;
    if (field.control === "switch" && field.kind === "bool") {
      return (
        <div key={key} className="py-1.5">
          <div className="flex items-center justify-between gap-4">
            <label htmlFor={id} className="min-w-0">{header}</label>
            <div className="flex shrink-0 items-center gap-2">
              <ToggleButton id={id} {...aria} label={label} disabled={disabled}
                checked={selected === "true"} onChange={(checked) => change(String(checked))} />
            </div>
          </div>
          {messages}
        </div>
      );
    }

    const select = options?.length && (field.control === "select" || options.length >= 4);
    const radios = Boolean(options?.length && !select);
    let control: ReactNode;
    if (options && select) {
      // Radix reserves the empty string for clearing. It can be a valid channel option.
      control = (
        <Select value={`:${selected}`} disabled={disabled} onValueChange={(value) => change(value.slice(1))}>
          <SelectTrigger id={id} aria-label={label} {...aria} className="w-full rounded-full">
            <SelectValue>{options.find((item) => item.value === selected)?.label ?? selected}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {options.map(({ value, label }) => <SelectItem key={value} value={`:${value}`}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
      );
    } else if (options && radios) {
      control = (
        <span className={cn(
          "grid gap-0.5 rounded-control bg-muted p-0.5 text-[12px] font-medium text-muted-foreground",
          options.length === 1 ? "grid-cols-1" : options.length === 2 ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3",
        )}>
          {options.map((option, index) => (
            <label key={option.value} className="relative block min-w-0">
              <input id={index ? `${id}-${index}` : id} type="radio" name={id} value={option.value}
                checked={selected === option.value} disabled={disabled} {...aria}
                onChange={() => change(option.value)} onBlur={onBlur} className="peer sr-only" />
              {selected === option.value && (
                <SegmentedHighlight layoutId={`cred-radio-${key}`} transition={MOTION_SPRINGS.smooth}
                  className="pointer-events-none absolute inset-0 rounded-compact bg-background ring-1 ring-inset ring-border/45" />
              )}
              <span className="relative z-10 grid min-h-11 min-w-0 cursor-pointer place-items-center rounded-compact px-2 py-1.5 text-center leading-tight [overflow-wrap:anywhere] transition-colors hover:text-foreground peer-checked:text-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-ring sm:min-h-9">
                {option.label}
              </span>
            </label>
          ))}
        </span>
      );
    } else {
      const value = values[key] ?? "";
      const input = {
        id, ...aria, "aria-label": label, value, disabled: disabled && savingSecret !== key, onBlur,
        onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(event.target.value),
      };
      const invalid = error && "border-destructive focus-visible:ring-destructive/30";
      const visible = Boolean(visibleSecrets[key]);
      const showSecret = Boolean(field.secret && value.trim());
      const saved = field.secret && configuredFields?.has(key) && !showSecret && !clear;
      const EyeIcon = visible ? EyeOff : Eye;
      control = field.kind === "json" ? (
        <Textarea {...input} placeholder={field.placeholder} rows={4} spellCheck={false}
          className={cn("resize-y border-border/40 bg-background font-mono text-[12px]", invalid)} />
      ) : (
        <span className="relative block">
          <Input {...input}
            type={field.secret && !visible ? "password" : field.inputType ?? "text"}
            step={field.kind === "float" ? "any" : undefined}
            autoComplete={field.secret ? "new-password" : undefined}
            inputMode={field.kind === "float" ? "decimal" : field.inputType === "number" ? "numeric" : undefined}
            placeholder={saved ? t("settings.channels.savedSecretPlaceholder", "Saved secret") : field.placeholder}
            className={cn("h-10 rounded-full border-border/40 bg-background text-base sm:h-9 sm:text-[13px]", invalid, showSecret && "pr-9")}
          />
          {showSecret && (
            <button type="button" disabled={disabled} onClick={() => onToggleSecret(key)}
              aria-label={visible ? t("settings.channels.hideSecret", "Hide secret") : t("settings.channels.showSecret", "Show secret")}
              className="absolute right-0 top-1/2 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full text-muted-foreground transition-colors hover:text-foreground sm:right-1 sm:h-8 sm:w-8">
              <BlurMorph contentKey={visible ? "visible" : "hidden"} variant="icon">
                <EyeIcon className="h-3.5 w-3.5" aria-hidden />
              </BlurMorph>
            </button>
          )}
        </span>
      );
    }
    const row = (
      <div key={key} className={cn(
        "grid grid-cols-1 gap-y-1.5 sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] sm:gap-x-4 sm:gap-y-0",
        compact && fields.length > 1 && !field.optional && !options && "min-[360px]:max-sm:grid-cols-[1fr_minmax(0,2fr)] min-[360px]:max-sm:gap-x-2",
        select ? "sm:items-center" : "sm:items-start",
      )}>
        {radios ? <span id={`${id}-label`} className="flex items-center sm:min-h-10">{header}</span> : (
          <label htmlFor={id} className={select ? "min-w-0" : "flex min-w-0 items-center [overflow-wrap:anywhere] sm:min-h-9 sm:self-start"}>{header}</label>
        )}
        <div className="min-w-0">
          {control}
          {field.secret && onSaveSecret && values[key]?.trim() && (
            <div className="mt-1.5 flex flex-wrap items-center justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" aria-description={label} disabled={disabled}
                onClick={() => change("")} className="h-8 rounded-full px-3 text-[12px] font-medium text-muted-foreground hover:text-foreground">
                {t("settings.actions.discard")}
              </Button>
              <Button type="button" size="sm" variant="secondary" aria-description={label} disabled={disabled}
                onClick={() => onSaveSecret(key)} className="h-8 rounded-full bg-muted/70 px-3.5 text-[12px] font-semibold settings-hover">
                {t(savingSecret === key ? "settings.actions.saving" : "settings.actions.save")}
              </Button>
            </div>
          )}
          {messages}
        </div>
      </div>
    );
    return radios ? (
      <fieldset key={key} id={`${id}-group`} aria-labelledby={`${id}-label`} {...aria} className="block min-w-0">
        {row}
      </fieldset>
    ) : row;
  }

  return (
    <LayoutGroup id={layoutGroupId}>
      <div className={cn("grid gap-y-2.5", !compact && "mt-3")}>
        {fields.map(renderField)}
      </div>
    </LayoutGroup>
  );
}

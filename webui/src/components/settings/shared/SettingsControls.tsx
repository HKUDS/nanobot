import { createContext, useContext, useId, useState, type ComponentProps, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { CircleAlert, RestartIcon, RotateCcw } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { isNativeRuntime } from "@/lib/runtime";
import type { NanobotFeatureInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

export const SETTINGS_SEARCH_INPUT_CLASS =
  "border-border/45 bg-settings-surface transition-colors hover:border-border/70";

export function CapabilityInstallNotice({
  title,
  description,
  installing = false,
}: {
  title: string;
  description: string;
  installing?: boolean;
}) {
  return (
    <div className="flex items-start gap-3 rounded-control border border-border/55 bg-muted/22 px-3.5 py-3">
      <BlurMorph contentKey={installing ? "installing" : "idle"} variant="icon" className="mt-0.5 shrink-0">
        {installing ? (
          <LoadingRing className="h-4 w-4 text-muted-foreground" />
        ) : (
          <CircleAlert className="h-4 w-4 text-muted-foreground" aria-hidden />
        )}
      </BlurMorph>
      <div className="min-w-0">
        <p className="text-[12.5px] font-medium text-foreground">{title}</p>
        <p className="mt-0.5 text-[12px] leading-5 text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}

export function NanobotFeatureInstallDialog({
  feature,
  installOnly = false,
  installing,
  onOpenChange,
  onConfirm,
}: {
  feature: NanobotFeatureInfo | null;
  installOnly?: boolean;
  installing: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (feature: NanobotFeatureInfo) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string, values?: Record<string, unknown>) =>
    t(key, { defaultValue: fallback, ...(values ?? {}) });
  const name = feature?.display_name || feature?.name || "";
  return (
    <Dialog open={Boolean(feature)} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="w-[min(calc(100vw-2rem),24rem)] gap-0 p-5 text-center"
      >
        <DialogHeader className="items-center space-y-0 text-center">
          <DialogTitle className="text-center text-title tracking-[-0.02em] text-foreground">
            {tx("settings.nanobotFeatures.installConfirmTitle", "Install support for {{name}}?", { name })}
          </DialogTitle>
          <DialogDescription className="mt-3 max-w-[20rem] text-center text-[14px] leading-6 text-muted-foreground">
            {installOnly
              ? tx(
                "settings.nanobotFeatures.installOnlyConfirmDescription",
                "nanobot will install what {{name}} needs. You can connect it after installation.",
                { name },
              )
              : tx(
                "settings.nanobotFeatures.installConfirmDescription",
                "nanobot will add what {{name}} needs, then turn it on. Continue?",
                { name },
              )}
          </DialogDescription>
          {feature?.dependencies?.length ? (
            <div className="mt-3 flex flex-wrap justify-center gap-1.5">
              {feature.dependencies.map((pkg) => (
                <code
                  key={pkg}
                  className="select-text rounded-md border border-border/60 bg-muted/50 px-2 py-0.5 font-mono text-[11.5px] text-foreground"
                >
                  {pkg}
                </code>
              ))}
            </div>
          ) : null}
        </DialogHeader>
        <DialogFooter className="mt-7 !grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={installing}
            className="h-11 w-full min-w-0 bg-muted/70 px-5 text-[15px] font-semibold text-foreground shadow-none settings-hover"
          >
            {tx("settings.automations.cancel", "Cancel")}
          </Button>
          <Button
            type="button"
            onClick={() => feature && void onConfirm(feature)}
            disabled={!feature || installing}
            className="h-11 w-full min-w-0 !whitespace-normal px-5 text-center text-[15px] font-semibold"
          >
            {installing ? <LoadingRing className="mr-2 h-4 w-4" /> : null}
            {installOnly
              ? tx("settings.nanobotFeatures.installOnlyConfirmAction", "Install support")
              : tx("settings.nanobotFeatures.installConfirmAction", "Install and enable")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RestartRequiredNotice({
  message,
  onRestart,
  isRestarting,
}: {
  message: string;
  onRestart?: () => void;
  isRestarting?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ToastViewport surface="settings-restart">
      <PersistentToast
        statusId="settings-restart-status"
        tone="success"
        icon={isRestarting ? <LoadingRing className="h-3.5 w-3.5" /> : RestartIcon}
        iconClassName={isRestarting ? undefined : "text-orange-600 dark:text-orange-400"}
        message={message}
        action={onRestart ? {
          label: isRestarting ? t("app.system.restarting") : t("app.system.restart"),
          disabled: isRestarting,
          run: onRestart,
        } : undefined}
      />
    </ToastViewport>
  );
}

export function SettingsSectionTitle({ children }: { children: ReactNode }) {
  return (
    <h2 className="settings-section-title select-none text-ui-heading tracking-[-0.01em] text-foreground/85">
      {children}
    </h2>
  );
}

export function SettingsGroup({ children }: { children: ReactNode }) {
  return (
    <div className="settings-group overflow-hidden rounded-panel">
      {children}
    </div>
  );
}

const RowFieldContext = createContext<{ titleId?: string; description?: string }>({});

/** Single-field rows use their visible title, even when it also opens a help tip. */
export function SettingsInput({ className, "aria-describedby": describedBy, ...props }: ComponentProps<typeof Input>) {
  const { titleId, description } = useContext(RowFieldContext);
  const helpId = useId();
  const ariaDescribedBy = [describedBy, description ? helpId : undefined].filter(Boolean).join(" ") || undefined;
  return <>
    <Input
      aria-labelledby={titleId}
      {...props}
      aria-describedby={ariaDescribedBy}
      className={cn(
        "aria-[invalid=true]:border-destructive aria-[invalid=true]:focus-visible:ring-destructive/35",
        className,
      )}
    />
    {description && <span id={helpId} hidden>{description}</span>}
  </>;
}

export function SettingsRow({
  title,
  description,
  targetId,
  children,
}: {
  title: ReactNode;
  description?: string;
  targetId?: string;
  children?: ReactNode;
}) {
  const titleId = useId();
  return (
    <div className="settings-row" data-settings-target={targetId}>
      <div className="min-w-0">
        <div id={titleId} className="select-none text-control-label text-foreground">
          {description ? <SettingsHint description={description}>{title}</SettingsHint> : title}
        </div>
      </div>
      {children ? <RowFieldContext.Provider value={{ titleId, description }}>
        <div className="settings-control">{children}</div>
      </RowFieldContext.Provider> : null}
    </div>
  );
}

export function ReadOnlyRow({
  title,
  value,
  description,
  targetId,
}: {
  title: string;
  value: string;
  description?: string;
  targetId?: string;
}) {
  return (
    <SettingsRow title={title} description={description} targetId={targetId}>
      <span className="block max-w-full truncate text-left text-ui text-muted-foreground sm:max-w-[320px] sm:text-right">
        {value}
      </span>
    </SettingsRow>
  );
}

export function RestartSettingsFooter({
  saveLabel,
  error = false,
  autoSave = false,
  dirty,
  saving,
  pendingRestart,
  disabled = false,
  message,
  onSave,
  onRestart,
  onReset,
  isRestarting,
}: {
  saveLabel?: string;
  error?: boolean;
  autoSave?: boolean;
  dirty: boolean;
  saving: boolean;
  pendingRestart: boolean;
  disabled?: boolean;
  message?: string;
  onSave: () => void;
  onRestart?: () => void;
  onReset?: () => void;
  isRestarting?: boolean;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const isNativeHost = isNativeRuntime();
  const restartLabel = isNativeHost
    ? tx("app.system.restartEngine", "Restart engine")
    : t("app.system.restart");
  const restartingLabel = isNativeHost
    ? tx("app.system.restartingEngine", "Restarting engine...")
    : t("app.system.restarting");
  const statusMessage =
    (saving ? t("settings.actions.saving") : undefined) ?? message ??
    (pendingRestart && !dirty
      ? tx("settings.status.savedRestartApply", "Changes take effect after restart")
      : dirty && !autoSave
        ? t("settings.status.unsaved")
        : undefined);
  const statusTone = error || disabled ? "danger" : saving || (!autoSave && dirty) || pendingRestart ? "accent" : undefined;

  if (autoSave && !statusMessage && !pendingRestart) return null;

  return (
    <div className={cn("settings-footer", autoSave && "settings-footer-auto")}>
      <div role={error ? "alert" : "status"} className="min-w-0 text-[13px] leading-5 text-muted-foreground">
        <SettingsStatusMessage tone={statusTone}>{statusMessage}</SettingsStatusMessage>
      </div>
      <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
        {pendingRestart && !dirty && onRestart ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onRestart}
            disabled={isRestarting}
            className="rounded-full"
          >
            {isRestarting ? (
              <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
            ) : (
              <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            )}
            {isRestarting ? restartingLabel : restartLabel}
          </Button>
        ) : null}
        {onReset && !autoSave ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onReset}
            data-settings-reset=""
            disabled={!dirty || saving}
            className="rounded-full"
          >
            {t("settings.actions.cancel")}
          </Button>
        ) : null}
        {!autoSave ? <SettingsSaveButton
          type="button"
          size="sm"
          variant="outline"
          onSave={onSave} disabled={saving || isRestarting}
          reason={!dirty ? t("common.noChanges", "No changes to save.") : disabled && (message || t("common.checkFields", "Check the settings before saving."))}
          className="rounded-full"
        >
          {saving ? t("settings.actions.saving") : saveLabel ?? t("settings.actions.save")}
        </SettingsSaveButton> : null}
      </div>
    </div>
  );
}

export function SettingsStatusMessage({
  children,
  tone,
}: {
  children?: ReactNode;
  tone?: "accent" | "danger";
}) {
  if (!children) return null;
  const contentKey = `${tone ?? "neutral"}:${typeof children === "string" || typeof children === "number" ? children : "node"}`;
  return (
    <BlurMorph contentKey={contentKey} inline>
      <span
        className={cn(
          "inline-flex items-center gap-2",
          tone === "accent" && "font-medium text-blue-600 dark:text-blue-300",
          tone === "danger" && "font-medium text-destructive",
        )}
      >
        {tone ? (
          <span
            className={cn(
              "h-1.5 w-1.5 shrink-0 rounded-full",
              tone === "accent" &&
                "bg-blue-500 dark:bg-blue-400",
              tone === "danger" && "bg-destructive/70",
            )}
            aria-hidden
          />
        ) : null}
        <span>{children}</span>
      </span>
    </BlurMorph>
  );
}

export function StatusPill({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "success" | "warning";
}) {
  const contentKey = `${tone}:${typeof children === "string" || typeof children === "number" ? children : "node"}`;
  return (
    <span
      className={cn(
        "inline-flex max-w-[260px] select-none items-center rounded-full px-3 py-1 text-[12px] font-medium transition-colors duration-200",
        tone === "success" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
        tone === "warning" && "bg-amber-500/10 text-amber-700 dark:text-amber-300",
        tone === "neutral" && "bg-muted text-muted-foreground",
      )}
    >
      <BlurMorph contentKey={contentKey} inline className="min-w-0 max-w-full">
        <span className="truncate">{children}</span>
      </BlurMorph>
    </span>
  );
}

export function NumberInput({
  value,
  min,
  max,
  onChange,
  suffix,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  suffix?: string;
}) {
  const { t } = useTranslation();
  const errorId = useId();
  const [draft, setDraft] = useState<{ text: string; value: number } | null>(null);
  const invalid = !Number.isFinite(value) || value < min || value > max;
  return (
    <div className="w-full">
      <div className="relative w-full">
        <SettingsInput
          type="number"
          min={min}
          max={max}
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          value={draft && Object.is(draft.value, value) ? draft.text : Number.isFinite(value) ? value : ""}
          onChange={(event) => {
            const text = event.target.value;
            const parsed = text.trim() ? Number(text) : Number.NaN;
            setDraft({ text, value: parsed });
            onChange(parsed);
          }}
          className={cn("h-9 w-full rounded-full text-[13px]", suffix && "pr-12")}
        />
        {suffix ? <span className="pointer-events-none absolute inset-y-0 right-3 flex select-none items-center text-[12px] text-muted-foreground">{suffix}</span> : null}
      </div>
      {invalid ? (
        <p id={errorId} role="alert" className="mt-1 text-[12px] leading-4 text-destructive">
          {t("settings.validation.numberRange", {
            min,
            max,
            defaultValue: "Enter a number between {{min}} and {{max}}.",
          })}
        </p>
      ) : null}
    </div>
  );
}

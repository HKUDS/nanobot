import { createContext, useContext, useId, useState, type ComponentProps, type ReactNode } from "react";
import { CircleAlert, RestartIcon, RotateCcw } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ValueField } from "@/components/ui/form-control";
import { Input } from "@/components/ui/input";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
import { isNativeRuntime } from "@/lib/runtime";
import type { NanobotFeatureInfo } from "@/lib/types";
import { cn } from "@/lib/utils";
import { SettingsSaveButton } from "./SettingsSaveButton";
import { SettingsHint } from "./SettingsHint";

export const SETTINGS_SEARCH_INPUT_CLASS =
  "border-border/45 bg-settings-surface transition-colors hover:border-border/70";

export type { ValueField };

export type PickerTriggerProps = Pick<ComponentProps<typeof Button>,
  "id" | "aria-label" | "aria-describedby" | "aria-invalid" | "disabled">;

export function CapabilityInstallNotice({ title, description, installing }: {
  title: string;
  description: string;
  installing?: boolean;
}) {
  const Icon = installing ? LoadingRing : CircleAlert;
  return (
    <div className="flex items-start gap-3 rounded-control border border-border/55 bg-muted/22 px-3.5 py-3">
      <BlurMorph contentKey={installing ? "installing" : "idle"} variant="icon" className="mt-0.5 shrink-0">
        <Icon className="h-4 w-4 text-muted-foreground" aria-hidden />
      </BlurMorph>
      <div className="min-w-0">
        <p className="text-ui font-medium text-foreground">{title}</p>
        <p className="mt-0.5 text-caption leading-5 text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}

export function NanobotFeatureInstallDialog({ feature, installOnly, installing, onOpenChange, onConfirm }: {
  feature: NanobotFeatureInfo | null;
  installOnly?: boolean;
  installing: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (feature: NanobotFeatureInfo) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const name = feature?.display_name || feature?.name || "";
  const describe = (key: string, defaultValue: string) => t(key, { defaultValue, name });
  const packages = feature?.dependencies;
  return (
    <Dialog open={Boolean(feature)} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="w-[min(calc(100vw-2rem),24rem)] gap-0 p-5 text-center">
        <DialogHeader className="items-center space-y-0 text-center">
          <DialogTitle className="text-center text-title tracking-[-0.02em] text-foreground">
            {describe("settings.nanobotFeatures.installConfirmTitle", "Install support for {{name}}?")}
          </DialogTitle>
          <DialogDescription className="mt-3 max-w-[20rem] text-center text-[14px] leading-6 text-muted-foreground">
            {installOnly
              ? describe("settings.nanobotFeatures.installOnlyConfirmDescription",
                "nanobot will install what {{name}} needs. You can connect it after installation.")
              : describe("settings.nanobotFeatures.installConfirmDescription",
                "nanobot will add what {{name}} needs, then turn it on. Continue?")}
          </DialogDescription>
          {packages?.length ? (
            <div className="mt-3 flex flex-wrap justify-center gap-1.5">
              {packages.map(pkg => (
                <code key={pkg} className="select-text rounded-md border border-border/60 bg-muted/50 px-2 py-0.5 font-mono text-[11.5px] text-foreground">
                  {pkg}
                </code>
              ))}
            </div>
          ) : null}
        </DialogHeader>
        <DialogFooter className="mt-7 !grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={installing}
            className="h-11 w-full min-w-0 bg-muted/70 px-5 text-[15px] font-semibold text-foreground shadow-none settings-hover">
            {t("settings.automations.cancel", "Cancel")}
          </Button>
          <Button type="button" onClick={() => feature && void onConfirm(feature)} disabled={!feature || installing}
            className="h-11 w-full min-w-0 !whitespace-normal px-5 text-center text-[15px] font-semibold">
            {installing && <LoadingRing className="me-2 h-4 w-4" />}
            {installOnly
              ? t("settings.nanobotFeatures.installOnlyConfirmAction", "Install support")
              : t("settings.nanobotFeatures.installConfirmAction", "Install and enable")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type RestartAction = {
  onRestart?: () => void;
  isRestarting?: boolean;
};

export function RestartRequiredNotice({ message, onRestart, isRestarting, onLater }: RestartAction & {
  message: string;
  onLater?: () => void;
}) {
  const { t } = useTranslation();
  const showSpinner = isRestarting && !onLater;
  return (
    <ToastViewport surface="settings-restart">
      <PersistentToast
        statusId="settings-restart-status"
        tone="success"
        icon={showSpinner ? <LoadingRing className="h-3.5 w-3.5" /> : RestartIcon}
        iconClassName={showSpinner ? undefined : "text-orange-600 dark:text-orange-400"}
        message={message}
        secondaryAction={onLater ? { label: t("settings.status.restartLater"), run: onLater } : undefined}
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
  return <div className="settings-group overflow-hidden rounded-panel">{children}</div>;
}

const RowFieldContext = createContext<{ titleId?: string; description?: string }>({});

export function SettingsInput({ className, "aria-describedby": describedBy, ...props }: ComponentProps<typeof Input>) {
  const { titleId, description } = useContext(RowFieldContext);
  const helpId = useId();
  const ariaDescribedBy = [describedBy, description ? helpId : undefined].filter(Boolean).join(" ") || undefined;
  return <>
    <Input aria-labelledby={titleId} {...props} aria-describedby={ariaDescribedBy} className={cn(
      "aria-[invalid=true]:border-destructive aria-[invalid=true]:focus-visible:ring-destructive/35",
      className,
    )} />
    {description && <span id={helpId} hidden>{description}</span>}
  </>;
}

type RowProps = {
  title: ReactNode;
  description?: string;
  targetId?: string;
  requiresRestart?: boolean;
  pendingRestart?: boolean;
};

export function RestartStateBadge({ state, className }: {
  state: "required" | "pending";
  className?: string;
}) {
  const { t } = useTranslation();
  const pending = state === "pending";
  return (
    <span
      data-restart-badge={state}
      className={cn(
        "inline-flex shrink-0 select-none items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium leading-4 transition-colors duration-200",
        pending ? "settings-restart-badge-pending" : "bg-muted/75 text-muted-foreground",
        className,
      )}
    >
      {pending ? (
        <span className="settings-restart-dot h-1.5 w-1.5 shrink-0 rounded-full" aria-hidden="true" />
      ) : null}
      <span>
        {pending
          ? t("settings.status.pendingRestart", "Pending restart")
          : t("settings.status.requiresRestart", "Requires restart")}
      </span>
    </span>
  );
}

export function SettingsRow({
  title, description, targetId, requiresRestart = false, pendingRestart = false, children,
}: RowProps & { children?: ReactNode }) {
  const titleId = useId();
  const titleNode = description ? <SettingsHint description={description}>{title}</SettingsHint> : title;
  const restartState = pendingRestart ? "pending" : requiresRestart ? "required" : undefined;
  return (
    <div className="settings-row" data-settings-target={targetId} data-restart-state={restartState}>
      <div className="min-w-0">
        {restartState ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <div id={titleId} className="min-w-0 select-none text-control-label text-foreground">
              {titleNode}
            </div>
            <RestartStateBadge state={restartState} />
          </div>
        ) : (
          <div id={titleId} className="select-none text-control-label text-foreground">
            {titleNode}
          </div>
        )}
      </div>
      {children ? <RowFieldContext.Provider value={{ titleId, description }}>
        <div className="settings-control">{children}</div>
      </RowFieldContext.Provider> : null}
    </div>
  );
}

export function ReadOnlyRow({ value, ...row }: RowProps & { title: string; value: string }) {
  return (
    <SettingsRow {...row}>
      <span className="block max-w-full truncate text-start text-ui text-muted-foreground sm:max-w-[320px] sm:text-end">
        {value}
      </span>
    </SettingsRow>
  );
}

const footerButton = { type: "button", size: "sm", variant: "ghost", className: "rounded-full" } as const;

export function RestartSettingsFooter({
  saveLabel, error, autoSave, dirty, saving, pendingRestart, disabled, message, onSave, onRestart, onReset, isRestarting,
}: RestartAction & {
  saveLabel?: string;
  error?: boolean;
  autoSave?: boolean;
  dirty: boolean;
  saving: boolean;
  pendingRestart: boolean;
  disabled?: boolean;
  message?: string;
  onSave: () => void;
  onReset?: () => void;
}) {
  const { t } = useTranslation();
  const native = isNativeRuntime();
  const restartLabel = isRestarting
    ? native ? t("app.system.restartingEngine", "Restarting engine...") : t("app.system.restarting")
    : native ? t("app.system.restartEngine", "Restart engine") : t("app.system.restart");
  const Restart = isRestarting ? LoadingRing : RotateCcw;
  const canRestart = pendingRestart && !dirty;
  const unsaved = dirty && !autoSave;
  const savingLabel = saving ? t("settings.actions.saving") : undefined;
  const status = savingLabel ?? message ?? (canRestart
    ? t("settings.status.savedRestartApply", "Changes take effect after restart")
    : unsaved ? t("settings.status.unsaved") : undefined);
  const tone = error || disabled ? "danger" : saving || unsaved || pendingRestart ? "accent" : undefined;
  if (autoSave && !status && !pendingRestart) return null;

  return (
    <div className={cn("settings-footer", autoSave && "settings-footer-auto")}>
      <div role={error ? "alert" : "status"} className="min-w-0 text-ui text-muted-foreground">
        <SettingsStatusMessage tone={tone}>{status}</SettingsStatusMessage>
      </div>
      <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
        {canRestart && onRestart && (
          <Button {...footerButton} onClick={onRestart} disabled={isRestarting}>
            <Restart className="me-1.5 h-3.5 w-3.5" aria-hidden />
            {restartLabel}
          </Button>
        )}
        {onReset && !autoSave && (
          <Button {...footerButton} onClick={onReset} data-settings-reset="" disabled={!dirty || saving}>
            {t("settings.actions.cancel")}
          </Button>
        )}
        {!autoSave && (
          <SettingsSaveButton {...footerButton} variant="outline" onSave={onSave} disabled={saving || isRestarting}
            reason={!dirty ? t("common.noChanges", "No changes to save.")
              : disabled && (message || t("common.checkFields", "Check the settings before saving."))}>
            {savingLabel ?? saveLabel ?? t("settings.actions.save")}
          </SettingsSaveButton>
        )}
      </div>
    </div>
  );
}

function statusKey(tone: string, children: ReactNode) {
  const text = typeof children === "string" || typeof children === "number";
  return `${tone}:${text ? children : "node"}`;
}

const statusStyles = {
  accent: { label: "font-medium text-blue-600 dark:text-blue-300", dot: "bg-blue-500 dark:bg-blue-400" },
  danger: { label: "font-medium text-destructive", dot: "bg-destructive/70" },
};

export function SettingsStatusMessage({ children, tone }: { children?: ReactNode; tone?: keyof typeof statusStyles }) {
  if (!children) return null;
  const style = tone && statusStyles[tone];
  return (
    <BlurMorph contentKey={statusKey(tone ?? "neutral", children)} inline>
      <span className={cn("inline-flex items-center gap-2", style?.label)}>
        {style && <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", style.dot)} aria-hidden />}
        <span>{children}</span>
      </span>
    </BlurMorph>
  );
}

const pillStyles = {
  success: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  warning: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  neutral: "bg-muted text-muted-foreground",
};

export function StatusPill({ children, tone = "neutral" }: { children: ReactNode; tone?: keyof typeof pillStyles }) {
  return (
    <span className={cn(
      "inline-flex max-w-[260px] select-none items-center rounded-full px-3 py-1 text-ui-label transition-colors duration-200",
      pillStyles[tone],
    )}>
      <BlurMorph contentKey={statusKey(tone, children)} inline className="min-w-0 max-w-full">
        <span className="truncate">{children}</span>
      </BlurMorph>
    </span>
  );
}

export function NumberInput({ value, min, max, onChange, suffix }: ValueField<number> & {
  min: number;
  max: number;
  suffix?: string;
}) {
  const { t } = useTranslation();
  const errorId = useId();
  const [draft, setDraft] = useState<{ text: string; value: number } | null>(null);
  const finite = Number.isFinite(value);
  const invalid = !finite || value < min || value > max;
  return (
    <div className="w-full">
      <div className="relative w-full">
        <SettingsInput
          type="number"
          min={min}
          max={max}
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          value={draft && Object.is(draft.value, value) ? draft.text : finite ? value : ""}
          onChange={event => {
            const text = event.target.value;
            const parsed = text.trim() ? Number(text) : Number.NaN;
            setDraft({ text, value: parsed });
            onChange(parsed);
          }}
          className={cn("h-9 w-full rounded-full text-ui", suffix && "pe-12")}
        />
        {suffix ? <span className="pointer-events-none absolute inset-y-0 end-3 flex select-none items-center text-caption text-muted-foreground">{suffix}</span> : null}
      </div>
      {invalid && (
        <p id={errorId} role="alert" className="mt-1 text-caption leading-4 text-destructive">
          {t("settings.validation.numberRange", {
            min,
            max,
            defaultValue: "Enter a number between {{min}} and {{max}}.",
          })}
        </p>
      )}
    </div>
  );
}

import { useEffect, useRef, useState, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { CircleAlert, ShieldCheck } from "@/icons";
import { useTranslation } from "react-i18next";

import { ProviderPicker } from "@/components/settings/shared/ModelControls";
import { SettingsGroup, SettingsRow, SettingsSectionTitle, StatusPill } from "@/components/settings/shared/SettingsControls";
import { SettingsAdvancedOptions } from "@/components/settings/shared/SettingsFeature";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { ToggleButton } from "@/components/ui/toggle-button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert } from "@/components/ui/alert-dialog";
import { checkSandboxSettings } from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import { sandboxLauncherDisplay } from "@/lib/sandbox-display";
import type { SandboxCheck, SettingsPayload } from "@/lib/types";
import type { RuntimeConfigController } from "./RuntimeConfigSettings";
import type { SettingsFocusTarget } from "@/components/settings/contracts";
import { isCommandSandboxDisabled, RUNTIME_CONFIG_FIELDS, SANDBOX_LAUNCHER_GROUP } from "./runtime-config-fields";

export function SandboxSettings({ settings, state, client, isRestarting, children, focusTarget, advancedOpenSignal }: {
  settings: SettingsPayload;
  state: RuntimeConfigController;
  client: NanobotClient;
  isRestarting: boolean;
  children: ReactNode;
  focusTarget?: SettingsFocusTarget;
  advancedOpenSignal?: number;
}) {
  const { t } = useTranslation();
  const saved = settings.advanced.exec_sandbox_status!;
  const launcherName = sandboxLauncherDisplay(saved.supported_backend)?.name ?? t("settings.sandbox.launcher");
  const tx = (key: string) => t(`settings.sandbox.${key}`, { launcher: launcherName });
  const [probe, setProbe] = useState<{ result?: SandboxCheck; phase?: "checking" | "error" }>();
  const { result, phase } = probe ?? {};
  const checking = phase === "checking";
  const current = result?.revision === saved.revision ? result : saved;
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [confirmEnableShell, setConfirmEnableShell] = useState(false);
  const generation = useRef(0);
  const section = useRef<HTMLElement>(null);
  const launcherInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!focusTarget) return;
    section.current?.scrollIntoView({ block: "start" });
    const target = focusTarget === "sandbox-launcher" && launcherInput.current && !launcherInput.current.disabled
      ? launcherInput.current : section.current;
    target?.focus({ preventScroll: true });
  }, [focusTarget]);
  useEffect(() => {
    setProbe(undefined);
    return () => { generation.current += 1; };
  }, [client, saved.revision, saved.state, saved.reason, saved.launcher]);
  const field = (path: string) => RUNTIME_CONFIG_FIELDS.find((item) => item.path === path)!;
  const enabledField = field("tools.exec.enable");
  const sandboxField = field("tools.exec.sandbox");
  const launcherField = field("tools.exec.sandbox_launcher");
  const enabled = state.value(enabledField.path) !== false;
  const backend = String(state.value(sandboxField.path));
  const sandboxDisabled = isCommandSandboxDisabled(settings.runtime_config, backend, settings.advanced.exec_sandbox);
  const dirty = RUNTIME_CONFIG_FIELDS.some((item) =>
    (item.group === "shell" || item.group === SANDBOX_LAUNCHER_GROUP || item.path === enabledField.path) && state.dirty(item),
  );
  const launcherDirty = state.dirty(launcherField);
  const busy = state.saving !== null || isRestarting || checking;
  const launcherDisabled = !enabled || busy;
  const status = dirty ? "unchecked" : checking ? "checking" : current.state;
  const help = !saved.supported_backend && enabled ? "unsupported" : dirty ? "unsaved" : null;
  const sandboxBackendError = state.invalidField === sandboxField.path ? state.errors.shell : "";
  const launcherError = state.errors[SANDBOX_LAUNCHER_GROUP];
  const enabledLabel = t("settings.runtimeConfig.fields.tools_exec_enable.label");
  const options = [{ name: "none", label: tx("off") }];
  if (saved.supported_backend) options.unshift({ name: saved.supported_backend, label: saved.supported_backend === "seatbelt" ? "Seatbelt" : "bwrap" });
  if (backend && !options.some((item) => item.name === backend)) options.unshift({ name: backend, label: backend });

  const check = async () => {
    const id = ++generation.current;
    setProbe({ result, phase: "checking" });
    let next: SandboxCheck | undefined;
    try {
      next = (await checkSandboxSettings(client)).sandbox;
    } catch {
      // A failed or mismatched probe leaves the last matching result visible.
    }
    if (id !== generation.current) return;
    setProbe(next?.revision === saved.revision ? { result: next } : { result, phase: "error" });
  };
  return <section ref={section} tabIndex={-1} className="scroll-mt-6" aria-label={tx("title")}>
    <SettingsSectionTitle>{tx("title")}</SettingsSectionTitle>
    <SettingsGroup>
      <SettingsRow title={enabledLabel}>
        <ToggleButton checked={enabled} disabled={busy} label={enabledLabel}
          onChange={(value) => {
            if (value && !enabled && sandboxDisabled) {
              setConfirmEnableShell(true);
              return;
            }
            state.commit(enabledField, value);
          }} />
      </SettingsRow>
      <SettingsRow title={tx("method")}>
        <ProviderPicker providers={options} value={backend || "none"} emptyLabel={tx("off")}
          triggerProps={{
            id: "runtime-tools.exec.sandbox",
            "aria-label": t("settings.runtimeConfig.fields.tools_exec_sandbox.label"),
            "aria-invalid": Boolean(sandboxBackendError) || undefined,
            "aria-describedby": sandboxBackendError ? "sandbox-settings-error" : undefined,
            disabled: launcherDisabled,
          }}
          onChange={(value) => {
            if (value === "none" && backend) setConfirmDisable(true);
            else state.commit(sandboxField, value === "none" ? "" : value);
          }} />
      </SettingsRow>
      <SettingsRow title={tx("status")}>
        <StatusPill tone={status === "passed" ? "success" : status === "unavailable" || status === "unsupported" ? "warning" : "neutral"}>{tx(`states.${status}`)}</StatusPill>
      </SettingsRow>
      <div className="settings-list-inset pb-4 pt-1" aria-live="polite">
        <div className="flex items-start gap-2 text-ui leading-6 text-muted-foreground">
          <BlurMorph contentKey={checking ? "checking" : status === "passed" ? "passed" : "alert"} variant="icon" className="mt-1 shrink-0">
            {checking ? <LoadingRing className="h-4 w-4" />
              : status === "passed" ? <ShieldCheck className="h-4 w-4" aria-hidden /> : <CircleAlert className="h-4 w-4" aria-hidden />}
          </BlurMorph>
          <BlurMorph contentKey={help ?? `${status}:${current.reason}`} variant="block" className="min-w-0">
            <p>{help || !current.reason ? tx(`help.${help ?? status}`)
              : t(`settings.sandbox.reasons.${current.reason}`, { launcher: launcherName, defaultValue: tx("reasons.unknown") })}</p>
          </BlurMorph>
        </div>
        {current.launcher ? <p className="mt-2 break-all font-mono text-caption text-muted-foreground">{current.launcher}</p> : null}
        <p className="mt-2 text-caption leading-5 text-muted-foreground">{tx("scope")}</p>
        {saved.supported_backend && enabled && backend ? <Button variant="outline" size="sm" className="mt-3 rounded-full" disabled={busy || dirty} onClick={() => void check()}>{tx(checking ? "checking" : "check")}</Button> : null}
        <AnimatedPresencePanel open={phase === "error"}>
          <p role="alert" className="mt-2 text-caption text-destructive">{tx("checkError")}</p>
        </AnimatedPresencePanel>
        <AnimatedPresencePanel open={Boolean(sandboxBackendError)}>
          {sandboxBackendError ? <p id="sandbox-settings-error" role="alert" className="mt-2 text-caption text-destructive">{sandboxBackendError}</p> : null}
        </AnimatedPresencePanel>
      </div>
      <SettingsAdvancedOptions initialOpen={focusTarget === "sandbox-launcher"} openSignal={advancedOpenSignal}>
        {saved.supported_backend ? <form
          noValidate
          className="settings-list-inset pb-4 pt-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!launcherDisabled && launcherDirty) void state.save(SANDBOX_LAUNCHER_GROUP);
          }}
        >
          <label htmlFor="runtime-tools.exec.sandbox_launcher" className="text-control-label">{tx("path")}</label>
          <p id="sandbox-launcher-help" className="mb-3 mt-1 text-caption leading-5 text-muted-foreground">{tx("pathHelp")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Input ref={launcherInput} id="runtime-tools.exec.sandbox_launcher"
              className="min-w-0 flex-1 basis-56 text-ui aria-[invalid=true]:border-destructive"
              value={String(state.value(launcherField.path))}
              aria-invalid={!!launcherError || undefined}
              aria-describedby={launcherError ? "sandbox-launcher-help sandbox-launcher-error" : "sandbox-launcher-help"}
              placeholder={tx("automatic")} disabled={launcherDisabled}
              onChange={(event) => state.change(launcherField, event.target.value)} />
            {launcherDirty ? (
              <Button type="button" variant="ghost" size="sm" disabled={busy}
                onClick={() => state.discard(SANDBOX_LAUNCHER_GROUP)}>{t("settings.actions.cancel")}</Button>
            ) : null}
            <Button type="submit" variant="outline" size="sm" disabled={launcherDisabled || !launcherDirty}>{t("settings.actions.save")}</Button>
          </div>
          <AnimatedPresencePanel open={Boolean(launcherError)}>
            {launcherError ? <p id="sandbox-launcher-error" role="alert" className="mt-2 text-caption text-destructive">{launcherError}</p> : null}
          </AnimatedPresencePanel>
        </form> : null}
        {children}
      </SettingsAdvancedOptions>
    </SettingsGroup>
    <AlertDialog open={confirmDisable} onOpenChange={setConfirmDisable}>
      <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{tx("disableTitle")}</AlertDialogTitle>
        <AlertDialogDescription>{tx("disableHelp")}</AlertDialogDescription></AlertDialogHeader>
        <AlertDialogFooter><AlertDialogCancel>{tx("keep")}</AlertDialogCancel><AlertDialogAction onClick={() => state.commit(sandboxField, "")}>{tx("disable")}</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <AlertDialog open={confirmEnableShell} onOpenChange={setConfirmEnableShell}>
      <AlertDialogContent className={compactAlert.content}>
        <AlertDialogHeader className={compactAlert.header}>
          <AlertDialogTitle className={compactAlert.title}>{t("settings.securityConfirm.unsandboxedShell.title")}</AlertDialogTitle>
          <AlertDialogDescription className="text-ui">{t("settings.securityConfirm.unsandboxedShell.description")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={compactAlert.footer}>
          <AlertDialogCancel className={compactAlert.cancel}>{t("settings.securityConfirm.unsandboxedShell.cancel")}</AlertDialogCancel>
          <AlertDialogAction className={compactAlert.destructive} onClick={() => state.commit(enabledField, true)}>
            {t("settings.securityConfirm.unsandboxedShell.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>;
}

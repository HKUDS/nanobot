import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw } from "@/icons";
import {
  ReadOnlyRow, RestartStateBadge, SettingsGroup, SettingsRow, SettingsSectionTitle, StatusPill,
} from "@/components/settings/shared/SettingsControls";
import { activeRestartReasons } from "@/components/settings/restart-attribution";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { useToast } from "@/components/ui/toast";
import { ToggleButton } from "@/components/ui/toggle-button";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { copyTextToClipboard } from "@/lib/clipboard";
import { getRuntimeHost, isNativeRuntime } from "@/lib/runtime";
import type { NanobotFeatureInfo, SettingsPayload } from "@/lib/types";
import type { RuntimeConfigController } from "./RuntimeConfigSettings";
import { SystemSettingsScope, useSettingsError } from "./SystemSettingsFeedback";
import { LANGFUSE_TRACING_FIELD } from "./runtime-config-fields";
import { getNanobotFeatureErrorOwner } from "./systemSettingsHelpers";

type RuntimeSettingsProps = {
  runtimeConfig: RuntimeConfigController;
  settings: SettingsPayload;
  onRestart?: () => void;
  isRestarting?: boolean;
  requiresRestartPending: boolean;
  sectionRestartPending?: boolean;
  langfuseFeature?: NanobotFeatureInfo;
  capabilitiesLoading: boolean;
  capabilityAction: string | null;
  capabilityError: string | null;
  onInstallCapability: (name: string) => void;
};

export function RuntimeSettings(props: RuntimeSettingsProps) {
  return (
    <SystemSettingsScope scope="runtime">
      <RuntimeSettingsInner {...props} />
    </SystemSettingsScope>
  );
}

type HostAction = "logs" | "diagnostics";

function RuntimeSettingsInner(props: RuntimeSettingsProps) {
  const { settings, runtimeConfig, onRestart, isRestarting, capabilityAction, capabilityError, onInstallCapability } = props;
  const { t } = useTranslation();
  const showToast = useToast();
  const surface = settings.surface ?? settings.runtime_surface;
  const capabilities = settings.runtime_capabilities;
  const native = isNativeRuntime(surface);
  const host = getRuntimeHost(surface, capabilities);
  const beginHostAction = useToastAttempt(`${surface}:${capabilities?.can_open_logs}:${capabilities?.can_export_diagnostics}`);
  const [hostBusy, setHostBusy] = useState<HostAction | null>(null);
  const engineState = isRestarting ? t("settings.values.restartingEngine", "Restarting")
    : settings.apply_state?.status === "pending" ? t("settings.values.pending", "Pending") : t("settings.values.ready", "Ready");
  const restartLabel = isRestarting
    ? native ? t("app.system.restartingEngine", "Restarting engine...") : t("app.system.restarting")
    : native ? t("app.system.restartEngine", "Restart engine") : t("app.system.restart");

  const installing = capabilityAction === "enable:langfuse";
  const requested = useRef(false);
  if (capabilityAction || !capabilityError) requested.current = installing;
  const install = useCallback(() => {
    requested.current = true;
    onInstallCapability("langfuse");
  }, [onInstallCapability]);
  const owner = getNanobotFeatureErrorOwner();
  const ownsError = owner === "langfuse" || (owner === null && requested.current);
  useSettingsError("runtime:langfuse:install", ownsError ? capabilityError : null, install);
  useSettingsError("runtime:observability", runtimeConfig.errors.observability);
  const configured = settings.observability?.configured;
  const restartReasons = activeRestartReasons(settings);
  const langfusePending = restartReasons.includes(LANGFUSE_TRACING_FIELD.path)
    || restartReasons.includes("feature:langfuse");
  const langfuse = props.capabilitiesLoading ? "loading"
    : props.langfuseFeature?.installed ? configured ? "configured" : "needs-setup"
    : installing ? "installing" : "install";

  const copyPath = async (path: string) => {
    const copied = await copyTextToClipboard(path);
    showToast?.({
      tone: copied ? "success" : "error",
      message: copied ? t("fileActions.copied", "Copied") : t("fileActions.failed", "Could not copy. Please try again."),
      dedupeKey: "settings:runtime:diagnostics:copy",
      action: copied ? undefined : { label: t("common.retry"), run: () => void copyPath(path) },
    });
  };
  const runHostAction = async (target: HostAction) => {
    const attempt = beginHostAction();
    const logs = target === "logs";
    const action = logs ? host.openLogs : host.exportDiagnostics;
    const dedupeKey = `settings:runtime:${target}`;
    if (!action) {
      attempt.show?.({
        tone: "error",
        message: t("settings.status.hostApiUnavailable", "These actions are only available in the desktop app."),
        dedupeKey,
      });
      return;
    }
    setHostBusy(target);
    try {
      const result = await action();
      if (!attempt.current()) return;
      const path = logs ? "" : String(result ?? "").trim();
      attempt.show?.({
        tone: "success",
        message: logs ? t("settings.status.logsOpened", "Opened logs folder.")
          : t("settings.status.diagnosticsExported", { path, defaultValue: "Diagnostics exported to {{path}}." }),
        action: path ? { label: t("settings.actions.copyPath", "Copy path"), run: () => void copyPath(path) } : undefined,
        dedupeKey,
      });
    } catch {
      attempt.show?.({
        tone: "error",
        message: logs ? t("settings.status.logsOpenFailed", "Could not open logs folder.")
          : t("settings.status.diagnosticsExportFailed", "Could not export diagnostics."),
        action: { label: t("common.retry"), run: () => void runHostAction(target) },
        dedupeKey,
      });
    } finally {
      setHostBusy(null);
    }
  };
  const hostRow = (target: HostAction, title: string, idle: string, pending: string) => (
    <SettingsRow title={title}>
      <Button size="sm" variant="outline" className="rounded-full" disabled={hostBusy !== null}
        onClick={() => void runHostAction(target)}>
        {hostBusy === target ? pending : idle}
      </Button>
    </SettingsRow>
  );
  return (
    <div className="settings-stack">
      {native && (
        <section>
          <SettingsSectionTitle>{t("settings.sections.nativeHost", "Native host")}</SettingsSectionTitle>
          <SettingsGroup>
            <ReadOnlyRow title={t("settings.rows.engine", "Engine")} value={engineState} />
            {capabilities?.can_open_logs && hostRow("logs", t("settings.rows.logs", "Logs"),
              t("settings.actions.open", "Open"), t("settings.actions.opening", "Opening..."))}
            {capabilities?.can_export_diagnostics && hostRow("diagnostics", t("settings.rows.diagnostics", "Diagnostics"),
              t("settings.actions.export", "Export"), t("settings.actions.exporting", "Exporting..."))}
          </SettingsGroup>
        </section>
      )}
      <section>
        <SettingsSectionTitle>{t("settings.observability.title", "Observability")}</SettingsSectionTitle>
        <SettingsGroup>
          <SettingsRow
            targetId="runtime-agents.defaults.langfuse_enabled"
            title="Langfuse"
            requiresRestart={LANGFUSE_TRACING_FIELD.requiresRestart}
            pendingRestart={langfusePending}
            description={configured ? t("settings.observability.configured")
              : t("settings.observability.environment", "Set LANGFUSE_SECRET_KEY and LANGFUSE_PUBLIC_KEY, then restart nanobot.")}
          >
            <BlurMorph contentKey={langfuse} inline>
              {langfuse === "loading" ? (
                <LoadingRing className="h-4 w-4 text-muted-foreground" />
              ) : langfuse === "configured" || langfuse === "needs-setup" ? (
                <StatusPill tone={configured ? "success" : "neutral"}>
                  {configured ? t("settings.values.configured") : t("settings.values.needsSetup", "Needs setup")}
                </StatusPill>
              ) : (
                <Button size="sm" variant="outline" disabled={installing} onClick={install} className="rounded-full">
                  {installing && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
                  {installing ? t("settings.capabilities.installing", "Installing required packages…") : t("settings.observability.install")}
                </Button>
              )}
            </BlurMorph>
            <span className="ms-3 inline-flex">
              <ToggleButton
                id="runtime-agents.defaults.langfuse_enabled"
                label={t("settings.observability.allow")}
                checked={runtimeConfig.value(LANGFUSE_TRACING_FIELD.path) === true}
                disabled={!settings.runtime_config || isRestarting || runtimeConfig.saving === LANGFUSE_TRACING_FIELD.group}
                onChange={enabled => runtimeConfig.change(LANGFUSE_TRACING_FIELD, enabled)}
              />
            </span>
          </SettingsRow>
        </SettingsGroup>
      </section>
      <section>
        {props.sectionRestartPending ? (
          <div className="settings-section-heading mb-5">
            <SettingsSectionTitle>{t("settings.sections.system")}</SettingsSectionTitle>
            <RestartStateBadge state="pending" />
          </div>
        ) : (
          <SettingsSectionTitle>{t("settings.sections.system")}</SettingsSectionTitle>
        )}
        <SettingsGroup>
          {!native && (
            <ReadOnlyRow targetId="runtime:gateway" title={t("settings.rows.gateway", "Gateway")}
              value={`${settings.runtime.gateway_host}:${settings.runtime.gateway_port}`} />
          )}
          <ReadOnlyRow targetId="runtime:config-path" title={t("settings.rows.configPath")} value={settings.runtime.config_path} />
          {!settings.runtime_config && <>
            <ReadOnlyRow title={t("settings.rows.workspacePath", "Default workspace")} value={settings.runtime.workspace_path} />
            <ReadOnlyRow title={t("settings.rows.timezone", "Timezone")} value={settings.agent.timezone} />
          </>}
          {onRestart && (
            <SettingsRow title={t("settings.rows.restart")}
              description={props.requiresRestartPending ? t("settings.status.savedRestartApply", "Changes take effect after restart") : undefined}>
              <Button size="sm" variant="outline" onClick={onRestart} disabled={isRestarting} className="rounded-full">
                {isRestarting ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" /> : <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden />}
                {restartLabel}
              </Button>
            </SettingsRow>
          )}
        </SettingsGroup>
      </section>
    </div>
  );
}

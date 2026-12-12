import { useId } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Check, ExternalLink, RefreshCw } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { SettingsGroup, SettingsRow } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import { HoverHint } from "@/components/ui/tooltip";
import { hasInteractiveUpdateDialog, type ReleaseStatus, type UpdateChannel, type UpdateMethod } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { VersionResult } from "@/providers/VersionCheckProvider";

export type VersionInfoProps = {
  currentVersion?: string;
  currentCommit?: string | null;
  onRequestUpdate?: () => void;
  hasPendingUpdate?: boolean;
  installationMethod?: UpdateMethod | null;
};
export type VersionCheckState = VersionResult;

export function VersionCheckRowView({
  currentVersion, currentCommit, checking, result, onCheck,
  onRequestUpdate, hasPendingUpdate, installationMethod,
  releaseStatus, canChangeChannel, changingChannel, channelError, onChangeChannel,
}: VersionInfoProps & {
  checking: boolean;
  result: VersionCheckState;
  onCheck: () => void;
  releaseStatus?: ReleaseStatus | null;
  canChangeChannel?: boolean;
  changingChannel?: boolean;
  channelError?: string;
  onChangeChannel?: (channel: UpdateChannel) => Promise<void>;
}) {
  const { t } = useTranslation();
  const previewHelp = useId();
  const previewToggle = useId();
  const available = result?.type === "update" ? result : null;
  const externalOnly = !hasInteractiveUpdateDialog(installationMethod);
  const canOpenDialog = Boolean(onRequestUpdate) && !externalOnly;
  const softPillButton = "h-8 whitespace-nowrap rounded-full bg-foreground/[0.06] px-3.5 text-[13px] font-medium text-foreground shadow-none transition-colors hover:bg-foreground/[0.11] dark:bg-foreground/[0.09] dark:hover:bg-foreground/[0.15]";
  const checkLabel = result?.type === "error" ? t("common.retry") : result ? t("updates.checkAgain") : t("settings.about.checkForUpdates");
  const previewHint = canChangeChannel ? t("updates.channel.hint") : `${t("updates.channel.hint")} ${t("updates.blocked.permission")}`;
  const refreshIconButton = <HoverHint content={checkLabel}>
    <Button size="icon" variant="ghost" aria-label={checkLabel} onClick={onCheck} disabled={changingChannel}
      className="touch-target-48 h-8 w-8 rounded-full text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground">
      <RefreshCw className={cn("h-3.5 w-3.5", checking && "animate-spin motion-reduce:animate-none")} aria-hidden />
    </Button>
  </HoverHint>;
  const statusKey = checking
    ? "checking"
    : hasPendingUpdate && onRequestUpdate
      ? "pending-update"
      : available
        ? `update:${available.latestVersion}:${externalOnly ? "ext" : canOpenDialog ? "dialog" : "guide"}`
        : result
          ? `${result.type}:${result.type === "release-status" ? result.state : result.type === "error" ? result.message : ""}`
          : "idle";

  return (
    <SettingsGroup>
      <SettingsRow targetId="about:version" title={<>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 leading-5">
          <span className="shrink-0">{t("settings.about.version")}</span>
          <span className="inline-flex flex-wrap items-center gap-x-1.5 text-[13px] font-normal leading-5 tabular-nums text-muted-foreground">
            <span className="min-w-0 break-all">
              {currentVersion ? `v${currentVersion}` : "nanobot"}
              {currentCommit && <>
                <span aria-hidden> (</span>
                <a href={`https://github.com/HKUDS/nanobot/commit/${currentCommit}`} target="_blank" rel="noopener noreferrer" title={currentCommit}
                  className="font-mono hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {currentCommit.slice(0, 7)}
                </a>
                <span aria-hidden>)</span>
              </>}
            </span>
            {available && !checking && <span className="min-w-0 break-all text-foreground" role="status">
              <span className="text-muted-foreground" aria-hidden>→ </span><span className="sr-only">{t("settings.about.updateNotice")} </span>
              <span>v{available.latestVersion}</span>
            </span>}
          </span>
        </div>
        {!checking && available && releaseStatus?.state === "withdrawn" &&
          <p role="alert" className="mt-1 text-[12px] font-normal leading-5 text-destructive">{t("updates.channel.withdrawn")}</p>}
        {installationMethod === "application" &&
          <p className="mt-1 text-[12px] font-normal leading-5 text-muted-foreground">{t("updates.guide.reasons.application")}</p>}
        {available && !checking && !onRequestUpdate && !externalOnly &&
          <p className="mt-1 text-[12px] font-normal leading-5 text-muted-foreground">{t("settings.about.updateInstructions")}</p>}
      </>}>
        <BlurMorph contentKey={statusKey} inline className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
          {(checking || (result && !available)) && <span role="status" aria-atomic="true" className={`inline-flex min-w-0 items-center text-[13px] leading-5 [overflow-wrap:anywhere] ${result?.type === "error" && !checking ? "text-destructive" : "text-muted-foreground"}`}>
            {checking ? <span className="inline-flex items-center gap-1.5 leading-none">
              <LoadingRing className="h-3.5 w-3.5 shrink-0" />
              <span className="leading-5">{t("settings.about.checking")}</span>
            </span> : result?.type === "up-to-date" ? <span className="inline-flex items-center gap-1 leading-none">
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span className="leading-5">{t("settings.about.upToDate")}</span>
            </span> : result?.type === "release-status" ? t(`updates.channel.${result.state}`)
              : result?.type === "error" ? result.message : null}
          </span>}
          {hasPendingUpdate && onRequestUpdate ? (
            <Button size="sm" variant="ghost" className={softPillButton} onClick={onRequestUpdate}>{t("settings.about.viewUpdateDetails")}</Button>
          ) : checking ? null : available ? <>
            {(available.releaseUrl || available.pypiUrl) && (
              <a href={available.releaseUrl || available.pypiUrl} target="_blank" rel="noopener noreferrer"
                className="group inline-flex h-8 items-center gap-1 rounded-full ps-3 pe-2.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                {available.releaseUrl ? t("updates.channel.releaseNotes") : "PyPI"}
                <ExternalLink className="h-3 w-3 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 motion-reduce:transition-none" aria-hidden />
              </a>
            )}
            {canOpenDialog ? (
              <Button size="sm" variant="ghost" className={softPillButton} onClick={onRequestUpdate} disabled={changingChannel}>
                {installationMethod && installationMethod !== "managed"
                  ? t("updates.guide.entry", { method: t(`updates.guide.methods.${installationMethod}`) })
                  : t("settings.about.updateNow")}
              </Button>
            ) : externalOnly ? refreshIconButton : (
              <Button size="sm" variant="ghost" className={softPillButton} asChild>
                <a href="https://github.com/HKUDS/nanobot#-install" target="_blank" rel="noopener noreferrer" className="group">
                  {t("settings.about.installationGuide")}<ExternalLink className="ms-1.5 h-3 w-3 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 motion-reduce:transition-none" aria-hidden />
                </a>
              </Button>
            )}
          </> : result?.type === "up-to-date" ? refreshIconButton : (
            <Button size="sm" variant="ghost" className={softPillButton} onClick={onCheck} disabled={changingChannel}>{checkLabel}</Button>
          )}
        </BlurMorph>
      </SettingsRow>
      {releaseStatus && onChangeChannel && <div>
        <SettingsRow targetId="about:preview-channel" title={<>
          <HoverHint content={previewHint}>
            <label htmlFor={previewToggle} className="cursor-pointer">{t("updates.channel.receivePreview")}</label>
          </HoverHint>
          <span id={previewHelp} className="sr-only">{previewHint}</span>
        </>}>
          <ToggleButton id={previewToggle} checked={releaseStatus.channel === "preview"}
            onChange={enabled => { void onChangeChannel(enabled ? "preview" : "stable"); }}
            disabled={!canChangeChannel || changingChannel || checking}
            label={t("updates.channel.receivePreview")} aria-describedby={previewHelp} />
        </SettingsRow>
        <AnimatedPresencePanel open={Boolean(changingChannel || channelError)}>
          <p role="status" className={`settings-list-inset pb-3 text-[12px] leading-5 ${channelError ? "text-destructive" : "text-muted-foreground"}`}>
            {changingChannel ? t("updates.channel.saving") : channelError}
          </p>
        </AnimatedPresencePanel>
      </div>}
    </SettingsGroup>
  );
}

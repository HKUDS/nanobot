import { useId } from "react";
import { Check, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { SettingsGroup, SettingsRow } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import { HoverHint } from "@/components/ui/tooltip";
import { hasInteractiveUpdateDialog, type ReleaseStatus, type UpdateChannel, type UpdateMethod } from "@/lib/api";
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
  const softPillButton = "h-8 whitespace-nowrap rounded-full bg-foreground/[0.06] px-3 text-[13px] font-medium text-foreground shadow-none transition-colors hover:bg-foreground/[0.11] dark:bg-foreground/[0.09] dark:hover:bg-foreground/[0.15]";
  const checkLabel = result?.type === "error"
    ? t("common.retry")
    : result
      ? t("updates.checkAgain")
      : t("settings.about.checkForUpdates");
  const previewHint = !canChangeChannel
    ? `${t("updates.channel.hint")} ${t("updates.blocked.permission")}`
    : t("updates.channel.hint");

  return (
    <SettingsGroup>
      <SettingsRow title={<>
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <span className="shrink-0">{t("settings.about.version")}</span>
          <span className="inline-flex flex-wrap items-baseline gap-x-1.5 text-[13px] font-normal leading-5 tabular-nums text-muted-foreground">
            <span className="min-w-0 break-all">
              {currentVersion ? `v${currentVersion}` : "nanobot"}
              {currentCommit && <>
                <span aria-hidden> (</span>
                <a href={`https://github.com/HKUDS/nanobot/commit/${currentCommit}`}
                  target="_blank" rel="noopener noreferrer" title={currentCommit}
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
        {available && !checking && !onRequestUpdate && !externalOnly &&
          <p className="mt-1 text-[12px] font-normal leading-5 text-muted-foreground">{t("settings.about.updateInstructions")}</p>}
      </>}>
        <div className="settings-version-actions flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
          {(checking || (result && !available)) && <span role="status" aria-atomic="true" className={`min-w-0 text-[13px] leading-5 [overflow-wrap:anywhere] ${result?.type === "error" && !checking ? "text-destructive" : "text-muted-foreground"}`}>
            {checking ? <span className="inline-flex items-center gap-1.5">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
              {t("settings.about.checking")}
            </span> : result?.type === "up-to-date" ? <span className="inline-flex items-center gap-1">
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />{t("settings.about.upToDate")}
            </span> : result?.type === "release-status" ? t(`updates.channel.${result.state}`)
              : result?.type === "error" ? result.message : null}
          </span>}
          {hasPendingUpdate && onRequestUpdate ? (
            <Button size="sm" variant="ghost" className={softPillButton} onClick={onRequestUpdate}>
              {t("settings.about.viewUpdateDetails")}
            </Button>
          ) : checking ? null : available ? <>
            {available.releaseUrl || available.pypiUrl ? (
              <a href={available.releaseUrl || available.pypiUrl} target="_blank" rel="noopener noreferrer"
                className="inline-flex h-8 items-center gap-1 rounded-full px-2 text-[13px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                {available.releaseUrl ? t("updates.channel.releaseNotes") : "PyPI"}
                <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
              </a>
            ) : null}
            {canOpenDialog ? (
              <Button size="sm" variant="ghost" className={softPillButton} onClick={onRequestUpdate} disabled={changingChannel}>
                {installationMethod && installationMethod !== "managed"
                  ? t("updates.guide.entry", { method: t(`updates.guide.methods.${installationMethod}`) })
                  : t("settings.about.updateNow")}
              </Button>
            ) : externalOnly ? (
              <HoverHint content={checkLabel}>
                <Button size="icon" variant="ghost" aria-label={checkLabel}
                  className="h-8 w-8 rounded-full text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
                  onClick={onCheck} disabled={changingChannel}>
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                </Button>
              </HoverHint>
            ) : (
              <Button size="sm" variant="ghost" className={softPillButton} asChild>
                <a href="https://github.com/HKUDS/nanobot#-install" target="_blank" rel="noopener noreferrer">
                  {t("settings.about.installationGuide")}<ExternalLink className="ms-1.5 h-3 w-3 shrink-0" aria-hidden />
                </a>
              </Button>
            )}
          </> : result?.type === "up-to-date" ? (
            <HoverHint content={checkLabel}>
              <Button size="icon" variant="ghost" aria-label={checkLabel}
                className="h-8 w-8 rounded-full text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
                onClick={onCheck} disabled={changingChannel}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden />
              </Button>
            </HoverHint>
          ) : (
            <Button size="sm" variant="ghost" className={softPillButton} onClick={onCheck} disabled={changingChannel}>
              {checkLabel}
            </Button>
          )}
        </div>
      </SettingsRow>
      {releaseStatus && onChangeChannel && <div>
        <SettingsRow title={<>
          <HoverHint content={previewHint}>
            <label htmlFor={previewToggle} className="cursor-pointer">
              {t("updates.channel.receivePreview")}
            </label>
          </HoverHint>
          <span id={previewHelp} className="sr-only">{previewHint}</span>
        </>}>
          <ToggleButton id={previewToggle} checked={releaseStatus.channel === "preview"}
            onChange={enabled => { void onChangeChannel(enabled ? "preview" : "stable"); }}
            disabled={!canChangeChannel || changingChannel || checking}
            label={t("updates.channel.receivePreview")} aria-describedby={previewHelp} />
        </SettingsRow>
        {(changingChannel || channelError) && (
          <p role="status" className={`settings-list-inset pb-3 text-[12px] leading-5 ${channelError ? "text-destructive" : "text-muted-foreground"}`}>
            {changingChannel ? t("updates.channel.saving") : channelError}
          </p>
        )}
      </div>}
    </SettingsGroup>
  );
}

import { ClearSearch, SearchSummary } from "@/components/ui/search";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { RotateCcw, ShieldCheck, X } from "@/icons";
import { useTranslation } from "react-i18next";
import { Scrollbar } from "@/components/ui/scrollbar";

import { useChannelPairing } from "@/components/pairing/ChannelPairing";
import { CatalogAnimatedBody, CatalogControls, CatalogToggle, CatalogToolbar } from "@/components/settings/shared/CatalogToolbar";
import { CatalogSkeleton } from "@/components/settings/shared/CatalogSkeleton";
import type { ChannelFeatureAction } from "@/channel-plugins/types";
import { ChannelCatalogRow } from "@/components/settings/channels/ChannelCatalogRow";
import { localizedChannelDisplayName } from "@/components/settings/channels/ChannelIdentity";
import { ChannelHelpMenu } from "@/components/settings/channels/ChannelHelpMenu";
import { ChannelSetupPanel } from "@/components/settings/channels/ChannelSetupPanel";
import { SettingsGroup } from "@/components/settings/shared/SettingsControls";
import { Button } from "@/components/ui/button";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import type { NanobotFeatureInfo, NanobotFeaturesPayload } from "@/lib/types";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";

type ChannelFilter = "all" | "enabled";

export function ChannelsSettings({
  token, nanobotFeatures, loading, actionKey, chatAppsDocsUrl, showBrandLogos, query, searchPending,
  error, restartReasons, onAction, onFeaturesUpdate, onDismissStatus,
  onRestart, isRestarting, onConfigureMcp, onBeforeCloseChange,
}: {
  token: string;
  nanobotFeatures: NanobotFeaturesPayload | null;
  loading: boolean;
  actionKey: string | null;
  chatAppsDocsUrl?: string;
  showBrandLogos: boolean;
  query: string;
  searchPending?: boolean;
  error: string | null;
  restartReasons: string[];
  onAction: ChannelFeatureAction;
  onFeaturesUpdate: (payload: NanobotFeaturesPayload) => void;
  onDismissStatus: () => void;
  onConfigureMcp?: (name: string) => void;
  onBeforeCloseChange?: (handler: (() => Promise<boolean>) | null) => void;
  onRestart?: () => void;
  isRestarting?: boolean;
}) {
  const { t } = useTranslation();
  const { snoozedPendingCount: snoozedPairingCount, reopenPairing: openPairing } = useChannelPairing();
  const [selectedChannelName, setSelectedChannelName] = useState<string | null>(null);
  const [filter, setFilter] = useState<ChannelFilter>("enabled");
  const [connectRequestId, setConnectRequestId] = useState(0);
  const filterInitializedRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const beforeCloseRef = useRef<(() => Promise<boolean>) | null>(null);
  const closePendingRef = useRef(false);
  const channels = (nanobotFeatures?.features ?? [])
    .filter((feature) => feature.type === "channel" && feature.settings_visible !== false)
    .sort((left, right) => Number(!left.ready) - Number(!right.ready)
      || localizedChannelDisplayName(left, t).localeCompare(localizedChannelDisplayName(right, t)));
  const hasEnabledConfigurableChannels = channels.some((feature) =>
    feature.enabled && !feature.capabilities?.includes("always_enabled"));
  useLayoutEffect(() => {
    if (!nanobotFeatures || filterInitializedRef.current) return;
    filterInitializedRef.current = true;
    setFilter(hasEnabledConfigurableChannels ? "enabled" : "all");
  }, [hasEnabledConfigurableChannels, nanobotFeatures]);
  const trimmedQuery = query.trim().toLocaleLowerCase();
  const matchingChannels = channels.filter((feature) =>
    !trimmedQuery
    || `${feature.name} ${localizedChannelDisplayName(feature, t)}`.toLocaleLowerCase()
      .includes(trimmedQuery));
  const visibleChannels = filter === "all"
    ? matchingChannels
    : matchingChannels.filter((feature) => feature.enabled);
  const hiddenDisabledMatches = filter === "enabled" && trimmedQuery
    ? matchingChannels.length - visibleChannels.length
    : 0;
  const needsDependencyInstall = (feature: NanobotFeatureInfo) =>
    !feature.installed || restartReasons.includes(`feature:${feature.name}`);
  const hasPendingInstallRestart = channels.some((feature) => restartReasons.includes(`feature:${feature.name}`));
  const hasPendingChannelRestart = hasPendingInstallRestart
    || channels.some((feature) => restartReasons.includes(`channel:${feature.name}`));
  const channelGroups = filter === "enabled"
    ? [{ key: "enabled", label: null, channels: visibleChannels }]
    : [
        {
          key: "builtin",
          label: t("settings.channels.noInstallNeeded"),
          channels: visibleChannels.filter((feature) => !needsDependencyInstall(feature)),
        },
        {
          key: "dependencies",
          label: t("settings.channels.installNeeded"),
          channels: visibleChannels.filter((feature) => needsDependencyInstall(feature)),
        },
      ].filter((group) => group.channels.length);
  const selectedChannel = channels.find((feature) => feature.name === selectedChannelName);
  useEffect(() => {
    if (selectedChannelName && restartReasons.includes(`feature:${selectedChannelName}`)) {
      setSelectedChannelName(null);
    }
  }, [restartReasons, selectedChannelName]);
  const requestChannelClose = useCallback(() => {
    if (closePendingRef.current) return;
    const beforeClose = beforeCloseRef.current;
    if (!beforeClose) {
      setSelectedChannelName(null);
      return;
    }
    closePendingRef.current = true;
    void beforeClose().then((canClose) => {
      if (canClose) setSelectedChannelName(null);
    }).finally(() => {
      closePendingRef.current = false;
    });
  }, []);
  const setBeforeChannelClose = useCallback(
    (handler: (() => Promise<boolean>) | null) => {
      beforeCloseRef.current = handler;
      onBeforeCloseChange?.(handler);
    },
    [onBeforeCloseChange],
  );

  return (
    <div className="catalog-section">
      <SearchSummary query={query} pending={searchPending || loading || !!error} count={visibleChannels.length} />
      <CatalogToolbar>
        <CatalogControls>
          <CatalogToggle label={t("settings.channels.enabledOnly")} checked={filter === "enabled"}
            onChange={(enabled) => {
              filterInitializedRef.current = true;
              setFilter(enabled ? "enabled" : "all");
            }} />
          {snoozedPairingCount > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={openPairing}
              className="h-7 shrink-0 gap-1.5 rounded-full border-border/70 bg-background ps-2.5 pe-3 text-[12px] font-medium text-foreground"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden />
              <BlurMorph contentKey={snoozedPairingCount} inline>
                <span>{t("app.pairing.pendingBadge", { count: snoozedPairingCount, defaultValue: "Pending pairing ({{count}})" })}</span>
              </BlurMorph>
            </Button>
          ) : null}
        </CatalogControls>
      </CatalogToolbar>
      <LocalToastViewport surface="catalog">
        {error && !selectedChannel ? (
          <PersistentToast
            tone="error"
            message={error}
            secondaryAction={{ label: t("common.dismiss"), run: onDismissStatus }}
          />
        ) : null}
        {hasPendingChannelRestart && !selectedChannel ? (
          <PersistentToast
            statusId="channels-restart-status"
            tone={hasPendingInstallRestart ? "success" : "info"}
            icon={RotateCcw}
            iconClassName="text-orange-600 dark:text-orange-400"
            message={hasPendingInstallRestart
              ? t("settings.channels.restartAfterInstall", {
                  defaultValue: "Channel dependencies installed. Restart nanobot to continue setup.",
                })
              : t("settings.channels.restartRequired")}
            action={onRestart ? {
              label: isRestarting ? t("app.system.restarting") : t("app.system.restart"),
              disabled: isRestarting,
              run: onRestart,
            } : undefined}
          />
        ) : null}
      </LocalToastViewport>
      <CatalogAnimatedBody className="space-y-5">
        {loading && !nanobotFeatures ? (
          <SettingsGroup>
            <CatalogSkeleton label={t("settings.channels.loading")} layout="channels" />
          </SettingsGroup>
        ) : visibleChannels.length ? (
          <>
          {channelGroups.map((group) => (
          <section
            key={group.key}
            aria-labelledby={group.label ? `channel-group-${group.key}` : undefined}
            aria-label={group.label ? undefined : t("settings.channels.filterEnabled")}
            className={group.label ? "space-y-2" : undefined}
          >
            {group.label ? (
              <h2 id={`channel-group-${group.key}`} className="px-4 text-[12px] font-medium text-muted-foreground">{group.label}</h2>
            ) : null}
            <SettingsGroup>
            <div className="grid grid-cols-1 gap-x-4 gap-y-1 min-[640px]:grid-cols-2">
            {group.channels.map((feature) => (
              <ChannelCatalogRow searchQuery={query} key={feature.name} feature={feature} showBrandLogos={showBrandLogos}
                actionKey={actionKey} onAction={onAction}
                installationPending={restartReasons.includes(`feature:${feature.name}`)}
                channelPending={restartReasons.includes(`channel:${feature.name}`)}
                onRestart={onRestart} isRestarting={isRestarting}
                onSelect={(trigger, connect = false) => {
                  triggerRef.current = trigger;
                  beforeCloseRef.current = null;
                  setConnectRequestId(connect ? 1 : 0);
                  setSelectedChannelName(feature.name);
                }} />
            ))}
            </div>
            </SettingsGroup>
          </section>
          ))}
          {hiddenDisabledMatches > 0 ? (
            <div className="px-3 pt-1 text-center text-[12px] text-muted-foreground">
              <p>
                {t("settings.channels.disabledMatchesHidden", {
                  count: hiddenDisabledMatches,
                  defaultValue: "{{count}} disabled matching channels are hidden.",
                })}
              </p>
              <ClearSearch
                label={t("settings.channels.showAllMatching", {
                  count: matchingChannels.length,
                  defaultValue: "Show all matching ({{count}})",
                })}
                onClick={() => {
                  filterInitializedRef.current = true;
                  setFilter("all");
                }}
              />
            </div>
          ) : null}
          </>
        ) : !error ? (
          <div className="px-3 py-12 text-center text-sm text-muted-foreground">
            <p>
              {hiddenDisabledMatches > 0
                ? t("settings.channels.disabledMatchesHidden", {
                  count: hiddenDisabledMatches,
                  defaultValue: "{{count}} disabled matching channels are hidden.",
                })
                : t(channels.length ? "settings.channels.noResults" : "settings.channels.empty")}
            </p>
            {hiddenDisabledMatches > 0 ? (
              <ClearSearch
                label={t("settings.channels.showAllMatching", {
                  count: matchingChannels.length,
                  defaultValue: "Show all matching ({{count}})",
                })}
                onClick={() => {
                  filterInitializedRef.current = true;
                  setFilter("all");
                }}
              />
            ) : !query && filter === "enabled" && channels.length > 0 ? (
              <ClearSearch
                label={t("common.clearFilter")}
                onClick={() => {
                  filterInitializedRef.current = true;
                  setFilter("all");
                }}
              />
            ) : null}
          </div>
        ) : null}
      </CatalogAnimatedBody>
      <Dialog open={Boolean(selectedChannel)} onOpenChange={(open) => { if (!open) requestChannelClose(); }}>
        <DialogContent ref={dialogRef} showCloseButton={false} aria-describedby={undefined} className="max-h-[85dvh] w-[min(calc(100vw-2rem),40rem)] max-w-none overflow-hidden p-0 outline-none"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            dialogRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            triggerRef.current?.focus({ preventScroll: true });
          }}>
          <DialogTitle className="sr-only">{t("settings.nav.channels")}</DialogTitle>
          <div className="max-h-[85dvh] min-h-0 overflow-y-auto overscroll-contain">
            <Scrollbar />
            <div className="relative">
              <div className="absolute end-6 top-6 z-10 flex h-10 items-center gap-1">
                {selectedChannel ? <ChannelHelpMenu feature={selectedChannel} chatAppsDocsUrl={chatAppsDocsUrl} /> : null}
                <DialogClose className="grid h-8 w-8 place-items-center rounded-full text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
                  <X className="h-4 w-4" aria-hidden />
                  <span className="sr-only">{t("common.close")}</span>
                </DialogClose>
              </div>
              <LocalToastViewport surface="catalog">
                {error ? (
                  <PersistentToast
                    tone="error"
                    message={error}
                    secondaryAction={{ label: t("common.dismiss"), run: onDismissStatus }}
                  />
                ) : null}
              </LocalToastViewport>
              {selectedChannel ? <ChannelSetupPanel token={token} feature={selectedChannel} actionKey={actionKey}
                showBrandLogos={showBrandLogos}
                onAction={onAction} onFeaturesUpdate={onFeaturesUpdate} connectRequestId={connectRequestId}
                onConfigureMcp={onConfigureMcp}
                onBeforeCloseChange={setBeforeChannelClose} /> : null}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

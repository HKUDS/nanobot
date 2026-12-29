import { ClearSearch, SearchSummary } from "@/components/ui/search";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { RotateCcw, ShieldCheck } from "@/icons";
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
import { Dialog, DialogCloseButton, DialogContent, DialogTitle } from "@/components/ui/dialog";
export function ChannelsSettings({
  token, nanobotFeatures, loading, actionKey, chatAppsDocsUrl, query, searchPending, error, restartReasons,
  onAction, onFeaturesUpdate, onDismissStatus, onRestart, isRestarting, onConfigureMcp, onBeforeCloseChange,
}: {
  token: string; nanobotFeatures: NanobotFeaturesPayload | null; loading: boolean; actionKey: string | null;
  chatAppsDocsUrl?: string; query: string; searchPending?: boolean; error: string | null; restartReasons: string[];
  onAction: ChannelFeatureAction; onFeaturesUpdate: (payload: NanobotFeaturesPayload) => void;
  onDismissStatus: () => void; onConfigureMcp?: (name: string) => void;
  onBeforeCloseChange?: (handler: (() => Promise<boolean>) | null) => void; onRestart?: () => void;
  isRestarting?: boolean;
}) {
  const { t } = useTranslation();
  const ct = (k: string, defaultValue?: string, values?: Record<string, unknown>) =>
    t(`settings.channels.${k}`, defaultValue === undefined ? values : { defaultValue, ...values });
  const { snoozedPendingCount: snoozedPairingCount, reopenPairing: openPairing } = useChannelPairing();
  const [selectedChannelName, setSelectedChannelName] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "enabled">("enabled");
  const [connectRequestId, setConnectRequestId] = useState(0);
  const filterInitializedRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const beforeCloseRef = useRef<(() => Promise<boolean>) | null>(null);
  const closePendingRef = useRef(false);
  const channels = (nanobotFeatures?.features ?? [])
    .filter(f => f.type === "channel" && f.settings_visible !== false)
    .sort((a, b) => Number(!a.ready) - Number(!b.ready) || localizedChannelDisplayName(a, t).localeCompare(localizedChannelDisplayName(b, t)));
  const hasEnabledConfigurable = channels.some(f => f.enabled && !f.capabilities?.includes("always_enabled"));
  useLayoutEffect(() => {
    if (!nanobotFeatures || filterInitializedRef.current) return;
    filterInitializedRef.current = true;
    setFilter(hasEnabledConfigurable ? "enabled" : "all");
  }, [hasEnabledConfigurable, nanobotFeatures]);
  const trimmedQuery = query.trim().toLocaleLowerCase();
  const matchingChannels = channels.filter(f => !trimmedQuery || `${f.name} ${localizedChannelDisplayName(f, t)}`.toLocaleLowerCase().includes(trimmedQuery));
  const visibleChannels = filter === "all" ? matchingChannels : matchingChannels.filter(f => f.enabled);
  const hiddenDisabledMatches = filter === "enabled" && trimmedQuery ? matchingChannels.length - visibleChannels.length : 0;
  const pendingInstall = (f: NanobotFeatureInfo) => restartReasons.includes(`feature:${f.name}`);
  const pendingRestart = (f: NanobotFeatureInfo) => restartReasons.includes(`channel:${f.name}`);
  const hasPendingInstallRestart = channels.some(pendingInstall);
  const hasPendingChannelRestart = hasPendingInstallRestart || channels.some(pendingRestart);
  const builtin: NanobotFeatureInfo[] = [], dependencies: NanobotFeatureInfo[] = [];
  if (filter === "all") for (const f of visibleChannels) (f.installed && !pendingInstall(f) ? builtin : dependencies).push(f);
  const channelGroups = filter === "enabled"
    ? [{ key: "enabled", label: null, channels: visibleChannels }]
    : [{ key: "builtin", label: ct("noInstallNeeded"), channels: builtin }, { key: "dependencies", label: ct("installNeeded"), channels: dependencies }]
      .filter(g => g.channels.length);
  const selectedChannel = channels.find(f => f.name === selectedChannelName);
  useEffect(() => {
    if (selectedChannelName && restartReasons.includes(`feature:${selectedChannelName}`)) setSelectedChannelName(null);
  }, [restartReasons, selectedChannelName]);
  const requestChannelClose = useCallback(() => {
    if (closePendingRef.current) return;
    const beforeClose = beforeCloseRef.current;
    if (!beforeClose) return setSelectedChannelName(null);
    closePendingRef.current = true;
    void beforeClose().then(ok => { if (ok) setSelectedChannelName(null); }).finally(() => { closePendingRef.current = false; });
  }, []);
  const setBeforeChannelClose = useCallback((handler: (() => Promise<boolean>) | null) => {
    beforeCloseRef.current = handler; onBeforeCloseChange?.(handler);
  }, [onBeforeCloseChange]);
  const changeFilter = (enabled: boolean) => { filterInitializedRef.current = true; setFilter(enabled ? "enabled" : "all"); };
  const failure = error ? <PersistentToast tone="error" message={error} secondaryAction={{ label: t("common.dismiss"), run: onDismissStatus }} /> : null;
  const hiddenNotice = hiddenDisabledMatches > 0 && <>
    <p>{ct("disabledMatchesHidden", "{{count}} disabled matching channels are hidden.", { count: hiddenDisabledMatches })}</p>
    <ClearSearch label={ct("showAllMatching", "Show all matching ({{count}})", { count: matchingChannels.length })} onClick={() => changeFilter(false)} />
  </>;
  return <div className="catalog-section">
    <SearchSummary query={query} pending={searchPending || loading || !!error} count={visibleChannels.length} />
    <CatalogToolbar>
      <CatalogControls>
        <CatalogToggle label={ct("enabledOnly")} checked={filter === "enabled"} onChange={changeFilter} />
        {snoozedPairingCount > 0 ? <Button type="button" size="sm" variant="outline" onClick={openPairing}
          className="h-7 shrink-0 gap-1.5 rounded-full border-border/70 bg-background ps-2.5 pe-3 text-[12px] font-medium text-foreground">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden />
          <BlurMorph contentKey={snoozedPairingCount} inline>
            <span>{t("app.pairing.pendingBadge", { count: snoozedPairingCount, defaultValue: "Pending pairing ({{count}})" })}</span>
          </BlurMorph>
        </Button> : null}
      </CatalogControls>
    </CatalogToolbar>
    <LocalToastViewport surface="catalog">
      {!selectedChannel && failure}
      {hasPendingChannelRestart && !selectedChannel ? <PersistentToast statusId="channels-restart-status"
        tone={hasPendingInstallRestart ? "success" : "info"} icon={RotateCcw} iconClassName="text-orange-600 dark:text-orange-400"
        message={hasPendingInstallRestart
          ? ct("restartAfterInstall", "Channel dependencies installed. Restart nanobot to continue setup.") : ct("restartRequired")}
        action={onRestart ? { label: isRestarting ? t("app.system.restarting") : t("app.system.restart"), disabled: isRestarting, run: onRestart } : undefined} /> : null}
    </LocalToastViewport>
    <CatalogAnimatedBody className="space-y-5">
      {loading && !nanobotFeatures ? <SettingsGroup><CatalogSkeleton label={ct("loading")} layout="channels" /></SettingsGroup>
        : visibleChannels.length ? <>
          {channelGroups.map(group => <section key={group.key} aria-labelledby={group.label ? `channel-group-${group.key}` : undefined}
              aria-label={group.label ? undefined : ct("filterEnabled")} className={group.label ? "space-y-2" : undefined}>
              {group.label ? <h2 id={`channel-group-${group.key}`} className="px-4 text-[12px] font-medium text-muted-foreground">{group.label}</h2> : null}
              <SettingsGroup>
                <div className="grid grid-cols-1 gap-x-4 gap-y-1 min-[640px]:grid-cols-2">
                  {group.channels.map(feature => <ChannelCatalogRow searchQuery={query} key={feature.name} feature={feature} actionKey={actionKey}
                      onAction={onAction} installationPending={pendingInstall(feature)} channelPending={pendingRestart(feature)}
                      onRestart={onRestart} isRestarting={isRestarting}
                      onSelect={(trigger, connect = false) => {
                        triggerRef.current = trigger; beforeCloseRef.current = null;
                        setConnectRequestId(connect ? 1 : 0); setSelectedChannelName(feature.name);
                      }} />)}
                </div>
              </SettingsGroup>
            </section>)}
          {hiddenNotice && <div className="px-3 pt-1 text-center text-[12px] text-muted-foreground">{hiddenNotice}</div>}
        </> : !error ? <div className="px-3 py-12 text-center text-sm text-muted-foreground">
          {hiddenNotice || <>
            <p>{ct(channels.length ? "noResults" : "empty")}</p>
            {!query && filter === "enabled" && channels.length > 0 && <ClearSearch label={t("common.clearFilter")} onClick={() => changeFilter(false)} />}
          </>}
        </div> : null}
    </CatalogAnimatedBody>
    <Dialog open={Boolean(selectedChannel)} onOpenChange={open => { if (!open) requestChannelClose(); }}>
      <DialogContent ref={dialogRef} showCloseButton={false} aria-describedby={undefined}
        className="max-h-[85dvh] w-[min(calc(100vw-2rem),40rem)] max-w-none overflow-hidden p-0 outline-none"
        onOpenAutoFocus={e => { e.preventDefault(); dialogRef.current?.focus({ preventScroll: true }); }}
        onCloseAutoFocus={e => { e.preventDefault(); triggerRef.current?.focus({ preventScroll: true }); }}>
        <DialogTitle className="sr-only">{t("settings.nav.channels")}</DialogTitle>
        <div className="max-h-[85dvh] min-h-0 overflow-y-auto overscroll-contain">
          <Scrollbar />
          <div className="relative">
            <div className="absolute end-4 top-6 z-10 flex h-8 items-center gap-1">
              {selectedChannel ? <ChannelHelpMenu feature={selectedChannel} chatAppsDocsUrl={chatAppsDocsUrl} /> : null}
              <DialogCloseButton />
            </div>
            <LocalToastViewport surface="catalog">{failure}</LocalToastViewport>
            {selectedChannel ? <ChannelSetupPanel token={token} feature={selectedChannel} actionKey={actionKey}
              onAction={onAction} onFeaturesUpdate={onFeaturesUpdate} connectRequestId={connectRequestId}
              onConfigureMcp={onConfigureMcp} onBeforeCloseChange={setBeforeChannelClose} /> : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </div>;
}

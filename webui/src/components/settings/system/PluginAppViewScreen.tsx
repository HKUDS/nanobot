import { useCallback } from "react";
import { useTranslation } from "react-i18next";

import { ChevronLeft, PauseCircle, RotateCcw } from "@/icons";
import { PluginViewFrame, usePluginViewHost } from "@/components/plugins/PluginViewSurface";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { LocalToastViewport, ToastProvider, useToast } from "@/components/ui/toast";

export function PluginAppViewScreen(props: {
  plugin: string;
  viewId: string;
  theme: "light" | "dark";
  onBackToApps: () => void;
  onAuthorizationChanged?: () => void;
}) {
  return (
    <ToastProvider scopeKey={`plugin-view:${props.plugin}:${props.viewId}`}>
      <PluginAppViewScreenInner {...props} />
    </ToastProvider>
  );
}

function PluginAppViewScreenInner({
  plugin,
  viewId,
  theme,
  onBackToApps,
  onAuthorizationChanged,
}: {
  plugin: string;
  viewId: string;
  theme: "light" | "dark";
  onBackToApps: () => void;
  onAuthorizationChanged?: () => void;
}) {
  const { t } = useTranslation();
  const showToast = useToast();

  const handleLoadError = useCallback(
    (message: string) => {
      showToast?.({
        tone: "error",
        message,
        dedupeKey: `plugin-view:load:${plugin}:${viewId}`,
      });
    },
    [plugin, showToast, viewId],
  );

  const {
    iframeRef,
    loaded,
    loading,
    unavailable,
    revoking,
    handleFrameLoad,
    handleReload,
    revokePagesAuthorization,
  } = usePluginViewHost({
    plugin,
    viewId,
    theme,
    onAuthorizationChanged,
    onLoadError: handleLoadError,
    onBackendInvalidated: handleLoadError,
  });

  const handleRevoke = useCallback(async () => {
    try {
      const result = await revokePagesAuthorization();
      if (!result) return;
      showToast?.({
        tone: "success",
        message: t("settings.apps.pagesRevokedToast", { name: result.displayName }),
        dedupeKey: `plugin-view:revoked:${plugin}`,
      });
      onBackToApps();
    } catch (err: unknown) {
      const message = err instanceof Error && err.message ? err.message : t("settings.apps.loadFailed");
      showToast?.({
        tone: "error",
        message,
        dedupeKey: `plugin-view:revoke-error:${plugin}`,
      });
    }
  }, [onBackToApps, plugin, revokePagesAuthorization, showToast, t]);

  const headerTitle = loaded?.doc.view.title ?? viewId;
  const pluginDisplayName = loaded?.doc.display_name ?? plugin;

  return (
    <div
      data-testid="plugin-view-screen"
      className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-background"
    >
      <header
        data-testid="plugin-view-host-bar"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-settings-surface px-2.5 py-2 sm:px-4"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden sm:gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="plugin-view-back"
            onClick={onBackToApps}
            className="h-8 shrink-0 gap-1 rounded-full ps-2 pe-2.5 text-[12.5px] font-medium text-muted-foreground hover:text-foreground sm:pe-3"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
            <span>{t("settings.apps.backToApps")}</span>
          </Button>
          <div
            data-testid="plugin-view-identity"
            className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden border-s border-border/50 ps-2 sm:ps-2.5"
          >
            <h1 className="min-w-0 truncate text-[13px] font-semibold leading-5 text-foreground sm:text-[13.5px]">
              {headerTitle}
            </h1>
            <span className="hidden truncate text-[12px] text-muted-foreground md:inline">
              {pluginDisplayName}
            </span>
            <code className="hidden shrink-0 rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline-block">
              {plugin}
            </code>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="plugin-view-reload"
            aria-label={t("settings.apps.reloadPage")}
            title={t("settings.apps.reloadPage")}
            disabled={loading || revoking}
            onClick={handleReload}
            className="h-8 w-8 rounded-full text-muted-foreground hover:text-foreground"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="plugin-view-revoke"
            disabled={revoking}
            onClick={() => void handleRevoke()}
            className="h-8 rounded-full px-3 text-[12px] font-medium"
          >
            {revoking ? (
              <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
            ) : (
              <PauseCircle className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            )}
            <span>{t("settings.apps.revokePages")}</span>
          </Button>
        </div>
      </header>

      <LocalToastViewport surface="catalog" />

      <div
        data-testid="plugin-view-stage"
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      >
        <PluginViewFrame
          iframeRef={iframeRef}
          loaded={loaded}
          loading={loading}
          unavailable={unavailable}
          onFrameLoad={handleFrameLoad}
          unavailableMessage={t("settings.apps.pageUnavailable")}
          unavailableAction={(
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onBackToApps}
              className="h-8 rounded-full px-3.5 text-[12.5px] font-medium"
            >
              {t("settings.apps.backToApps")}
            </Button>
          )}
        />
      </div>
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ChevronLeft, PauseCircle, RotateCcw, TriangleAlert } from "@/icons";
import { useRemoteConnections } from "@/components/remote/remote-context";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { LocalToastViewport, ToastProvider, useToast } from "@/components/ui/toast";
import {
  authorizePluginWebuiViews,
  fetchPluginWebuiDocument,
  requestPluginWebuiBackend,
} from "@/lib/api";
import {
  PLUGIN_VIEW_CSP,
  buildIsolatedPluginSrcDoc,
  createPluginViewBridgeHost,
  createPluginViewNonce,
  type PluginViewBridgeHost,
} from "@/lib/plugin-view-bridge";
import type { PluginWebUIDocumentPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

interface LoadedViewState {
  instanceKey: string;
  nonce: string;
  doc: PluginWebUIDocumentPayload;
  srcDoc: string;
}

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
  const { t, i18n } = useTranslation();
  const { client, getToken, token } = useClient();
  const remote = useRemoteConnections();
  const showToast = useToast();
  const hostKey = remote?.activeHostId ?? "local";

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeRef = useRef<PluginViewBridgeHost | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [loaded, setLoaded] = useState<LoadedViewState | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const localeRef = useRef(i18n.language || "en");
  localeRef.current = i18n.language || "en";
  const onAuthChangedRef = useRef(onAuthorizationChanged);
  onAuthChangedRef.current = onAuthorizationChanged;

  const revokeActiveBridge = useCallback(() => {
    if (bridgeRef.current) {
      bridgeRef.current.revoke();
      bridgeRef.current = null;
    }
  }, []);

  useEffect(() => {
    revokeActiveBridge();
    setLoading(true);
    setUnavailable(false);
    setLoaded(null);

    let cancelled = false;
    const loadAbort = new AbortController();
    const nonce = createPluginViewNonce();
    const instanceKey = `${hostKey}:${plugin}:${viewId}:${reloadNonce}:${nonce}`;

    void fetchPluginWebuiDocument(getToken(), plugin, viewId, { signal: loadAbort.signal })
      .then((doc) => {
        if (cancelled) return;
        const srcDoc = buildIsolatedPluginSrcDoc({
          html: doc.html,
          nonce,
          context: {
            plugin: doc.plugin,
            view: doc.view.id,
            theme: themeRef.current,
            locale: localeRef.current,
          },
        });
        bridgeRef.current = createPluginViewBridgeHost({
          getCurrentWindow: () => iframeRef.current?.contentWindow ?? null,
          nonce,
          dispatchRequest: (method, requestParams, signal) =>
            requestPluginWebuiBackend(getToken(), {
              plugin: doc.plugin,
              viewId: doc.view.id,
              authorizationEpoch: doc.authorization_epoch,
              method,
              requestParams,
              signal,
            }),
        });
        setLoaded({ instanceKey, nonce, doc, srcDoc });
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled || loadAbort.signal.aborted) return;
        setLoading(false);
        setUnavailable(true);
        onAuthChangedRef.current?.();
        const message = err instanceof Error && err.message
          ? err.message
          : t("settings.apps.pageUnavailable");
        showToast?.({
          tone: "error",
          message,
          dedupeKey: `plugin-view:load:${plugin}:${viewId}`,
        });
      });

    return () => {
      cancelled = true;
      loadAbort.abort();
      revokeActiveBridge();
    };
  }, [
    client,
    getToken,
    hostKey,
    plugin,
    reloadNonce,
    revokeActiveBridge,
    showToast,
    t,
    token,
    viewId,
  ]);

  const handleFrameLoad = useCallback(() => {
    bridgeRef.current?.notifyFrameLoad();
  }, []);

  const handleReload = useCallback(() => {
    revokeActiveBridge();
    setReloadNonce((prev) => prev + 1);
  }, [revokeActiveBridge]);

  const handleRevoke = useCallback(async () => {
    if (revoking) return;
    setRevoking(true);
    revokeActiveBridge();
    try {
      const displayName = loaded?.doc.display_name ?? plugin;
      await authorizePluginWebuiViews(client, { plugin, enabled: false });
      onAuthorizationChanged?.();
      showToast?.({
        tone: "success",
        message: t("settings.apps.pagesRevokedToast", { name: displayName }),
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
    } finally {
      setRevoking(false);
    }
  }, [client, loaded, onAuthorizationChanged, onBackToApps, plugin, revokeActiveBridge, revoking, showToast, t]);

  const headerTitle = loaded?.doc.view.title ?? viewId;
  const pluginDisplayName = loaded?.doc.display_name ?? plugin;
  const iframeCspProps = useMemo(
    () => ({ csp: PLUGIN_VIEW_CSP }) as Record<string, string>,
    [],
  );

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
        {loading ? (
          <div className="grid flex-1 place-items-center p-6">
            <LoadingRing className="h-6 w-6 text-muted-foreground" />
          </div>
        ) : unavailable || !loaded ? (
          <div
            data-testid="plugin-view-unavailable"
            className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
          >
            <TriangleAlert className="h-6 w-6 text-muted-foreground" aria-hidden />
            <p className="text-[13.5px] leading-5 text-muted-foreground">
              {t("settings.apps.pageUnavailable")}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onBackToApps}
              className="h-8 rounded-full px-3.5 text-[12.5px] font-medium"
            >
              {t("settings.apps.backToApps")}
            </Button>
          </div>
        ) : (
          <iframe
            key={loaded.instanceKey}
            ref={iframeRef}
            data-testid="plugin-view-frame"
            title={`${loaded.doc.display_name}: ${loaded.doc.view.title}`}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            {...iframeCspProps}
            srcDoc={loaded.srcDoc}
            onLoad={handleFrameLoad}
            className="block h-full min-h-0 w-full flex-1 border-0 bg-background"
          />
        )}
      </div>
    </div>
  );
}

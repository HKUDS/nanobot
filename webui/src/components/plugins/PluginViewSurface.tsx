import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";

import { TriangleAlert } from "@/icons";
import { useRemoteConnections } from "@/components/remote/remote-context";
import { LoadingRing } from "@/components/ui/loading-ring";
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
import { cn } from "@/lib/utils";

export interface LoadedPluginViewState {
  instanceKey: string;
  nonce: string;
  doc: PluginWebUIDocumentPayload;
  srcDoc: string;
}

const AUTH_INVALIDATION_CODES = new Set([
  "authorization_stale",
  "view_not_authorized",
  "package_modified",
  "runtime_not_authorized",
  "plugin_not_found",
  "view_not_found",
  "fingerprint_mismatch",
]);

function isAuthorizationInvalidationError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const status = "status" in err ? (err as { status?: unknown }).status : undefined;
  if (status === 403) return true;
  const code = "code" in err ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && AUTH_INVALIDATION_CODES.has(code);
}

export function usePluginViewHost({
  plugin,
  viewId,
  theme,
  onAuthorizationChanged,
  onLoadError,
  onBackendInvalidated,
  onFrameFocus,
}: {
  plugin: string;
  viewId: string;
  theme: "light" | "dark";
  onAuthorizationChanged?: () => void;
  onLoadError?: (message: string) => void;
  onBackendInvalidated?: (message: string) => void;
  onFrameFocus?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { client, getToken, token } = useClient();
  const remote = useRemoteConnections();
  const hostKey = remote?.activeHostId ?? "local";

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeRef = useRef<PluginViewBridgeHost | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [loaded, setLoaded] = useState<LoadedPluginViewState | null>(null);

  const themeRef = useRef(theme);
  themeRef.current = theme;
  const localeRef = useRef(i18n.language || "en");
  localeRef.current = i18n.language || "en";
  const onAuthChangedRef = useRef(onAuthorizationChanged);
  onAuthChangedRef.current = onAuthorizationChanged;
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;
  const onBackendInvalidatedRef = useRef(onBackendInvalidated);
  onBackendInvalidatedRef.current = onBackendInvalidated;
  const onFrameFocusRef = useRef(onFrameFocus);
  onFrameFocusRef.current = onFrameFocus;
  const tRef = useRef(t);
  tRef.current = t;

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
          onFrameFocus: () => onFrameFocusRef.current?.(),
          dispatchRequest: async (method, requestParams, signal) => {
            try {
              return await requestPluginWebuiBackend(getToken(), {
                plugin: doc.plugin,
                viewId: doc.view.id,
                authorizationEpoch: doc.authorization_epoch,
                method,
                requestParams,
                signal,
              });
            } catch (err: unknown) {
              if (!cancelled && isAuthorizationInvalidationError(err)) {
                revokeActiveBridge();
                setUnavailable(true);
                onAuthChangedRef.current?.();
                const message = err instanceof Error && err.message
                  ? err.message
                  : tRef.current("settings.apps.pageUnavailable");
                onBackendInvalidatedRef.current?.(message);
              }
              throw err;
            }
          },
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
          : tRef.current("settings.apps.pageUnavailable");
        onLoadErrorRef.current?.(message);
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

  const revokePagesAuthorization = useCallback(async (): Promise<{ displayName: string } | null> => {
    if (revoking) return null;
    setRevoking(true);
    revokeActiveBridge();
    try {
      const displayName = loaded?.doc.display_name ?? plugin;
      await authorizePluginWebuiViews(client, { plugin, enabled: false });
      onAuthChangedRef.current?.();
      return { displayName };
    } finally {
      setRevoking(false);
    }
  }, [client, loaded, plugin, revokeActiveBridge, revoking]);

  return {
    iframeRef,
    loaded,
    loading,
    unavailable,
    revoking,
    hostKey,
    handleFrameLoad,
    handleReload,
    revokePagesAuthorization,
    revokeActiveBridge,
  };
}

export function PluginViewFrame({
  iframeRef,
  loaded,
  loading,
  unavailable,
  onFrameLoad,
  frameTestId = "plugin-view-frame",
  unavailableTestId = "plugin-view-unavailable",
  unavailableMessage,
  unavailableAction,
  className,
}: {
  iframeRef: MutableRefObject<HTMLIFrameElement | null>;
  loaded: LoadedPluginViewState | null;
  loading: boolean;
  unavailable: boolean;
  onFrameLoad: () => void;
  frameTestId?: string;
  unavailableTestId?: string;
  unavailableMessage: string;
  unavailableAction?: ReactNode;
  className?: string;
}) {
  const iframeCspProps = useMemo(
    () => ({ csp: PLUGIN_VIEW_CSP }) as Record<string, string>,
    [],
  );

  if (loading) {
    return (
      <div className={cn("grid flex-1 place-items-center p-6", className)}>
        <LoadingRing className="h-6 w-6 text-muted-foreground" />
      </div>
    );
  }

  if (unavailable || !loaded) {
    return (
      <div
        data-testid={unavailableTestId}
        className={cn(
          "mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-6 text-center",
          className,
        )}
      >
        <TriangleAlert className="h-6 w-6 text-muted-foreground" aria-hidden />
        <p className="text-[13.5px] leading-5 text-muted-foreground">
          {unavailableMessage}
        </p>
        {unavailableAction}
      </div>
    );
  }

  return (
    <iframe
      key={loaded.instanceKey}
      ref={iframeRef}
      data-testid={frameTestId}
      title={`${loaded.doc.display_name}: ${loaded.doc.view.title}`}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      {...iframeCspProps}
      srcDoc={loaded.srcDoc}
      onLoad={onFrameLoad}
      className={cn("block h-full min-h-0 w-full flex-1 border-0 bg-background", className)}
    />
  );
}

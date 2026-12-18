import { useCallback, useEffect, useRef, useState } from "react";
import {
  BootstrapAuthRequiredError,
  clearSavedSecret,
  consumeUrlBootstrapSecret,
  deriveWsUrl,
  fetchBootstrap,
  loadSavedSecret,
  saveSecret,
} from "@/lib/bootstrap";
import { takePrefetchedBootstrap } from "@/lib/bootstrap-prefetch";
import { ComposerDraftStore, clearStoredComposerDrafts } from "@/lib/composer-draft";
import { NanobotClient } from "@/lib/nanobot-client";
import { gatewayScope, ReloadCache } from "@/lib/reload-cache";
import { QueuedGuidance } from "@/lib/queued-guidance-presence";
import { createRuntimeHost, isNativeRuntime, toRuntimeSurface } from "@/lib/runtime";
import type { BootstrapResponse, RuntimeSurface } from "@/lib/types";
import { RESTART_ROUTE_KEY, RESTART_STARTED_KEY, rememberRestartRoute } from "@/shell-route";

type ReadyGateway = {
  status: "ready";
  generation: number;
  draftStore: ComposerDraftStore;
  queue: QueuedGuidance;
  refresh: (signal?: AbortSignal) => Promise<{ token: string; url: string | null }>;
  client: NanobotClient;
  token: string;
  tokenExpiresAt: number | null;
  modelName: string | null;
  ingressLimits: BootstrapResponse["limits"] | null;
  runtimeSurface: RuntimeSurface;
  webuiCapabilities: string[];
};

type GatewayState = ReadyGateway | { status: "loading" } | { status: "auth"; reason?: "expired" }
  | { status: "error"; message: string };

const TOKEN_REFRESH_RETRY_BASE_MS = 2_000;
const TOKEN_REFRESH_RETRY_MAX_MS = 30_000;

function bootstrapCredentials(boot: BootstrapResponse, fallbackSurface: RuntimeSurface) {
  const capabilities = boot.terminal?.webui?.capabilities;
  return {
    token: boot.api_token ?? "",
    tokenExpiresAt: boot.expires_in ? Date.now() + Math.max(0, boot.expires_in) * 1000 : null,
    runtimeSurface: isNativeRuntime(boot.runtime_surface) ? "native"
      : boot.runtime_surface ? toRuntimeSurface(boot.runtime_surface) : fallbackSurface,
    webuiCapabilities: Array.isArray(capabilities) ? capabilities.filter((entry) => typeof entry === "string") : [],
  };
}

function tokenRefreshDelayMs(expiresAt: number): number {
  const remaining = Math.max(0, expiresAt - Date.now());
  return Math.max(5_000, remaining - Math.min(30_000, Math.max(1_000, remaining / 2)));
}

function isBootstrapAuthRequired(error: unknown): boolean {
  if (error instanceof BootstrapAuthRequiredError) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("HTTP 401") || msg.includes("HTTP 403");
}

/** Owns the local socket and credentials; remote panes have separate clients. */
export function useLocalGateway(prefetchChat: () => void) {
  const [state, setState] = useState<GatewayState>({ status: "loading" });
  const owner = useRef<(Pick<ReadyGateway, "client" | "draftStore" | "queue"> & { reload: ReloadCache }) | null>(null);
  const attempt = useRef(0);

  const closeClient = useCallback((logout = false) => {
    if (!owner.current) return;
    const { client, reload, draftStore, queue } = owner.current;
    owner.current = null;
    reload.retire(logout);
    queue.retired = true;
    draftStore.retire(logout);
    if (logout) clearStoredComposerDrafts(reload.scope);
    client.close();
  }, []);

  const bootstrapWithSecret = useCallback(function bootstrap(
    secret: string,
    onAuthRejected?: () => void,
    prefetchedPromise?: Promise<BootstrapResponse>,
  ) {
    const generation = ++attempt.current;
    prefetchChat();
    if (!onAuthRejected) setState({ status: "loading" });
    void (async () => {
      try {
        const boot = await (prefetchedPromise ?? fetchBootstrap("", secret));
        if (generation !== attempt.current) return;
        if (secret) saveSecret(secret);
        const url = deriveWsUrl(boot.ws_path, boot.token, boot.ws_url);
        const reload = new ReloadCache(gatewayScope(url, boot.terminal?.gatewayId));
        const draftStore = new ComposerDraftStore(undefined, reload.scope);
        const queue = new QueuedGuidance(reload.scope);
        const credentials = bootstrapCredentials(boot, "browser");
        const refresh: ReadyGateway["refresh"] = async signal => {
          if (owner.current?.client !== client) throw new DOMException("Gateway client changed", "AbortError");
          const next = await fetchBootstrap("", secret);
          signal?.throwIfAborted();
          if (owner.current?.client !== client) throw new DOMException("Gateway client changed", "AbortError");
          const nextUrl = deriveWsUrl(next.ws_path, next.token, next.ws_url);
          if (gatewayScope(nextUrl, next.terminal?.gatewayId) !== reload.scope) {
            // An endpoint change needs a new owner, not a reconnect with old sessions.
            closeClient();
            bootstrap(secret, undefined, Promise.resolve(next));
            return { token: next.api_token ?? "", url: null };
          }
          const renewed = bootstrapCredentials(next, credentials.runtimeSurface);
          client.updateUrl(nextUrl);
          client.updateMaxFrameBytes(next.limits?.transport.max_frame_bytes);
          setState(current => current.status === "ready" && current.client === client ? {
            ...current, ...renewed,
            modelName: next.model_name ?? current.modelName,
            ingressLimits: next.limits ?? current.ingressLimits,
          } : current);
          return { token: renewed.token, url: nextUrl };
        };
        const client: NanobotClient = new NanobotClient({
          url, reloadCache: reload,
          maxFrameBytes: boot.limits?.transport.max_frame_bytes,
          onReauth: async (signal) => {
            try {
              return (await refresh(signal)).url;
            } catch (error) {
              if (!signal.aborted && owner.current?.client === client && isBootstrapAuthRequired(error)) {
                closeClient(false);
                setState({ status: "auth", reason: "expired" });
              }
              return null;
            }
          },
        });
        owner.current = { client, reload, draftStore, queue };
        client.connect();
        setState({ status: "ready", client, generation, draftStore, queue, refresh, ...credentials,
          modelName: boot.model_name ?? null, ingressLimits: boot.limits ?? null });
      } catch (error) {
        if (generation !== attempt.current) return;
        if (isBootstrapAuthRequired(error)) {
          if (onAuthRejected) onAuthRejected();
          else setState({ status: "auth" });
        } else {
          setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
        }
      }
    })();
  }, [prefetchChat, closeClient]);

  useEffect(() => {
    const prefetched = takePrefetchedBootstrap();
    if (prefetched) {
      bootstrapWithSecret(prefetched.secret, undefined, prefetched.promise);
    } else {
      bootstrapWithSecret(consumeUrlBootstrapSecret() || loadSavedSecret());
    }
    const handleHashChange = () => {
      const secret = consumeUrlBootstrapSecret();
      if (!secret) return;
      closeClient();
      bootstrapWithSecret(secret);
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => {
      window.removeEventListener("hashchange", handleHashChange);
      ++attempt.current;
      closeClient();
    };
  }, [bootstrapWithSecret, closeClient]);

  const client = state.status === "ready" ? state.client : null;
  const refresh = state.status === "ready" ? state.refresh : null;
  const expiresAt = state.status === "ready" ? state.tokenExpiresAt : null;
  const runtimeSurface = state.status === "ready" ? state.runtimeSurface : "browser";
  useEffect(() => {
    if (!client || !refresh || expiresAt === null) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let failureCount = 0;

    const schedule = (delayMs: number) => {
      timer = window.setTimeout(() => {
        void run();
      }, delayMs);
    };

    const run = async () => {
      try {
        await refresh(controller.signal);
      } catch (error) {
        if (controller.signal.aborted || owner.current?.client !== client) return;
        if (isBootstrapAuthRequired(error)) {
          closeClient(false);
          setState({ status: "auth", reason: "expired" });
          return;
        }
        const retryDelay = Math.min(
          TOKEN_REFRESH_RETRY_MAX_MS,
          TOKEN_REFRESH_RETRY_BASE_MS * (2 ** Math.min(failureCount, 4)),
        );
        failureCount += 1;
        schedule(retryDelay);
      }
    };

    schedule(tokenRefreshDelayMs(expiresAt));
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      controller.abort();
    };
  }, [client, closeClient, expiresAt, refresh]);

  const retryBootstrap = useCallback(() => {
    bootstrapWithSecret(loadSavedSecret());
  }, [bootstrapWithSecret]);

  const openAuth = useCallback(() => {
    ++attempt.current;
    closeClient(false);
    setState({ status: "auth" });
  }, [closeClient]);

  const changeModelName = useCallback((modelName: string | null) => {
    setState((current) => current.status === "ready" ? { ...current, modelName } : current);
  }, []);

  const logout = useCallback(() => {
    ++attempt.current;
    closeClient(true);
    clearSavedSecret();
    setState({ status: "auth" });
  }, [closeClient]);

  const restartEngine = useCallback(async () => {
    const host = createRuntimeHost(runtimeSurface);
    if (!refresh || !host.restartEngine) throw new Error("native engine restart is unavailable");
    rememberRestartRoute();
    try {
      window.localStorage.setItem(RESTART_STARTED_KEY, String(Date.now()));
    } catch {
      // ignore storage errors
    }
    try {
      await host.restartEngine();
      return (await refresh()).token;
    } finally {
      try {
        window.localStorage.removeItem(RESTART_STARTED_KEY);
        window.localStorage.removeItem(RESTART_ROUTE_KEY);
      } catch {
        // ignore storage errors
      }
    }
  }, [refresh, runtimeSurface]);

  return { state, bootstrapWithSecret, retryBootstrap, openAuth, changeModelName, logout, restartEngine };
}

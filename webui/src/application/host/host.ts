import {
  BootstrapAuthRequiredError, clearSavedSecret, consumeUrlBootstrapSecret, deriveWsUrl,
  fetchBootstrap, loadSavedSecret, saveSecret,
} from "@/lib/bootstrap";
import { takePrefetchedBootstrap } from "@/lib/bootstrap-prefetch";
import { ComposerDraftStore, clearStoredComposerDrafts } from "@/lib/composer-draft";
import { NanobotClient } from "@/lib/nanobot-client";
import { gatewayScope, ReloadCache } from "@/lib/reload-cache";
import { createRuntimeHost, isNativeRuntime, toRuntimeSurface } from "@/lib/runtime";
import type { BootstrapResponse, RuntimeSurface } from "@/lib/types";
import { QueuedGuidance } from "./queued-guidance";

type ReadyGateway = ReturnType<typeof credentials> & {
  status: "ready";
  generation: number;
  draftStore: ComposerDraftStore;
  queue: QueuedGuidance;
  refresh: (signal?: AbortSignal) => Promise<{ token: string; url: string | null }>;
  client: NanobotClient;
  modelName: string | null;
  ingressLimits: BootstrapResponse["limits"] | null;
};

type GatewayState = ReadyGateway | { status: "loading" } | { status: "auth"; reason?: "expired" }
  | { status: "error"; message: string };

function endpoint(boot: BootstrapResponse) {
  const url = deriveWsUrl(boot.ws_path, boot.token, boot.ws_url);
  return { url, scope: gatewayScope(url, boot.terminal?.gatewayId) };
}

function credentials(boot: BootstrapResponse, fallback: RuntimeSurface) {
  const capabilities = boot.terminal?.webui?.capabilities;
  const runtimeSurface: RuntimeSurface = isNativeRuntime(boot.runtime_surface) ? "native"
    : boot.runtime_surface ? toRuntimeSurface(boot.runtime_surface) : fallback;
  return {
    token: boot.api_token ?? "",
    tokenExpiresAt: boot.expires_in ? Date.now() + Math.max(0, boot.expires_in) * 1000 : null,
    runtimeSurface,
    webuiCapabilities: Array.isArray(capabilities) ? capabilities.filter(entry => typeof entry === "string") : [],
  };
}

function isBootstrapAuthRequired(error: unknown): boolean {
  if (error instanceof BootstrapAuthRequiredError) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("HTTP 401") || msg.includes("HTTP 403");
}

/** A single mounted host. Each bootstrap attempt supersedes the previous client and its storage owners. */
export class Host {
  private onChange?: (state: GatewayState) => void;
  private state: GatewayState = { status: "loading" };
  private generation = 0;
  private prefetchChat?: () => void;
  private retire?: (logout: boolean) => void;
  private cancelRenewal?: () => void;

  constructor(private readonly beginRestart: () => () => void) {}

  getSnapshot = () => this.state;

  private publish(state: GatewayState) {
    const previous = this.state;
    if (state.status === "ready" && (previous.status !== "ready" ||
      previous.generation !== state.generation || previous.tokenExpiresAt !== state.tokenExpiresAt)) {
      this.cancelRenewal?.();
      this.cancelRenewal = this.scheduleRenewal(state);
    }
    this.state = state;
    this.onChange?.(state);
  }

  start(prefetchChat: () => void, onChange?: (state: GatewayState) => void) {
    this.onChange = onChange;
    this.prefetchChat = prefetchChat;
    const prefetched = takePrefetchedBootstrap();
    const secret = prefetched?.secret ?? (consumeUrlBootstrapSecret() || loadSavedSecret());
    this.bootstrapWithSecret(secret, undefined, prefetched?.promise);
    const onHashChange = () => {
      const secret = consumeUrlBootstrapSecret();
      if (secret) this.bootstrapWithSecret(secret);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      this.prefetchChat = undefined;
      this.onChange = undefined;
      this.close();
      this.publish({ status: "loading" });
    };
  }

  private close(logout = false) {
    ++this.generation;
    this.cancelRenewal?.();
    this.cancelRenewal = undefined;
    const retire = this.retire;
    this.retire = undefined;
    retire?.(logout);
  }

  bootstrapWithSecret = (secret: string, onAuthRejected?: () => void, prefetched?: Promise<BootstrapResponse>) => {
    if (!this.prefetchChat) return;
    this.close();
    const generation = this.generation;
    this.prefetchChat();
    if (!onAuthRejected) this.publish({ status: "loading" });
    void (prefetched ?? fetchBootstrap("", secret)).then(boot => {
      if (generation !== this.generation) return;
      if (secret) saveSecret(secret);
      this.connect(boot, secret, generation);
    }).catch(error => {
      if (generation !== this.generation) return;
      if (!isBootstrapAuthRequired(error)) {
        this.publish({ status: "error", message: error instanceof Error ? error.message : String(error) });
      } else if (onAuthRejected) onAuthRejected();
      else this.publish({ status: "auth" });
    });
  };

  private connect(boot: BootstrapResponse, secret: string, generation: number) {
    const { url, scope } = endpoint(boot);
    const reload = new ReloadCache(scope);
    const draftStore = new ComposerDraftStore(undefined, scope);
    const queue = new QueuedGuidance(scope);
    const initial = credentials(boot, "browser");
    const refresh: ReadyGateway["refresh"] = async signal => {
      this.assertCurrent(generation);
      const next = await fetchBootstrap("", secret);
      signal?.throwIfAborted();
      const current = this.assertCurrent(generation);
      const target = endpoint(next);
      if (target.scope !== scope) {
        this.bootstrapWithSecret(secret, undefined, Promise.resolve(next));
        return { token: next.api_token ?? "", url: null };
      }
      const renewed = credentials(next, initial.runtimeSurface);
      current.client.updateUrl(target.url);
      current.client.updateMaxFrameBytes(next.limits?.transport.max_frame_bytes);
      this.publish({
        ...current, ...renewed,
        modelName: next.model_name ?? current.modelName,
        ingressLimits: next.limits ?? current.ingressLimits,
      });
      return { token: renewed.token, url: target.url };
    };
    const client = new NanobotClient({
      url, reloadCache: reload, maxFrameBytes: boot.limits?.transport.max_frame_bytes,
      onReauth: signal => this.renew(refresh, signal),
    });
    this.retire = logout => {
      reload.retire(logout);
      queue.retired = true;
      draftStore.retire(logout);
      if (logout) clearStoredComposerDrafts(scope);
      client.close();
    };
    client.connect();
    this.publish({ status: "ready", client, generation, draftStore, queue, refresh, ...initial,
      modelName: boot.model_name ?? null, ingressLimits: boot.limits ?? null });
  }

  private assertCurrent(generation: number) {
    if (generation !== this.generation || this.state.status !== "ready") {
      throw new DOMException("Gateway client changed", "AbortError");
    }
    return this.state;
  }

  private scheduleRenewal({ tokenExpiresAt, refresh }: ReadyGateway) {
    if (tokenExpiresAt === null) return;
    const remaining = Math.max(0, tokenExpiresAt - Date.now());
    const delay = Math.max(5_000, remaining - Math.min(30_000, Math.max(1_000, remaining / 2)));
    const controller = new AbortController();
    let retryDelay = 2_000;
    const run = () => {
      void this.renew(refresh, controller.signal, () => {
        timer = window.setTimeout(run, retryDelay);
        retryDelay = Math.min(30_000, retryDelay * 2);
      });
    };
    let timer = window.setTimeout(run, delay);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }

  private async renew(refresh: ReadyGateway["refresh"], signal: AbortSignal, retry?: () => void) {
    try {
      return (await refresh(signal)).url;
    } catch (error) {
      if (signal.aborted || this.state.status !== "ready" || this.state.refresh !== refresh) return null;
      if (isBootstrapAuthRequired(error)) {
        this.close();
        this.publish({ status: "auth", reason: "expired" });
      } else retry?.();
      return null;
    }
  }

  retryBootstrap = () => this.bootstrapWithSecret(loadSavedSecret());

  openAuth = () => {
    this.close();
    this.publish({ status: "auth" });
  };

  logout = () => {
    this.close(true);
    clearSavedSecret();
    this.publish({ status: "auth" });
  };

  changeModelName = (modelName: string | null) => {
    if (this.state.status === "ready") this.publish({ ...this.state, modelName });
  };

  restartEngine = async () => {
    const current = this.state;
    const host = createRuntimeHost(current.status === "ready" ? current.runtimeSurface : "browser");
    if (current.status !== "ready" || !host.restartEngine) throw new Error("native engine restart is unavailable");
    const finish = this.beginRestart();
    try {
      await host.restartEngine();
      return (await current.refresh()).token;
    } finally {
      finish();
    }
  };
}

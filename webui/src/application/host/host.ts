import {
  BootstrapAuthRequiredError, clearSavedSecret, consumeUrlBootstrapSecret, deriveWsUrl,
  fetchBootstrap, loadSavedSecret, saveSecret,
} from "@/lib/bootstrap";
import { takePrefetchedBootstrap } from "@/lib/bootstrap-prefetch";
import { ComposerDraftStore, clearStoredComposerDrafts } from "@/lib/composer-draft";
import { NanobotClient } from "@/lib/nanobot-client";
import { gatewayScope, ReloadCache } from "@/lib/reload-cache";
import { createRuntimeHost, isNativeRuntime } from "@/lib/runtime";
import type { BootstrapResponse, RuntimeSurface } from "@/lib/types";
import { QueuedGuidance } from "./queued-guidance";

type ReadyGateway = ReturnType<typeof credentials> & {
  status: "ready";
  generation: number;
  draftStore: ComposerDraftStore;
  queue: QueuedGuidance;
  refresh: (signal?: AbortSignal) => Promise<{ token: string; url: string | null }>;
  client: NanobotClient;
};

type GatewayState = ReadyGateway | { status: "loading" } | { status: "auth"; reason?: "expired" }
  | { status: "error"; message: string };

function endpoint(boot: BootstrapResponse) {
  const url = deriveWsUrl(boot.ws_path, boot.token, boot.ws_url);
  return { url, scope: gatewayScope(url, boot.terminal?.gatewayId) };
}

function credentials(boot: BootstrapResponse, fallback: RuntimeSurface,
  previous: { modelName: string | null; ingressLimits: BootstrapResponse["limits"] | null } = { modelName: null, ingressLimits: null }) {
  const capabilities = boot.terminal?.webui?.capabilities;
  const runtimeSurface: RuntimeSurface = isNativeRuntime(boot.runtime_surface || fallback) ? "native" : "browser";
  return {
    token: boot.api_token ?? "",
    tokenExpiresAt: boot.expires_in ? Date.now() + Math.max(0, boot.expires_in) * 1000 : null,
    runtimeSurface,
    modelName: boot.model_name ?? previous.modelName,
    ingressLimits: boot.limits ?? previous.ingressLimits,
    webuiCapabilities: Array.isArray(capabilities) ? capabilities.filter(entry => typeof entry === "string") : [],
  };
}

function bootstrapFailure(error: unknown): GatewayState {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof BootstrapAuthRequiredError || message.includes("HTTP 401") || message.includes("HTTP 403")
    ? { status: "auth" } : { status: "error", message };
}

/** A single mounted host. Each bootstrap attempt supersedes the previous client and its storage owners. */
export class Host {
  private mount?: { prefetchChat: () => void; onChange?: (state: GatewayState) => void };
  private state: GatewayState = { status: "loading" };
  private generation = 0;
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
    this.mount?.onChange?.(state);
  }

  start(prefetchChat: () => void, onChange?: (state: GatewayState) => void) {
    this.mount = { prefetchChat, onChange };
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
      this.mount = undefined;
      this.close();
      this.publish({ status: "loading" });
    };
  }

  private close(reason?: "auth" | "expired" | "logout") {
    ++this.generation;
    this.cancelRenewal?.();
    this.cancelRenewal = undefined;
    const retire = this.retire;
    this.retire = undefined;
    retire?.(reason === "logout");
    if (reason === "logout") clearSavedSecret();
    if (reason) this.publish(reason === "expired" ? { status: "auth", reason } : { status: "auth" });
  }

  bootstrapWithSecret = (secret: string, onAuthRejected?: () => void, prefetched?: Promise<BootstrapResponse>) => {
    if (!this.mount) return;
    this.close();
    const generation = this.generation;
    this.mount.prefetchChat();
    if (!onAuthRejected) this.publish({ status: "loading" });
    void (prefetched ?? fetchBootstrap("", secret)).then(boot => {
      if (generation !== this.generation) return;
      if (secret) saveSecret(secret);
      this.connect(boot, secret, generation);
    }).catch(error => {
      if (generation !== this.generation) return;
      const failure = bootstrapFailure(error);
      if (failure.status === "auth" && onAuthRejected) onAuthRejected();
      else this.publish(failure);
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
      const credential = secret || loadSavedSecret();
      const next = await fetchBootstrap("", credential);
      signal?.throwIfAborted();
      const current = this.assertCurrent(generation);
      const target = endpoint(next);
      if (target.scope !== scope) {
        this.bootstrapWithSecret(credential, undefined, Promise.resolve(next));
        return { token: next.api_token ?? "", url: null };
      }
      const renewed = credentials(next, initial.runtimeSurface, current);
      current.client.updateUrl(target.url);
      current.client.updateMaxFrameBytes(next.limits?.transport.max_frame_bytes);
      this.publish({ ...current, ...renewed });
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
    this.publish({ status: "ready", client, generation, draftStore, queue, refresh, ...initial });
  }

  private assertCurrent(generation: number) {
    if (generation === this.generation && this.state.status === "ready") return this.state;
    throw new DOMException("Gateway client changed", "AbortError");
  }

  private scheduleRenewal({ tokenExpiresAt, refresh }: ReadyGateway) {
    if (tokenExpiresAt === null) return;
    const remaining = Math.max(0, tokenExpiresAt - Date.now());
    const delay = Math.max(5_000, remaining - Math.min(30_000, Math.max(1_000, remaining / 2)));
    const controller = new AbortController();
    let retryDelay = 2_000;
    const run = () => void this.renew(refresh, controller.signal, () => {
      timer = window.setTimeout(run, retryDelay);
      retryDelay = Math.min(30_000, retryDelay * 2);
    });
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
      if (bootstrapFailure(error).status === "auth") this.close("expired");
      else retry?.();
      return null;
    }
  }

  retryBootstrap = () => this.bootstrapWithSecret(loadSavedSecret());

  openAuth = () => this.close("auth");
  logout = () => this.close("logout");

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

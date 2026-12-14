import { consumeUrlBootstrapSecret, fetchBootstrap, loadSavedSecret } from "./bootstrap";
import type { BootstrapResponse } from "./types";

interface PrefetchedBootstrap {
  secret: string;
  promise: Promise<BootstrapResponse>;
}

let prefetchedBootstrap: PrefetchedBootstrap | null = null;

/** Start `/webui/bootstrap` before React mounts so it overlaps with CSS and i18n loading. */
export function prefetchInitialBootstrap(): void {
  if (typeof window === "undefined" || prefetchedBootstrap) return;
  const secret = consumeUrlBootstrapSecret() || loadSavedSecret();
  const promise = fetchBootstrap("", secret);
  // Prevent unhandled rejection warnings if React never mounts or switches path.
  void promise.catch(() => {});
  prefetchedBootstrap = { secret, promise };
}

export function takePrefetchedBootstrap(): PrefetchedBootstrap | null {
  const entry = prefetchedBootstrap;
  prefetchedBootstrap = null;
  return entry;
}

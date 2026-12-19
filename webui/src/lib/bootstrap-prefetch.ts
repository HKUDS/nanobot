import { consumeUrlBootstrapSecret, fetchBootstrap, loadSavedSecret } from "./bootstrap";
import type { BootstrapResponse } from "./types";

interface PrefetchedBootstrap {
  secret: string;
  promise: Promise<BootstrapResponse>;
}

let prefetchedBootstrap: PrefetchedBootstrap | null = null;

export function prefetchInitialBootstrap(): void {
  if (typeof window === "undefined" || prefetchedBootstrap) return;
  const secret = consumeUrlBootstrapSecret() || loadSavedSecret();
  const promise = fetchBootstrap("", secret);
  void promise.catch(() => {});
  prefetchedBootstrap = { secret, promise };
}

export function takePrefetchedBootstrap(): PrefetchedBootstrap | null {
  const entry = prefetchedBootstrap;
  prefetchedBootstrap = null;
  return entry;
}

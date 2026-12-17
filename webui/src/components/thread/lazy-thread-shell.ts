import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { LazyThreadConversationViewport } from "./lazy-thread-viewport";

export const LazyThreadShell = lazyWithPreload(() =>
  import("./ThreadShell").then(({ ThreadShell }) => ({ default: ThreadShell })),
);

export function preloadThreadShell() {
  void LazyThreadShell.preload().catch(() => {});
}

export function preloadThreadViewport() {
  void LazyThreadConversationViewport.preload().catch(() => {});
}

export function preloadThreadShellOnIntent() {
  if (!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) preloadThreadShell();
}

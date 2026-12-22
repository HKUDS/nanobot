import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { LazyThreadConversationViewport } from "./lazy-thread-viewport";

export const LazyThreadShell = lazyWithPreload(() =>
  import("./ThreadShell").then(({ ThreadShell }) => ({ default: ThreadShell })),
);

export function preloadThreadShell(): Promise<void> {
  return LazyThreadShell.preload().then(() => undefined, () => undefined);
}

export function preloadThreadViewport(): Promise<void> {
  return LazyThreadConversationViewport.preload().then(() => undefined, () => undefined);
}

export function preloadThreadShellOnIntent() {
  if (!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) void preloadThreadShell();
}

import { lazyNamed } from "@/lib/lazy-with-preload";
import { LazyThreadConversationViewport } from "./lazy-thread-viewport";

export const LazyThreadShell = lazyNamed(() => import("./ThreadShell"), m => m.ThreadShell);

export function preloadThreadShell(): Promise<void> {
  return LazyThreadShell.preload().then(() => undefined, () => undefined);
}

export function preloadThreadViewport(): Promise<void> {
  return LazyThreadConversationViewport.preload().then(() => undefined, () => undefined);
}

export function preloadThreadShellOnIntent() {
  if (!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) void preloadThreadShell();
}

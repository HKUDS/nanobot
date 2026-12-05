import { lazy } from "react";

const loadThreadShell = () => import("./ThreadShell");

export const LazyThreadShell = lazy(() => loadThreadShell().then(({ ThreadShell }) => ({ default: ThreadShell })));

export function preloadThreadShell() {
  void loadThreadShell().catch(() => {});
}

export function preloadThreadShellOnIntent() {
  if (!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) preloadThreadShell();
}

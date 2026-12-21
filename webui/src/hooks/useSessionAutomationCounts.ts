import { useCallback, useEffect, useRef, useState } from "react";

import { usePageVisibility } from "@/hooks/usePageVisibility";
import { AUTOMATION_BINDINGS_CHANGED, fetchSessionAutomationCounts } from "@/lib/api";
import { isShellTransitionActive, scheduleAfterShellTransition } from "@/lib/shell-transition";

type Counts = ReadonlyMap<string, number> | null;

export function useSessionAutomationCounts(getToken: () => string, enabled: boolean) {
  const pageVisible = usePageVisibility();
  const active = enabled && pageVisible;
  const [counts, setCounts] = useState<Counts>(null);
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(async (): Promise<Counts> => {
    request.current?.abort();
    if (!active) return null;
    const controller = new AbortController();
    request.current = controller;
    try {
      const next = await fetchSessionAutomationCounts(getToken(), controller.signal);
      if (controller.signal.aborted) return null;
      setCounts(next);
      return next;
    } catch {
      if (!controller.signal.aborted) setCounts(null);
      return null;
    }
  }, [active, getToken]);

  useEffect(() => {
    let cancelDeferred: (() => void) | undefined;
    const clearDeferred = () => {
      cancelDeferred?.();
      cancelDeferred = undefined;
    };
    if (!active) {
      request.current?.abort();
      setCounts((current) => (current === null ? current : null));
      return;
    }
    const invalidate = () => {
      clearDeferred();
      setCounts((current) => (current === null ? current : null));
      void refresh();
    };
    const revalidate = () => {
      clearDeferred();
      void refresh();
    };
    if (isShellTransitionActive()) {
      setCounts((current) => (current === null ? current : null));
      cancelDeferred = scheduleAfterShellTransition(() => {
        cancelDeferred = undefined;
        void refresh();
      });
    } else {
      invalidate();
    }
    window.addEventListener(AUTOMATION_BINDINGS_CHANGED, invalidate);
    window.addEventListener("focus", revalidate);
    return () => {
      clearDeferred();
      request.current?.abort();
      window.removeEventListener(AUTOMATION_BINDINGS_CHANGED, invalidate);
      window.removeEventListener("focus", revalidate);
    };
  }, [active, refresh]);

  return { counts: active ? counts : null, refresh };
}

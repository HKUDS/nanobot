import { createContext, Suspense, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { fetchPairingRequests, runPairingAction } from "@/lib/endpoints/channels";
import { lazyNamed } from "@/lib/lazy-with-preload";
import type { PairingRequestInfo } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

const PairingCodePopup = lazyNamed(() => import("./PairingCodePopup"), m => m.PairingCodePopup);

export function preloadPairingCodePopup(): Promise<void> {
  return PairingCodePopup.preload();
}

const PAIRING_POLL_INTERVAL_MS = 5_000;
const PAIRING_IDLE_POLL_INTERVAL_MS = 15_000;
const PAIRING_DISMISS_SNOOZE_MS = 30_000;

type Snooze = { until: number; delivery: PairingRequestInfo["delivery_status"] };
type Action = "approve" | "deny";
type Failure = { message: string; action: Action; code: string };

const ChannelPairingContext = createContext<{ snoozedPendingCount: number; reopenPairing: () => void }>({
  snoozedPendingCount: 0,
  reopenPairing: () => {},
});

export function useChannelPairing() {
  return useContext(ChannelPairingContext);
}

export function ChannelPairingProvider({ children }: { children?: ReactNode }) {
  const { client, getToken } = useClient();
  const pageVisible = usePageVisibility();
  const [requests, setRequests] = useState<PairingRequestInfo[]>([]);
  const [busyCode, setBusyCode] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [snoozes, setSnoozes] = useState(() => new Map<string, Snooze>());

  // Polling, ready events and action completions share one read and at most one follow-up.
  const reads = useMemo(() => {
    let pending: Promise<number> | null = null;
    let again = false;
    async function read() {
      let count: number;
      do {
        again = false;
        try {
          const payload = await fetchPairingRequests(getToken());
          const list = Array.isArray(payload.requests) ? payload.requests : [];
          setRequests(list);
          setSnoozes((current) => {
            if (!current.size) return current;
            const next = new Map<string, Snooze>();
            const now = Date.now();
            for (const item of list) {
              const snooze = current.get(item.code);
              if (snooze && snooze.until > now && snooze.delivery === item.delivery_status) next.set(item.code, snooze);
            }
            return next.size === current.size ? current : next;
          });
          count = list.length;
          if (!count) setFailure(null);
        } catch {
          count = 0;
        }
      } while (again);
      pending = null;
      return count;
    }
    return {
      refresh() {
        if (pending) again = true;
        return pending ??= read();
      },
      pause() { again = false; },
    };
  }, [client, getToken]);

  useEffect(() => {
    if (!pageVisible) return;
    let disposed = false;
    let timer: number | undefined;
    const poll = async () => {
      const count = await reads.refresh();
      if (disposed) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(poll, count ? PAIRING_POLL_INTERVAL_MS : PAIRING_IDLE_POLL_INTERVAL_MS);
    };
    const unsubscribePairing = client.onPairingChange(poll);
    const unsubscribeReady = client.onReady(poll);
    void poll();
    return () => {
      disposed = true;
      reads.pause();
      window.clearTimeout(timer);
      unsubscribePairing();
      unsubscribeReady();
    };
  }, [client, pageVisible, reads]);

  async function act(action: Action, code: string) {
    setBusyCode(code);
    setFailure(null);
    try {
      const payload = await runPairingAction(client, action, code);
      setRequests(Array.isArray(payload.requests) ? payload.requests : []);
      setSnoozes((current) => {
        if (!current.has(code)) return current;
        const next = new Map(current);
        next.delete(code);
        return next;
      });
    } catch (e) {
      setFailure({ message: (e as Error).message, action, code });
    } finally {
      setBusyCode(null);
      void reads.refresh();
    }
  }

  function dismiss({ code, delivery_status }: PairingRequestInfo) {
    setFailure(null);
    setSnoozes((current) => new Map(current).set(code, {
      until: Date.now() + PAIRING_DISMISS_SNOOZE_MS,
      delivery: delivery_status,
    }));
  }
  const reopenPairing = useCallback(() => {
    setSnoozes((current) => current.size ? new Map() : current);
    setFailure(null);
  }, []);
  const visible = useMemo(() => {
    const now = Date.now();
    return requests.filter(({ code }) => (snoozes.get(code)?.until ?? 0) <= now);
  }, [requests, snoozes]);
  const snoozedPendingCount = visible.length ? 0 : requests.length;
  const context = useMemo(() => ({ snoozedPendingCount, reopenPairing }), [reopenPairing, snoozedPendingCount]);

  return (
    <ChannelPairingContext.Provider value={context}>
      {children}
      {visible.length > 0 && (
        <Suspense fallback={null}>
          <PairingCodePopup requests={visible} total={visible.length} busyCode={busyCode}
            error={failure?.message ?? null}
            onRetry={failure ? () => void act(failure.action, failure.code) : undefined}
            onClearError={() => setFailure(null)} onDismiss={dismiss}
            onApprove={(code) => void act("approve", code)} onDeny={(code) => void act("deny", code)} />
        </Suspense>
      )}
    </ChannelPairingContext.Provider>
  );
}

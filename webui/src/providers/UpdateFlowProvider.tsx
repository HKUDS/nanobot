import { createContext, Suspense, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { lazyWithPreload } from "@/lib/lazy-with-preload";
import type { NanobotClient } from "@/lib/nanobot-client";

const STORAGE_KEY = "nanobot.pending-update.v1";
const UpdateFlowContext = createContext<{ open: (() => void) | undefined; pending: boolean }>({ open: undefined, pending: false });

const LazyUpdateFlowDialog = lazyWithPreload(() =>
  import("./UpdateFlowDialog").then(({ UpdateFlowDialog }) => ({ default: UpdateFlowDialog })),
);

export function preloadUpdateFlowDialog(): Promise<void> {
  return LazyUpdateFlowDialog.preload();
}

function savedJob(): string | null {
  try {
    const id = sessionStorage.getItem(STORAGE_KEY);
    return id && /^[0-9a-f-]{36}$/.test(id) ? id : null;
  } catch { return null; }
}

export function UpdateFlowProvider({ client, token, enabled, canSettleHandoff = false, children }: {
  client: NanobotClient; token: string; enabled: boolean; canSettleHandoff?: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [dialogMounted, setDialogMounted] = useState(false);
  const [openRequestSeq, setOpenRequestSeq] = useState(0);
  const trigger = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const id = enabled ? savedJob() : null;
    setPendingId(id);
    setOpen(!!id);
    if (id) setDialogMounted(true);
  }, [client, token, enabled]);

  const show = () => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDialogMounted(true);
    setOpen(true);
    if (!pendingId) setOpenRequestSeq((value) => value + 1);
  };

  return (
    <UpdateFlowContext.Provider value={{ open: enabled ? show : undefined, pending: enabled && !!pendingId }}>
      {children}
      {dialogMounted ? (
        <Suspense fallback={null}>
          <LazyUpdateFlowDialog
            client={client}
            token={token}
            enabled={enabled}
            canSettleHandoff={canSettleHandoff}
            open={open}
            onOpenChange={setOpen}
            pendingId={pendingId}
            onPendingIdChange={setPendingId}
            openRequestSeq={openRequestSeq}
            triggerRef={trigger}
          />
        </Suspense>
      ) : null}
    </UpdateFlowContext.Provider>
  );
}

export function useUpdateFlow() { return useContext(UpdateFlowContext); }

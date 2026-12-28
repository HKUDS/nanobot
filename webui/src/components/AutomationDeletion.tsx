import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { useToast } from "@/components/ui/toast";
import type { SessionAutomationJob } from "@/lib/types";

type DeletionQueue = {
  pending: ReadonlySet<string>;
  stage: (job: SessionAutomationJob, remove: () => Promise<unknown>) => void;
  flush: () => void;
};
const AutomationDeletion = createContext<DeletionQueue>({
  pending: new Set(),
  stage: () => { throw new Error("Automation deletion requires an AutomationDeletionProvider"); },
  flush: () => {},
});
export const useAutomationDeletion = () => useContext(AutomationDeletion);

type StagedDeletion = {
  commit: (reportErrors: boolean) => Promise<void>;
  dismiss: () => void;
};

export function AutomationDeletionProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const showToast = useToast()!;
  const mounted = useRef(true);
  const ids = useRef(new Set<string>());
  const staged = useRef(new Map<string, StagedDeletion>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());

  const flushStaged = useCallback((dismissToasts: boolean) => {
    if (!staged.current.size) return;
    const entries = [...staged.current.values()];
    staged.current.clear();
    for (const entry of entries) {
      if (dismissToasts) entry.dismiss();
      void entry.commit(false);
    }
  }, []);

  const flush = useCallback(() => flushStaged(mounted.current), [flushStaged]);

  useEffect(() => {
    mounted.current = true;
    const onUnload = () => flushStaged(true);
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
    return () => {
      mounted.current = false;
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("pagehide", onUnload);
      flushStaged(false);
    };
  }, [flushStaged]);

  const stage = useCallback<DeletionQueue["stage"]>((job, remove) => {
    if (job.protected || ids.current.has(job.id)) return;
    ids.current.add(job.id);
    setPending(new Set(ids.current));
    const release = () => {
      ids.current.delete(job.id);
      if (mounted.current) setPending(new Set(ids.current));
    };
    const detail = job.name || job.id;
    const commit = async (reportErrors: boolean) => {
      try {
        await remove();
      } catch (error) {
        if (reportErrors && mounted.current) {
          showToast({ tone: "error", message: error instanceof Error ? error.message : String(error), detail });
        }
      } finally {
        release();
      }
    };
    const entry: StagedDeletion = {
      commit,
      dismiss: () => {},
    };
    staged.current.set(job.id, entry);
    const controller = showToast({
      tone: "pending", message: t("toast.pendingDeleteAutomation"), detail,
      action: {
        label: t("toast.undo"),
        run: () => {
          if (staged.current.get(job.id) !== entry) return;
          staged.current.delete(job.id);
          release();
        },
      },
      onExpire: async () => {
        if (staged.current.get(job.id) !== entry) return;
        staged.current.delete(job.id);
        await commit(true);
      },
    });
    entry.dismiss = () => controller?.dismiss();
  }, [showToast, t]);

  const value = useMemo(() => ({ pending, stage, flush }), [pending, stage, flush]);
  return <AutomationDeletion.Provider value={value}>{children}</AutomationDeletion.Provider>;
}

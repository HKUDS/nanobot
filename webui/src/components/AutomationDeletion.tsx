import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { useToast } from "@/components/ui/toast";
import type { SessionAutomationJob } from "@/lib/types";

type DeletionQueue = {
  pending: ReadonlySet<string>;
  stage: (job: SessionAutomationJob, remove: () => Promise<unknown>) => void;
};
const AutomationDeletion = createContext<DeletionQueue>({
  pending: new Set(),
  stage: () => { throw new Error("Automation deletion requires an AutomationDeletionProvider"); },
});
export const useAutomationDeletion = () => useContext(AutomationDeletion);

/** Keep the Undo window on its host even when the user leaves the originating view. */
export function AutomationDeletionProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const showToast = useToast()!;
  const ids = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const stage: DeletionQueue["stage"] = (job, remove) => {
    if (job.protected || ids.current.has(job.id)) return;
    ids.current.add(job.id);
    setPending(new Set(ids.current));
    const release = () => {
      ids.current.delete(job.id);
      setPending(new Set(ids.current));
    };
    const detail = job.name || job.id;
    showToast({
      tone: "pending", message: t("toast.pendingDeleteAutomation"), detail,
      action: { label: t("toast.undo"), run: release },
      onExpire: async () => {
        try {
          await remove();
        } catch (error) {
          showToast({ tone: "error", message: error instanceof Error ? error.message : String(error), detail });
        } finally {
          release();
        }
      },
    });
  };
  return <AutomationDeletion.Provider value={{ pending, stage }}>{children}</AutomationDeletion.Provider>;
}

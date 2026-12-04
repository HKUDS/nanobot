import type { ToastController, ToastNotice } from "@/components/ui/toast";
import { copyTextToClipboard } from "@/lib/clipboard";
import type { TriggerCommandResultInfo } from "@/lib/types";

type TriggerToastTranslate = (key: string, values?: Record<string, string>) => string;

export function showTriggerCreatedToast(
  showToast: ((notice: ToastNotice) => ToastController) | null,
  trigger: TriggerCommandResultInfo,
  t: TriggerToastTranslate,
): void {
  if (!showToast) return;
  const name = trigger.name.trim() || trigger.id.trim();
  showToast({
    message: t("toast.triggerCreated", { name }),
    tone: "success",
    action: {
      label: t("toast.copyCommand"),
      run: () => {
        void copyTextToClipboard(trigger.command).then((success) => {
          showToast({
            message: t(success ? "fileActions.copied" : "fileActions.failed"),
            tone: success ? "success" : "error",
            dedupeKey: success ? "copied" : "copy-failed",
          });
        });
      },
    },
  });
}

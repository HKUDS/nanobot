import { ShieldAlert } from "@/icons";
import { useTranslation } from "react-i18next";

import { PersistentToast } from "@/components/ui/toast";
import { sandboxLauncherDisplay } from "@/lib/sandbox-display";
import type { SandboxCheck } from "@/lib/types";

export type SandboxIssue = "missing" | "path" | "permissions" | "startup";

/** A command needs attention; the conversation itself is still usable. */
export function SandboxNotice({ issue, backend, onOpenSettings, onDismiss }: {
  issue: SandboxIssue;
  backend?: SandboxCheck["supported_backend"];
  onOpenSettings: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const launcher = sandboxLauncherDisplay(backend);
  const configurePath = launcher && (issue === "missing" || issue === "path");
  return (
    <PersistentToast
      tone="info"
      icon={<ShieldAlert className="h-[15px] w-[15px] shrink-0 text-muted-foreground" aria-hidden />}
      message={t("settings.sandbox.notice.title")}
      detail={t(`settings.sandbox.notice.${issue}`, { launcher: launcher?.name ?? t("settings.sandbox.launcher") })}
      action={{
        label: configurePath
          ? t("settings.sandbox.notice.configurePath", { launcher: launcher.executable })
          : t("settings.sandbox.notice.openSettings"),
        run: onOpenSettings,
      }}
      secondaryAction={{ label: t("common.dismiss"), run: onDismiss }}
    />
  );
}

import { useTranslation } from "react-i18next";

import { PersistentToast } from "@/components/ui/toast";
import { PresetProviderIcon } from "@/components/thread/ModelPresetBadge";

/** A live fallback is informative, not a failed message or a changed preset. */
export function ModelFallbackNotice({ model, reauthProvider, reauthProviderLabel, onDismiss, onOpenSettings }: {
  model: string;
  reauthProvider?: string;
  reauthProviderLabel?: string;
  onDismiss: () => void;
  onOpenSettings?: () => void;
}) {
  const { t } = useTranslation();
  const message = reauthProviderLabel
    ? t("thread.composer.reauthNotice", {
      provider: reauthProviderLabel,
      defaultValue: "{{provider}} authorization expired. Please sign in again.",
    })
    : t("thread.composer.fallbackNotice", {
      model,
      defaultValue: "This response used a fallback model: {{model}}.",
    });

  return (
    <PersistentToast
      tone="info"
      icon={(
        <PresetProviderIcon
          provider={reauthProvider}
          label={reauthProviderLabel || model}
          testId="model-fallback-notice-logo"
          isHero={false}
        />
      )}
      message={message}
      detail={reauthProviderLabel
        ? t("thread.composer.reauthFallback", { defaultValue: "A fallback model handled this response." })
        : undefined}
      action={onOpenSettings ? {
        label: reauthProviderLabel
          ? t("thread.composer.reauthSettings", { defaultValue: "Open model settings" })
          : t("thread.composer.checkModelSettings", { defaultValue: "Check model settings" }),
        run: onOpenSettings,
      } : undefined}
      secondaryAction={{ label: t("common.dismiss"), run: onDismiss }}
    />
  );
}

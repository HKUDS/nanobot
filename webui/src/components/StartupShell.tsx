import { useTranslation } from "react-i18next";

import { SETTINGS_SECTION_KEYS } from "./settings/contracts";
import { readStartupLayout, StartupSkeleton, type StartupSurface } from "./StartupSkeleton";

export function StartupShell({ embedded = false, surface, existingChat }: {
  embedded?: boolean;
  surface?: StartupSurface;
  existingChat?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const layout = readStartupLayout(SETTINGS_SECTION_KEYS, i18n.resolvedLanguage ?? i18n.language);
  return <StartupSkeleton {...layout} embedded={embedded} surface={surface ?? layout.surface}
    existingChat={existingChat ?? layout.existingChat} label={t("app.loading.boot")} />;
}

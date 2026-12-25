import { useEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { LocalToastViewport, ToastProvider, useToast } from "@/components/ui/toast";

export function SystemSettingsScope({ scope, children }: { scope: string; children: ReactNode }) {
  if (useToast()) return <>{children}</>;
  return (
    <ToastProvider scopeKey={scope}>
      <LocalToastViewport surface="catalog" />
      {children}
    </ToastProvider>
  );
}

export function useSettingsError(key: string, message?: string | null, retry?: () => void) {
  const showToast = useToast();
  const { t } = useTranslation();
  useEffect(() => {
    if (!message || !showToast) return;
    const handle = showToast({
      tone: "error",
      message,
      dedupeKey: `settings:${key}`,
      action: retry ? { label: t("common.retry"), run: retry } : undefined,
    });
    return () => handle.dismiss();
  }, [key, message, retry, showToast, t]);
}

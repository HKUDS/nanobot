import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { currentLocale, setAppLanguage } from "@/i18n";
import { localeDirection, persistLocale, supportedLocales, type SupportedLocale } from "@/i18n/config";
import { cn } from "@/lib/utils";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/components/ui/toast";

export function useLanguageChange() {
  const { t } = useTranslation();
  const showToast = useToast();
  const [pendingLocale, setPendingLocale] = useState<SupportedLocale | null>(null);
  const requestId = useRef(0);

  const changeLanguage = useCallback(async (next: SupportedLocale) => {
    const id = ++requestId.current;
    setPendingLocale(next);
    try {
      await setAppLanguage(next);
    } catch {
      if (requestId.current !== id) return;
      showToast?.({
        tone: "error",
        dedupeKey: "i18n:language-load-failed",
        message: t("sidebar.language.loadFailed", {
          defaultValue: "Could not load language resources. Check your connection and try again.",
        }),
      });
    } finally {
      if (requestId.current === id) setPendingLocale(null);
    }
  }, [showToast, t]);

  return { pendingLocale, changeLanguage };
}

export function LanguageSwitcher({ className }: { className?: string }) {
  const { t } = useTranslation();
  const activeLocale = currentLocale();
  const { pendingLocale, changeLanguage } = useLanguageChange();
  return (
    <Select
      value={activeLocale}
      onValueChange={(value) => { void changeLanguage(value as SupportedLocale); }}
    >
      <SelectTrigger
        className={cn("min-w-40 rounded-full", className)}
        aria-label={t("sidebar.language.ariaLabel")}
        aria-busy={pendingLocale !== null || undefined}
      >
        <span className="flex min-w-0 items-center gap-1.5" lang={activeLocale} dir={localeDirection(activeLocale)}>
          {pendingLocale !== null ? <LoadingRing className="h-3.5 w-3.5 shrink-0" /> : null}
          <SelectValue />
        </span>
      </SelectTrigger>
      <SelectContent>
        {supportedLocales.map((option) => (
          <SelectItem
            key={option.code}
            value={option.code}
            lang={option.code}
            dir={localeDirection(option.code)}
            onPointerUp={(event) => {
              if (event.pointerType === "mouse" && option.code === currentLocale()) persistLocale(option.code);
            }}
            onClick={() => {
              if (option.code === currentLocale()) persistLocale(option.code);
            }}
            onKeyDown={(event) => {
              if (option.code !== currentLocale()) return;
              if (event.key === "Enter") persistLocale(option.code);
              if (event.key === " ") {
                // Radix prevents Space for selection but not for typeahead.
                queueMicrotask(() => { if (event.defaultPrevented) persistLocale(option.code); });
              }
            }}
          >{option.nativeLabel}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

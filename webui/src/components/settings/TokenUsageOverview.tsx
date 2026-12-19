import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { TokenUsageCard } from "@/components/settings/TokenUsageCard";
import { todayInTimeZone } from "@/components/settings/usage-activity";
import { settingsRevisits } from "@/lib/settings-revisits";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { fetchSettingsUsage } from "@/lib/api";
import type { SettingsPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

type Usage = NonNullable<SettingsPayload["usage"]>;
const POLL_MS = 5_000;

export function useUsagePolling({
  initialUsage,
  timeZone,
  details,
}: {
  initialUsage?: Usage;
  timeZone?: string;
  details: boolean;
}) {
  const { client, getToken } = useClient();
  const pageVisible = usePageVisibility();
  const visits = settingsRevisits(client);
  const day = todayInTimeZone(timeZone);
  const cache = useMemo(() => {
    const last = visits.usage;
    const overview = last && last.day === day && last.timeZone === timeZone ? last.data : initialUsage;
    return { overview, models: overview?.model_days_30d ? overview : undefined };
  }, [visits, initialUsage, timeZone, day]);
  const [usage, setUsage] = useState(cache.overview);
  const [loading, setLoading] = useState(() => !(details ? cache.models : cache.overview));
  const [error, setError] = useState(false);
  const previousDetails = useRef(details);
  const retryRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const cached = details ? (cache.models ?? cache.overview) : cache.overview;
    setUsage(cached);
    setLoading(details ? !cache.models : !cache.overview);
    if (details ? cache.models : cache.overview) setError(false);
  }, [cache, details]);

  useEffect(() => {
    const closingDetails = previousDetails.current && !details;
    previousDetails.current = details;
    if (!pageVisible) {
      retryRef.current = null;
      return;
    }
    if (details && cache.models) setUsage(cache.models);
    const controller = new AbortController();
    let refreshing = false;
    const refresh = async (interactive: boolean) => {
      if (refreshing) return;
      refreshing = true;
      const key = details ? "models" : "overview";
      const hasSnapshot = Boolean(cache[key]);
      if (interactive && !hasSnapshot) {
        setError(false);
        setLoading(true);
      }
      try {
        const next = await fetchSettingsUsage(getToken(), { details, cached: cache[key], signal: controller.signal });
        if (!controller.signal.aborted) {
          // Both responses contain totals. Never prefer an older summary over a newer detail read.
          visits.usage = { day, timeZone, data: next, expires: Date.now() + POLL_MS };
          cache.overview = next;
          cache.models = next.model_days_30d ? next : undefined;
          setUsage(next);
          setError(false);
        }
      } catch {
        // Keep the last telemetry snapshot during transient failures; surface an error whenever
        // the active view (`overview` or `models` details) has not loaded a snapshot yet.
        if (!controller.signal.aborted && !cache[key]) {
          setError(true);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
        refreshing = false;
      }
    };
    retryRef.current = () => { void refresh(true); };
    const onFocus = () => { void refresh(false); };
    const last = visits.usage;
    const fresh = last && last.data === (details ? cache.models : cache.overview) && last.expires > Date.now();
    if (!closingDetails && !fresh) void refresh(true);
    const interval = window.setInterval(() => void refresh(false), POLL_MS);
    window.addEventListener("focus", onFocus);
    return () => {
      retryRef.current = null;
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [cache, day, details, getToken, pageVisible, timeZone, visits]);

  const retry = useCallback(() => {
    retryRef.current?.();
  }, []);

  return { usage, loading, error, retry };
}

export function TokenUsageOverview({
  initialUsage,
  timeZone,
  onOpenUsagePage,
}: {
  initialUsage?: Usage;
  timeZone?: string;
  onOpenUsagePage?: () => void;
}) {
  const { t } = useTranslation();
  const [details, setDetails] = useState(false);
  const [errorDismissed, setErrorDismissed] = useState(false);
  const { usage, loading, error, retry } = useUsagePolling({ initialUsage, timeZone, details });

  useEffect(() => {
    if (!error) setErrorDismissed(false);
  }, [error]);

  const showErrorToast = !details && error && !usage && !errorDismissed;
  const handleRetry = useCallback(() => {
    setErrorDismissed(false);
    retry();
  }, [retry]);

  return (
    <>
      <LocalToastViewport surface="catalog">
        {showErrorToast ? (
          <PersistentToast
            tone="error"
            message={t("settings.usage.unavailable", { defaultValue: "Usage data is unavailable." })}
            action={{ label: t("common.retry", { defaultValue: "Retry" }), run: handleRetry }}
            secondaryAction={{ label: t("common.dismiss", { defaultValue: "Dismiss" }), run: () => setErrorDismissed(true) }}
          />
        ) : null}
      </LocalToastViewport>
      <TokenUsageCard
        usage={usage}
        timeZone={timeZone}
        loading={loading && !usage}
        unavailablePlaceholder={showErrorToast}
        detailsLoading={details && loading}
        detailsError={details && error}
        onRetryDetails={handleRetry}
        onDetailsOpenChange={setDetails}
        onOpenUsagePage={onOpenUsagePage}
      />
    </>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TokenUsageCard } from "@/components/settings/TokenUsageCard";
import { useUsageError } from "@/components/settings/TokenUsageStudio";
import { todayInTimeZone, type Usage } from "@/components/settings/usage-activity";
import { settingsRevisits } from "@/lib/settings-revisits";
import { LocalToastViewport } from "@/components/ui/toast";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { fetchSettingsUsage } from "@/lib/api";
import { useClient } from "@/providers/ClientProvider";

const POLL_MS = 5_000;

export interface UsageOptions {
  initialUsage?: Usage;
  timeZone?: string;
}

function snapshot(usage: Usage | undefined, details: boolean) {
  return details && !usage?.model_days_30d ? undefined : usage;
}

export function useUsagePolling({ initialUsage, timeZone, details }: UsageOptions & { details: boolean }) {
  const { client, getToken } = useClient();
  const pageVisible = usePageVisibility();
  const visits = settingsRevisits(client);
  const day = todayInTimeZone(timeZone);
  const cache = useMemo(() => {
    const last = visits.usage;
    return { usage: last && last.day === day && last.timeZone === timeZone ? last.data : initialUsage };
  }, [visits, initialUsage, timeZone, day]);
  const [usage, setUsage] = useState(cache.usage);
  const [loading, setLoading] = useState(() => !snapshot(cache.usage, details));
  const [error, setError] = useState(false);
  const previousDetails = useRef(details);
  const retryRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const ready = snapshot(cache.usage, details);
    setUsage(cache.usage);
    setLoading(!ready);
    if (ready) setError(false);
  }, [cache, details]);

  useEffect(() => {
    const closingDetails = previousDetails.current && !details;
    previousDetails.current = details;
    if (!pageVisible) return;
    const controller = new AbortController();
    const { signal } = controller;
    let refreshing = false;
    const refresh = async (interactive: boolean) => {
      if (refreshing) return;
      refreshing = true;
      const cached = snapshot(cache.usage, details);
      if (interactive && !cached) {
        setError(false);
        setLoading(true);
      }
      try {
        const next = await fetchSettingsUsage(getToken(), { details, cached, signal });
        if (signal.aborted) return;
        visits.usage = { day, timeZone, data: next, expires: Date.now() + POLL_MS };
        cache.usage = next;
        setUsage(next);
        setError(false);
      } catch {
        if (!signal.aborted && !cached) setError(true);
      } finally {
        if (!signal.aborted) setLoading(false);
        refreshing = false;
      }
    };
    retryRef.current = () => void refresh(true);
    const poll = () => void refresh(false);
    const last = visits.usage;
    const fresh = last && last.data === snapshot(cache.usage, details) && last.expires > Date.now();
    if (!closingDetails && !fresh) void refresh(true);
    const interval = window.setInterval(poll, POLL_MS);
    window.addEventListener("focus", poll);
    return () => {
      retryRef.current = null;
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", poll);
    };
  }, [cache, day, details, getToken, pageVisible, timeZone, visits]);

  const retry = useCallback(() => retryRef.current?.(), []);
  return { usage, loading, error, retry };
}

export function TokenUsageOverview({ onOpenUsagePage, ...options }: UsageOptions & { onOpenUsagePage?: () => void }) {
  const [details, setDetails] = useState(false);
  const { usage, loading, error, retry } = useUsagePolling({ ...options, details });
  const feedback = useUsageError(error, retry);
  const showError = !details && error && !usage && !feedback.dismissed;
  return (
    <>
      <LocalToastViewport surface="catalog">{showError && feedback.notice("overview")}</LocalToastViewport>
      <TokenUsageCard
        usage={usage}
        timeZone={options.timeZone}
        loading={loading && !usage}
        unavailablePlaceholder={showError}
        detailsLoading={details && loading}
        detailsError={details && error}
        onRetryDetails={feedback.retry}
        onDetailsOpenChange={setDetails}
        onOpenUsagePage={onOpenUsagePage}
      />
    </>
  );
}

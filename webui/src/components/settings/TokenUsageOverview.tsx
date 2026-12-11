import { useEffect, useMemo, useRef, useState } from "react";
import { TokenUsageCard } from "@/components/settings/TokenUsageCard";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { fetchSettingsUsage } from "@/lib/api";
import type { SettingsPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

type Usage = NonNullable<SettingsPayload["usage"]>;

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
  const [usage, setUsage] = useState(initialUsage);
  const [loading, setLoading] = useState(details && !initialUsage?.model_days_30d);
  const cache = useMemo<{ overview?: Usage; models?: Usage }>(
    () => ({
      overview: initialUsage,
      models: initialUsage?.model_days_30d ? initialUsage : undefined,
    }),
    [client, initialUsage, timeZone],
  );
  const previousDetails = useRef(details);

  useEffect(() => setUsage(details ? (cache.models ?? cache.overview) : cache.overview), [cache, details]);
  useEffect(() => {
    const closingDetails = previousDetails.current && !details;
    previousDetails.current = details;
    if (!pageVisible) return;
    if (details && cache.models) setUsage(cache.models);
    const controller = new AbortController();
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      const key = details ? "models" : "overview";
      if (details) setLoading(!cache.models);
      try {
        const next = await fetchSettingsUsage(getToken(), { details, cached: cache[key], signal: controller.signal });
        if (!controller.signal.aborted) {
          cache[key] = next;
          setUsage(next);
        }
      } catch {
        // Keep the last telemetry snapshot during transient failures.
      } finally {
        if (!controller.signal.aborted) setLoading(false);
        refreshing = false;
      }
    };
    if (!closingDetails) void refresh();
    const interval = window.setInterval(() => void refresh(), 5000);
    window.addEventListener("focus", refresh);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [cache, details, getToken, pageVisible]);

  return { usage, loading };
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
  const [details, setDetails] = useState(false);
  const { usage, loading } = useUsagePolling({ initialUsage, timeZone, details });
  return (
    <TokenUsageCard
      usage={usage}
      timeZone={timeZone}
      detailsLoading={loading}
      onDetailsOpenChange={setDetails}
      onOpenUsagePage={onOpenUsagePage}
    />
  );
}

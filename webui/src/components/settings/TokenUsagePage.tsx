import { useEffect, useMemo, useState } from "react";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { fetchSettingsUsage } from "@/lib/api";
import type { SettingsPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import { TokenUsageCard } from "@/components/settings/TokenUsageCard";
import { TokenUsageStudio } from "@/components/settings/TokenUsageStudio";

type Usage = NonNullable<SettingsPayload["usage"]>;

export function TokenUsagePage({
  initialUsage,
  timeZone,
}: {
  initialUsage?: Usage;
  timeZone?: string;
}) {
  const { client, getToken } = useClient();
  const pageVisible = usePageVisibility();
  const [usage, setUsage] = useState<Usage | undefined>(initialUsage);
  const [loading, setLoading] = useState(!initialUsage?.model_days_30d);
  const cache = useMemo<{ studio?: Usage }>(
    () => ({ studio: initialUsage?.model_days_30d ? initialUsage : undefined }),
    [client, initialUsage, timeZone],
  );

  useEffect(() => {
    setUsage(cache.studio ?? initialUsage);
  }, [cache, initialUsage]);

  useEffect(() => {
    if (!pageVisible) return;
    const controller = new AbortController();
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      if (!cache.studio) setLoading(true);
      try {
        const next = await fetchSettingsUsage(getToken(), {
          details: true,
          cached: cache.studio,
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          cache.studio = next;
          setUsage(next);
        }
      } catch {
        // Keep the last telemetry snapshot during transient failures.
      } finally {
        if (!controller.signal.aborted) setLoading(false);
        refreshing = false;
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 5000);
    window.addEventListener("focus", refresh);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [cache, getToken, pageVisible]);

  return (
    <div className="settings-stack select-none" data-testid="token-usage-page">
      <TokenUsageStudio
        usage={usage}
        timeZone={timeZone}
        loading={loading}
        activityCard={<TokenUsageCard usage={usage} timeZone={timeZone} variant="studio" />}
      />
    </div>
  );
}

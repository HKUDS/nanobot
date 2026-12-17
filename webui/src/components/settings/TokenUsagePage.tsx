import { TokenUsageCard } from "@/components/settings/TokenUsageCard";
import { useUsagePolling } from "@/components/settings/TokenUsageOverview";
import { TokenUsageStudio } from "@/components/settings/TokenUsageStudio";
import type { SettingsPayload } from "@/lib/types";

type Usage = NonNullable<SettingsPayload["usage"]>;

export function TokenUsagePage({
  initialUsage,
  timeZone,
}: {
  initialUsage?: Usage;
  timeZone?: string;
}) {
  const { usage, loading, error, retry } = useUsagePolling({ initialUsage, timeZone, details: true });
  return (
    <div className="settings-stack select-none" data-testid="token-usage-page">
      <TokenUsageStudio
        usage={usage}
        timeZone={timeZone}
        loading={loading}
        error={error}
        onRetry={retry}
        activityCard={<TokenUsageCard usage={usage} timeZone={timeZone} variant="studio" />}
      />
    </div>
  );
}

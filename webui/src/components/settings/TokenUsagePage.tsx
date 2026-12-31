import { TokenUsageCard } from "@/components/settings/TokenUsageCard";
import { useUsagePolling, type UsageOptions } from "@/components/settings/TokenUsageOverview";
import { TokenUsageStudio } from "@/components/settings/TokenUsageStudio";

export function TokenUsagePage(options: UsageOptions) {
  const { retry, ...state } = useUsagePolling({ ...options, details: true });
  return (
    <div className="settings-stack select-none" data-testid="token-usage-page">
      <TokenUsageStudio
        {...state}
        timeZone={options.timeZone}
        onRetry={retry}
        activityCard={<TokenUsageCard usage={state.usage} timeZone={options.timeZone} variant="studio" />}
      />
    </div>
  );
}

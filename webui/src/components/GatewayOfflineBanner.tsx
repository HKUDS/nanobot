import { Trans, useTranslation } from "react-i18next";
import { AlertTriangle } from "@/icons";
import { Button } from "@/components/ui/button";
import {
  GATEWAY_OFFLINE_BANNER_DELAY_MS,
  useGatewayOfflineState,
} from "@/hooks/useGatewayOfflineState";
import type { NanobotClient } from "@/lib/nanobot-client";

export function GatewayOfflineBanner({
  client,
  delayMs = GATEWAY_OFFLINE_BANNER_DELAY_MS,
}: {
  client: Pick<NanobotClient, "status" | "onStatus"> & Partial<Pick<NanobotClient, "reconnectNow" | "connect">>;
  delayMs?: number;
}) {
  const { t } = useTranslation();
  const { status, showBanner } = useGatewayOfflineState(client, delayMs);

  if (!showBanner) return null;

  const handleRetry = () => {
    if (typeof client.reconnectNow === "function") {
      client.reconnectNow();
    } else if (typeof client.connect === "function") {
      client.connect();
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="gateway-offline-banner"
      data-connection-status={status}
      className="z-30 flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs leading-5 text-foreground"
    >
      <span className="flex min-w-0 items-center gap-2">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        <span className="font-medium">{t("connection.offlineBannerTitle")}</span>
        <span className="text-muted-foreground">
          <Trans
            i18nKey="connection.offlineBannerHint"
            components={{
              code: (
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground" />
              ),
            }}
          />
        </span>
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={handleRetry}
        className="h-6 rounded-full border-amber-500/40 bg-background/80 px-2.5 text-xs font-medium hover:bg-background"
      >
        {t("connection.retryNow")}
      </Button>
    </div>
  );
}

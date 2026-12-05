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
    <div className="pointer-events-none fixed inset-x-3 top-14 z-40 flex justify-center [.native-host_&]:top-16">
      <div
        role="status"
        aria-live="polite"
        data-testid="gateway-offline-banner"
        data-connection-status={status}
        className="pointer-events-auto flex max-w-[min(calc(100vw-1.5rem),44rem)] flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-full border border-amber-500/35 bg-popover/95 px-4 py-1.5 text-xs leading-5 text-foreground shadow-[0_8px_24px_rgba(15,23,42,0.10)] backdrop-blur-md dark:shadow-[0_10px_28px_rgba(0,0,0,0.40)]"
      >
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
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
          className="h-6 shrink-0 rounded-full border-amber-500/40 bg-background/80 px-2.5 text-xs font-medium hover:bg-background"
        >
          {t("connection.retryNow")}
        </Button>
      </div>
    </div>
  );
}

import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useToast } from "@/components/ui/toast";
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
  const showToast = useToast();
  const { showBanner } = useGatewayOfflineState(client, delayMs);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if (!showBanner || !showToast) return;
    const controller = showToast({
      message: t("connection.offlineBannerTitle"),
      tone: "error",
      persistent: true,
      dedupeKey: "gateway-offline",
      details: {
        label: t("recovery.details"),
        render: () => (
          <div className="p-3 text-sm leading-6 text-muted-foreground">
            <Trans
              i18nKey="connection.offlineBannerHint"
              components={{
                code: (
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground" />
                ),
              }}
            />
          </div>
        ),
      },
      action: {
        label: t("connection.retryNow"),
        run: () => {
          if (typeof client.reconnectNow === "function") client.reconnectNow();
          else if (typeof client.connect === "function") client.connect();
          setRetryCount((count) => count + 1);
        },
      },
    });
    return () => controller.dismiss();
  }, [client, retryCount, showBanner, showToast, t]);

  return null;
}

import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import { useGatewayOfflineState } from "@/hooks/useGatewayOfflineState";
import type { NanobotClient } from "@/lib/nanobot-client";

export function GatewayOfflineBanner({
  client,
}: {
  client: Pick<NanobotClient, "status" | "onStatus"> & Partial<Pick<NanobotClient, "reconnectNow" | "connect">>;
}) {
  const { t } = useTranslation();
  const showToast = useToast();
  const { status, showBanner } = useGatewayOfflineState(client);
  const [retrying, setRetrying] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const showConnecting = retrying && status === "connecting";

  useEffect(() => {
    if (!showBanner || (retrying && status !== "connecting")) {
      setRetrying(false);
    }
  }, [retrying, showBanner, status]);

  useEffect(() => {
    if (!showBanner || !showToast) return;
    if (showConnecting) {
      const controller = showToast({
        message: t("connection.reconnecting"),
        tone: "info",
        icon: <LoadingRing className="size-3.5 shrink-0" />,
        persistent: true,
        dedupeKey: "gateway-offline",
      });
      return () => controller.dismiss();
    }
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
          if (client.status === "connecting") setRetrying(true);
        },
      },
    });
    return () => controller.dismiss();
  }, [client, retryCount, showBanner, showConnecting, showToast, t]);

  return null;
}

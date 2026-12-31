import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import { useGatewayOfflineState } from "@/hooks/useGatewayOfflineState";
import type { NanobotClient } from "@/lib/nanobot-client";

export function GatewayOfflineBanner({ client }: {
  client: Pick<NanobotClient, "status" | "onStatus"> & Partial<Pick<NanobotClient, "reconnectNow" | "connect">>;
}) {
  const { t } = useTranslation();
  const showToast = useToast();
  const { status, showBanner } = useGatewayOfflineState(client);
  const [retry, setRetry] = useState({ count: 0, connecting: false });
  const connecting = retry.connecting && status === "connecting";

  useEffect(() => {
    if (retry.connecting && (!showBanner || !connecting)) setRetry({ ...retry, connecting: false });
  }, [retry, showBanner, connecting]);

  useEffect(() => {
    if (!showBanner || !showToast) return;
    const persistent = { persistent: true, dedupeKey: "gateway-offline" };
    const controller = showToast(connecting ? {
      ...persistent, tone: "info", message: t("connection.reconnecting"),
      icon: <LoadingRing className="size-3.5 shrink-0" />,
    } : {
      ...persistent, tone: "error", message: t("connection.offlineBannerTitle"),
      details: {
        label: t("recovery.details"),
        render: () => (
          <div className="p-3 text-sm leading-6 text-muted-foreground">
            <Trans i18nKey="connection.offlineBannerHint" components={{
              code: <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground" />,
            }} />
          </div>
        ),
      },
      action: {
        label: t("connection.retryNow"),
        run: () => {
          if (typeof client.reconnectNow === "function") client.reconnectNow();
          else if (typeof client.connect === "function") client.connect();
          const connecting = client.status === "connecting";
          setRetry(prev => ({ count: prev.count + 1, connecting }));
        },
      },
    });
    return () => controller.dismiss();
  }, [client, retry.count, showBanner, connecting, showToast, t]);

  return null;
}

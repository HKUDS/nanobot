import { useEffect, useRef, useState } from "react";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ConnectionStatus } from "@/lib/types";

export const GATEWAY_OFFLINE_BANNER_DELAY_MS = 2_000;

export function isDisconnectedStatus(status: ConnectionStatus): boolean {
  return status === "reconnecting" || status === "closed" || status === "error";
}

/**
 * Tracks whether the gateway WebSocket is currently disconnected and whether
 * the outage has persisted past *delayMs* (default 2s) so brief reconnect blips
 * do not flash an offline banner.
 */
export function useGatewayOfflineState(
  client: Pick<NanobotClient, "status" | "onStatus">,
  delayMs: number = GATEWAY_OFFLINE_BANNER_DELAY_MS,
): {
  status: ConnectionStatus;
  disconnected: boolean;
  showBanner: boolean;
} {
  const [status, setStatus] = useState<ConnectionStatus>(client.status);
  const [bannerReady, setBannerReady] = useState(false);
  const wasDisconnectedRef = useRef(isDisconnectedStatus(client.status));

  useEffect(() => {
    wasDisconnectedRef.current = isDisconnectedStatus(client.status);
    setStatus(client.status);
    setBannerReady(false);
    return client.onStatus((next) => {
      if (next === "open") {
        wasDisconnectedRef.current = false;
      } else if (isDisconnectedStatus(next)) {
        wasDisconnectedRef.current = true;
      }
      setStatus(next);
    });
  }, [client]);

  const disconnected =
    isDisconnectedStatus(status)
    || (status === "connecting" && wasDisconnectedRef.current);

  useEffect(() => {
    if (!disconnected) {
      setBannerReady(false);
      return;
    }
    if (delayMs <= 0) {
      setBannerReady(true);
      return;
    }
    const timer = window.setTimeout(() => setBannerReady(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [disconnected, delayMs]);

  return {
    status,
    disconnected,
    showBanner: disconnected && bannerReady,
  };
}

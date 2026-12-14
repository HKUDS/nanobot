import { useEffect, useRef, useState } from "react";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ConnectionStatus } from "@/lib/types";

const GATEWAY_OFFLINE_BANNER_DELAY_MS = 2_000;

function isDisconnectedStatus(status: ConnectionStatus): boolean {
  return status === "reconnecting" || status === "closed" || status === "error";
}

function readBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Tracks whether the gateway WebSocket or browser network is currently offline
 * and whether the outage has persisted past 2s so brief
 * reconnect blips do not flash an offline banner.
 */
export function useGatewayOfflineState(
  client: Pick<NanobotClient, "status" | "onStatus">,
): {
  status: ConnectionStatus;
  disconnected: boolean;
  showBanner: boolean;
} {
  const [status, setStatus] = useState<ConnectionStatus>(client.status);
  const [browserOffline, setBrowserOffline] = useState<boolean>(readBrowserOffline);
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

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOffline = () => setBrowserOffline(true);
    const handleOnline = () => setBrowserOffline(false);
    setBrowserOffline(readBrowserOffline());
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  const disconnected =
    browserOffline
    || isDisconnectedStatus(status)
    || (status === "connecting" && wasDisconnectedRef.current);

  useEffect(() => {
    if (!disconnected) {
      setBannerReady(false);
      return;
    }
    const timer = window.setTimeout(() => setBannerReady(true), GATEWAY_OFFLINE_BANNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [disconnected]);

  return {
    status,
    disconnected,
    showBanner: disconnected && bannerReady,
  };
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { usePageVisibility } from "@/hooks/usePageVisibility";
import {
  cancelChannelConnect,
  pollChannelConnect,
  startChannelConnect,
} from "@/lib/api";
import type {
  ChannelConnectPayload,
  NanobotFeaturesPayload,
} from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

import {
  ChannelQrConnectFlowView,
  type ChannelQrConnectFlowViewProps,
  type ChannelQrConnectLabels,
  type ChannelQrConnectPendingContext,
} from "./ChannelQrConnectFlowView";

export function ChannelQrConnectFlow({
  channelName,
  startParams = {},
  idleLabel,
  connectRequestId,
  forceOnRepeat = false,
  connected = false,
  autoStart = false,
  minimalPending = false,
  showQrCode = true,
  cancelWhenHidden = false,
  labels,
  onFeaturesUpdate,
  pausePolling,
  renderPending,
  resolveMessage,
  suppressSucceeded = false,
  onActiveChange,
  renderActions,
  renderView,
}: {
  channelName: string;
  startParams?: Readonly<Record<string, string | boolean>>;
  idleLabel?: string;
  connectRequestId?: number;
  forceOnRepeat?: boolean;
  connected?: boolean;
  autoStart?: boolean;
  minimalPending?: boolean;
  /** Browser-based authorization can reuse the flow without generating or showing a QR code. */
  showQrCode?: boolean;
  /** Cancels any active pending session when switched to a manual entry mode. */
  cancelWhenHidden?: boolean;
  labels: ChannelQrConnectLabels;
  onFeaturesUpdate: (payload: NanobotFeaturesPayload) => void;
  pausePolling?: (payload: ChannelConnectPayload) => boolean;
  renderPending?: (context: ChannelQrConnectPendingContext) => ReactNode;
  resolveMessage?: (payload: ChannelConnectPayload) => string | undefined;
  suppressSucceeded?: boolean;
  onActiveChange?: (active: boolean) => void;
  renderActions?: (connectButton: ReactNode) => ReactNode;
  renderView?: (props: ChannelQrConnectFlowViewProps) => ReactNode;
}) {
  const { client } = useClient();
  const pageVisible = usePageVisibility();
  const [connect, setConnect] = useState<ChannelConnectPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{
    action: NonNullable<ChannelQrConnectFlowViewProps["errorAction"]>;
    message: string;
  } | null>(null);
  const handledRequestId = useRef(0);
  const autoStarted = useRef(false);
  const pollInFlight = useRef(false);
  const mountedRef = useRef(true);
  const clientRef = useRef(client);
  clientRef.current = client;
  const onFeaturesUpdateRef = useRef(onFeaturesUpdate);
  onFeaturesUpdateRef.current = onFeaturesUpdate;
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;
  const startParamsRef = useRef(startParams);
  startParamsRef.current = startParams;
  const activeSessionRef = useRef<{ channelName: string; sessionId: string } | null>(null);
  const prevCancelWhenHiddenRef = useRef(cancelWhenHidden);

  const pending = connect?.status === "pending";
  activeSessionRef.current = pending && connect?.session_id
    ? { channelName, sessionId: connect.session_id }
    : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const active = activeSessionRef.current;
      if (!active) return;
      activeSessionRef.current = null;
      void cancelChannelConnect(
        clientRef.current,
        active.channelName,
        active.sessionId,
      ).catch(() => {});
    };
  }, []);

  useEffect(() => {
    onActiveChangeRef.current?.(pending || busy);
  }, [pending, busy]);
  const pollingPaused = Boolean(connect && pausePolling?.(connect));
  useEffect(() => {
    if (
      !connect?.session_id
      || connect.status !== "pending"
      || pollingPaused
      || !pageVisible
    ) return;
    let cancelled = false;
    const sessionId = connect.session_id;
    const poll = async () => {
      if (pollInFlight.current) return;
      pollInFlight.current = true;
      try {
        const payload = await pollChannelConnect(
          client,
          channelName,
          sessionId,
        );
        const stillCurrentSession = mountedRef.current
          && activeSessionRef.current?.sessionId === sessionId;
        // Never discard a one-shot terminal response (e.g. succeeded) for the active session.
        if (cancelled && !(stillCurrentSession && payload.status !== "pending")) return;
        if (!mountedRef.current) return;
        if (payload.status !== "pending") {
          activeSessionRef.current = null;
        }
        setConnect((current) => ({
          ...(current ?? payload),
          ...payload,
          qr_url: payload.qr_url ?? current?.qr_url,
        }));
        if (payload.nanobot_features) {
          onFeaturesUpdateRef.current(payload.nanobot_features);
        }
        setError((current) => payload.status !== "pending" || current?.action === "poll" ? null : current);
      } catch (err) {
        if (!cancelled && mountedRef.current) setError((current) => current?.action === "cancel"
          ? current : { action: "poll", message: (err as Error).message });
      } finally {
        pollInFlight.current = false;
      }
    };
    const initial = window.setTimeout(() => void poll(), 900);
    const interval = window.setInterval(
      () => void poll(),
      Math.max(2500, connect.interval_ms ?? 5000),
    );
    return () => {
      cancelled = true;
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [
    channelName,
    client,
    connect?.interval_ms,
    connect?.session_id,
    connect?.status,
    pageVisible,
    pollingPaused,
  ]);

  const start = useCallback(async (force = false) => {
    setBusy(true);
    setError(null);
    try {
      const payload = await startChannelConnect(client, channelName, {
        ...startParamsRef.current,
        ...(force ? { force: true } : {}),
      });
      if (!mountedRef.current) {
        if (payload.status === "pending" && payload.session_id) {
          void cancelChannelConnect(client, channelName, payload.session_id).catch(() => {});
        }
        return;
      }
      if (payload.status === "pending" && payload.session_id) {
        activeSessionRef.current = { channelName, sessionId: payload.session_id };
      } else {
        activeSessionRef.current = null;
      }
      setConnect(payload);
      if (payload.nanobot_features) {
        onFeaturesUpdateRef.current(payload.nanobot_features);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError({ action: "start", message: (err as Error).message });
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, [channelName, client]);

  useEffect(() => {
    const requested = Boolean(connectRequestId && connectRequestId !== handledRequestId.current);
    if (!requested && !(autoStart && !autoStarted.current)) return;
    handledRequestId.current = connectRequestId ?? 0;
    autoStarted.current = true;
    void start();
  }, [autoStart, connectRequestId, start]);

  const cancel = useCallback(async () => {
    const sessionId = activeSessionRef.current?.sessionId ?? connect?.session_id;
    if (!sessionId) {
      activeSessionRef.current = null;
      setConnect(null);
      return;
    }
    setBusy(true);
    try {
      const payload = await cancelChannelConnect(
        client,
        channelName,
        sessionId,
      );
      if (!mountedRef.current) return;
      activeSessionRef.current = null;
      setConnect(payload);
      setError(null);
    } catch (err) {
      if (mountedRef.current) {
        setError({ action: "cancel", message: (err as Error).message });
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, [channelName, client, connect?.session_id]);

  useEffect(() => {
    const enteredHidden = cancelWhenHidden && !prevCancelWhenHiddenRef.current;
    prevCancelWhenHiddenRef.current = cancelWhenHidden;
    if (enteredHidden && pending && connect?.session_id) {
      void cancel();
    }
  }, [cancelWhenHidden, pending, connect?.session_id, cancel]);

  const submitPoll = async (
    params: Readonly<Record<string, string>> = {},
  ): Promise<ChannelConnectPayload | null> => {
    if (!connect?.session_id) return null;
    setBusy(true);
    setError(null);
    try {
      const payload = await pollChannelConnect(
        client,
        channelName,
        connect.session_id,
        params,
      );
      if (!mountedRef.current) return payload;
      if (payload.status !== "pending") {
        activeSessionRef.current = null;
      }
      setConnect((current) => ({
        ...(current ?? payload),
        ...payload,
        qr_url: payload.qr_url ?? current?.qr_url,
      }));
      if (payload.nanobot_features) {
        onFeaturesUpdateRef.current(payload.nanobot_features);
      }
      if (payload.status !== "pending") {
        setError(null);
      }
      return payload;
    } catch (err) {
      if (mountedRef.current) {
        setError({ action: "poll", message: (err as Error).message });
      }
      return null;
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const viewProps: ChannelQrConnectFlowViewProps = {
    connect,
    busy,
    error: error?.message ?? null,
    errorAction: error?.action,
    onStart: () => void start(forceOnRepeat && (pending || connected || connect?.status === "succeeded")),
    onCancel: () => void cancel(),
    onPoll: submitPoll,
    idleLabel,
    connected,
    autoStart,
    minimalPending,
    showQrCode,
    labels,
    renderPending,
    resolveMessage,
    suppressSucceeded,
    renderActions,
  };
  return renderView ? renderView(viewProps) : <ChannelQrConnectFlowView {...viewProps} />;
}

import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { cancelChannelConnect, pollChannelConnect, startChannelConnect } from "@/lib/api";
import type { ChannelConnectPayload, NanobotFeaturesPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import { ChannelQrConnectFlowView, type ChannelQrConnectFlowViewProps } from "./ChannelQrConnectFlowView";

type Action = NonNullable<ChannelQrConnectFlowViewProps["errorAction"]>;
type FlowProps = Omit<ChannelQrConnectFlowViewProps,
  "connect" | "busy" | "error" | "errorAction" | "onStart" | "onCancel" | "onPoll"
> & {
  channelName: string;
  startParams?: Readonly<Record<string, string | boolean>>;
  connectRequestId?: number;
  forceOnRepeat?: boolean;
  cancelWhenHidden?: boolean;
  onFeaturesUpdate: (payload: NanobotFeaturesPayload) => void;
  pausePolling?: (payload: ChannelConnectPayload) => boolean;
  onActiveChange?: (active: boolean) => void;
  renderView?: (props: ChannelQrConnectFlowViewProps) => ReactNode;
};

export function ChannelQrConnectFlow({
  channelName, startParams, connectRequestId, forceOnRepeat, cancelWhenHidden = false,
  onFeaturesUpdate, pausePolling, onActiveChange, renderView, ...view
}: FlowProps) {
  const { client } = useClient();
  const pageVisible = usePageVisibility();
  const [connect, setConnect] = useState<ChannelConnectPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ action: Action; message: string } | null>(null);
  const handled = useRef<number | null>(null);
  const wasHidden = useRef(cancelWhenHidden);
  const pollInFlight = useRef(false);
  const active = useRef<{ id: string; release: () => void } | undefined>(undefined);
  const mounted = useRef(true);
  const update = useRef(onFeaturesUpdate);
  update.current = onFeaturesUpdate;
  const pending = connect?.status === "pending";
  const sessionId = pending ? connect.session_id : undefined;
  const polling = Boolean(connect && !pausePolling?.(connect) && sessionId && pageVisible);
  const interval = connect?.interval_ms;

  function release(id: string) {
    void cancelChannelConnect(client, channelName, id).catch(() => {});
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.release();
      active.current = undefined;
    };
  }, []);

  useEffect(() => { onActiveChange?.(pending || busy); }, [pending, busy]);

  function accept(action: Action, payload: ChannelConnectPayload) {
    const id = payload.session_id;
    // Cleanup belongs to the client and channel which issued the invitation.
    active.current = payload.status === "pending" && id ? { id, release: () => release(id) } : undefined;
    setConnect((current) => action === "poll" ? {
      ...current, ...payload, qr_url: payload.qr_url ?? current?.qr_url,
    } : payload);
    if (action !== "cancel" && payload.nanobot_features) update.current(payload.nanobot_features);
    // A healthy pending poll should not hide a failed cancellation.
    setError((current) => action === "poll" && payload.status === "pending" && current?.action !== "poll"
      ? current : null);
  }

  useEffect(() => {
    if (!polling || !sessionId) return;
    let stopped = false;
    const poll = async () => {
      if (pollInFlight.current) return;
      pollInFlight.current = true;
      try {
        const payload = await pollChannelConnect(client, channelName, sessionId);
        // Accept a terminal result after visibility changes, never after session replacement.
        if (active.current?.id === sessionId && (!stopped || payload.status !== "pending")) accept("poll", payload);
      } catch (err) {
        if (!stopped && active.current?.id === sessionId) {
          setError((current) => current?.action === "cancel" ? current : { action: "poll", message: (err as Error).message });
        }
      } finally {
        pollInFlight.current = false;
      }
    };
    const initial = window.setTimeout(poll, 900);
    const timer = window.setInterval(poll, Math.max(2500, interval ?? 5000));
    return () => {
      stopped = true;
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [channelName, client, interval, sessionId, polling]);

  async function request(action: Action, send: () => Promise<ChannelConnectPayload>) {
    setBusy(true);
    if (action !== "cancel") setError(null);
    try {
      const payload = await send();
      if (mounted.current) accept(action, payload);
      else if (action === "start" && payload.status === "pending" && payload.session_id) release(payload.session_id);
      return payload;
    } catch (err) {
      if (mounted.current) setError({ action, message: (err as Error).message });
      return null;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function start(force = false) {
    void request("start", () => startChannelConnect(client, channelName, {
      ...startParams, ...(force ? { force: true } : {}),
    }));
  }
  function cancel() {
    const id = active.current?.id ?? connect?.session_id;
    if (id) void request("cancel", () => cancelChannelConnect(client, channelName, id));
    else setConnect(null);
  }

  useEffect(() => {
    const requested = connectRequestId && handled.current !== connectRequestId;
    if (!requested && !(view.autoStart && handled.current === null)) return;
    handled.current = connectRequestId ?? 0;
    start();
  }, [view.autoStart, connectRequestId]);
  useEffect(() => {
    if (cancelWhenHidden && !wasHidden.current && sessionId) cancel();
    wasHidden.current = cancelWhenHidden;
  }, [cancelWhenHidden, sessionId]);

  const repeat = pending || view.connected || connect?.status === "succeeded";
  const viewProps: ChannelQrConnectFlowViewProps = {
    labels: view.labels,
    idleLabel: view.idleLabel,
    connected: view.connected ?? false,
    autoStart: view.autoStart ?? false,
    minimalPending: view.minimalPending ?? false,
    showQrCode: view.showQrCode ?? true,
    suppressSucceeded: view.suppressSucceeded ?? false,
    renderPending: view.renderPending,
    resolveMessage: view.resolveMessage,
    renderActions: view.renderActions,
    connect, busy, error: error?.message ?? null, errorAction: error?.action,
    onStart: () => start(forceOnRepeat && repeat),
    onCancel: cancel,
    onPoll: (params) => connect?.session_id
      ? request("poll", () => pollChannelConnect(client, channelName, connect.session_id, params))
      : Promise.resolve(null),
  };
  return renderView ? renderView(viewProps) : <ChannelQrConnectFlowView {...viewProps} />;
}

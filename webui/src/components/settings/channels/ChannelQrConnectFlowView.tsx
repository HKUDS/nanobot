import { useEffect, useState, type ReactNode } from "react";
import { m } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Check, CircleAlert, Clock, RefreshCw, RotateCcw, X } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { AnimatedPresencePanel, BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import type { ChannelConnectPayload } from "@/lib/types";
import { cn } from "@/lib/utils";
import { channelValidationMessage } from "./validationMessages";

export type ChannelQrConnectLabels = {
  qrAlt?: string;
  scanTitle: string;
  scanDescription: string;
  waiting: string;
  connected: string;
  stopped: string;
  expired?: string;
  failed?: string;
  connecting: string;
  scanAgain: string;
  connect: string;
};

export type ChannelQrConnectPendingContext = {
  connect: ChannelConnectPayload;
  busy: boolean;
  poll: (params?: Readonly<Record<string, string>>) => Promise<ChannelConnectPayload | null>;
};

export type ChannelQrConnectFlowViewProps = {
  connect: ChannelConnectPayload | null;
  busy: boolean;
  error: string | null;
  errorAction?: "start" | "poll" | "cancel";
  onStart: () => void;
  onCancel: () => void;
  onPoll: ChannelQrConnectPendingContext["poll"];
  idleLabel?: string;
  connected?: boolean;
  autoStart?: boolean;
  minimalPending?: boolean;
  showQrCode?: boolean;
  labels: ChannelQrConnectLabels;
  renderPending?: (context: ChannelQrConnectPendingContext) => ReactNode;
  resolveMessage?: (payload: ChannelConnectPayload) => string | undefined;
  suppressSucceeded?: boolean;
  renderActions?: (connectButton: ReactNode) => ReactNode;
};

function useQrImage(url?: string) {
  const [image, setImage] = useState<string | null>("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!url) {
      setImage("");
      return;
    }
    let cancelled = false;
    setImage((previous) => previous ?? "");
    void import("qrcode").then(async ({ default: QRCode }) => {
      if (cancelled) return;
      const data = await QRCode.toDataURL(url, {
        width: 184,
        margin: 1,
        color: { dark: "#111827", light: "#ffffff" },
      });
      if (!cancelled) setImage(data);
    }).catch(() => {
      if (!cancelled) setImage(null);
    });
    return () => { cancelled = true; };
  }, [url, attempt]);
  return { image, failed: image === null, retry: () => setAttempt((value) => value + 1) };
}

export function ChannelQrConnectFlowView({
  connect, busy, error, onStart, onCancel, onPoll, idleLabel, connected, autoStart, minimalPending,
  showQrCode = true, labels, renderPending, resolveMessage, suppressSucceeded, renderActions,
}: ChannelQrConnectFlowViewProps) {
  const { t } = useTranslation();
  const allowed = useMotionAllowed();
  const qr = useQrImage(showQrCode ? connect?.qr_url : undefined);
  const pending = connect?.status === "pending";
  const starting = autoStart && busy && !connect;
  const succeeded = !pending && (connected || connect?.status === "succeeded");
  const terminal = connect?.status === "failed" || connect?.status === "expired"
    || (connect?.status === "cancelled" && !connected);
  const message = connect
    ? resolveMessage?.(connect) ?? (connect.message ? channelValidationMessage(connect.message, t) : undefined)
    : undefined;
  const TerminalIcon = connect?.status === "expired" ? Clock : connect?.status === "failed" ? CircleAlert : X;
  const terminalTone = connect?.status === "failed"
    ? "text-destructive"
    : connect?.status === "expired"
      ? "text-amber-700 dark:text-amber-300"
      : "text-muted-foreground";
  const terminalFallback = connect?.status === "expired"
    ? (labels.expired ?? labels.stopped)
    : connect?.status === "failed"
      ? (labels.failed ?? labels.stopped)
      : labels.stopped;
  const stopped = terminal && (
    <div role="status" className={cn("flex items-start gap-2 text-caption", terminalTone)}>
      <TerminalIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">{message || terminalFallback}</span>
    </div>
  );
  const button = { type: "button", size: "sm", disabled: busy } as const;

  function pendingView(session: ChannelConnectPayload) {
    const minimal = minimalPending && showQrCode;
    const custom = renderPending?.({ connect: session, busy, poll: onPoll });
    const waiting = !showQrCode || qr.image ? labels.waiting
      : !session.qr_url && message ? message : labels.connecting;
    return (
      <div className={cn(minimal ? "flex min-h-[228px] flex-col items-center justify-center gap-4 py-4"
        : "grid items-center gap-4 py-2", !minimal && showQrCode && "sm:grid-cols-[auto_minmax(0,1fr)]")}>
        {showQrCode && (
          <div className={cn("grid h-[196px] w-[196px] place-items-center rounded-control bg-background",
            minimal ? "shadow-[inset_0_0_0_1px_oklch(0_0_0/0.1)] dark:shadow-[inset_0_0_0_1px_oklch(1_0_0/0.1)]"
              : "border border-border/60")}>
            <BlurMorph contentKey={qr.image ? "qr" : qr.failed ? "qr-error" : "loading"}
              variant="block" className="grid place-items-center">
              {qr.image ? (
                <img src={qr.image} alt={labels.qrAlt ?? labels.scanTitle} className="h-[184px] w-[184px]" />
              ) : qr.failed ? (
                <div role="alert" className="flex flex-col items-center gap-2 px-3 text-center text-caption text-destructive">
                  <CircleAlert className="h-5 w-5 shrink-0" aria-hidden />
                  <span>{t("settings.channels.qrLoadFailed", "Could not render QR code.")}</span>
                  <Button type="button" size="sm" variant="outline" onClick={qr.retry}>
                    {t("settings.channels.retry", "Retry")}
                  </Button>
                </div>
              ) : <LoadingRing className="h-5 w-5 text-muted-foreground" />}
            </BlurMorph>
          </div>
        )}
        {minimal ? <AnimatedPresencePanel open={Boolean(custom)}>{custom}</AnimatedPresencePanel> : (
          <div className="flex min-w-0 flex-col justify-center">
            <div className="text-ui-heading text-foreground">{labels.scanTitle}</div>
            {labels.scanDescription && <p className="mt-1 text-caption text-muted-foreground">{labels.scanDescription}</p>}
            <BlurMorph contentKey={custom ? "custom-pending" : "default-pending"} variant="block">
              {custom ?? (!qr.failed && (
                <div role="status" className="mt-3 flex items-center gap-2 text-caption text-muted-foreground">
                  <LoadingRing className="h-3.5 w-3.5" />
                  <BlurMorph contentKey={waiting} className="justify-start">{waiting}</BlurMorph>
                </div>
              ))}
            </BlurMorph>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              {showQrCode && (
                <Button {...button} variant="ghost" onClick={() => onStart()}>
                  <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5 transition-transform", busy && "motion-safe:animate-spin")} aria-hidden />
                  {t("common.refresh", "Refresh")}
                </Button>
              )}
              <Button {...button} variant="outline" onClick={() => onCancel()}>
                {t("settings.actions.cancel", "Cancel")}
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  }

  const success = succeeded && !suppressSucceeded;
  const stage = starting ? "starting" : pending ? (minimalPending && showQrCode ? "pending-minimal" : "pending")
    : success ? "succeeded" : terminal ? `terminal:${connect?.status}` : null;
  const check = <Check className="h-3.5 w-3.5" aria-hidden />;
  const renderActionRow = renderActions ?? ((children: ReactNode) => (
    <div className="flex flex-wrap justify-end gap-2">{children}</div>
  ));
  return (
    <div className="mt-3 space-y-3">
      {stage && (
        <BlurMorph contentKey={stage} variant="block">
          {starting ? (
            <div role="status" className="flex min-h-[228px] flex-col items-center justify-center gap-3 text-muted-foreground">
              <LoadingRing className="h-5 w-5" />
              <span className="text-caption">{labels.connecting}</span>
            </div>
          ) : pending ? pendingView(connect) : success ? (
            <div role="status" className="flex items-center gap-2 text-caption text-emerald-700 dark:text-emerald-200">
              {allowed ? (
                <m.span initial={{ scale: 0.45, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
                  transition={MOTION_SPRINGS.bouncy} className="inline-flex shrink-0">
                  {check}
                </m.span>
              ) : check}
              {message ?? labels.connected}
            </div>
          ) : stopped}
        </BlurMorph>
      )}
      <AnimatedPresencePanel open={terminal && success}>{success && stopped}</AnimatedPresencePanel>
      <AnimatedPresencePanel open={Boolean(error)}>
        {error && (
          <div role="alert" className="flex items-start gap-2 text-caption text-destructive">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}
      </AnimatedPresencePanel>
      {!pending && !starting && renderActionRow(
        <Button {...button} variant="outline" onClick={() => onStart()}>
          {busy ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
            : succeeded ? <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden /> : null}
          {succeeded ? labels.scanAgain : idleLabel ?? labels.connect}
        </Button>,
      )}
    </div>
  );
}

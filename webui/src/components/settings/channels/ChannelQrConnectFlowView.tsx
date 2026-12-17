import { useEffect, useState, type ReactNode } from "react";
import { motion } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Check, CircleAlert, Clock, RefreshCw, RotateCcw, X } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import {
  AnimatedPresencePanel,
  BlurMorph,
  useMotionAllowed,
} from "@/components/ui/motion-primitives";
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
  connecting: string;
  scanAgain: string;
  connect: string;
};

export type ChannelQrConnectPendingContext = {
  connect: ChannelConnectPayload;
  busy: boolean;
  poll: (
    params?: Readonly<Record<string, string>>,
  ) => Promise<ChannelConnectPayload | null>;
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

export function ChannelQrConnectFlowView({
  connect,
  busy,
  error,
  onStart,
  onCancel,
  onPoll,
  idleLabel,
  connected = false,
  autoStart = false,
  minimalPending = false,
  showQrCode = true,
  labels,
  renderPending,
  resolveMessage,
  suppressSucceeded = false,
  renderActions,
}: ChannelQrConnectFlowViewProps) {
  const { t } = useTranslation();
  const allowed = useMotionAllowed();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [qrError, setQrError] = useState(false);
  const [qrRetryNonce, setQrRetryNonce] = useState(0);
  const pending = connect?.status === "pending";
  const succeeded = !pending && (connected || connect?.status === "succeeded");
  const terminal = Boolean(
    connect && ["expired", "failed", "cancelled"].includes(connect.status)
    && !(connected && connect.status === "cancelled"),
  );
  const canStart = !pending && !busy;
  const TerminalIcon = connect?.status === "expired" ? Clock : connect?.status === "failed" ? CircleAlert : X;
  const displayMessage = connect
    ? resolveMessage?.(connect) ?? (connect.message ? channelValidationMessage(connect.message, t) : undefined)
    : undefined;
  const stageKey = autoStart && busy && !connect
    ? "starting"
    : pending && minimalPending && showQrCode
      ? "pending-minimal"
      : pending
        ? "pending"
        : succeeded && !suppressSucceeded
          ? "succeeded"
          : terminal
            ? `terminal:${connect?.status}`
            : "idle";

  useEffect(() => {
    const qrUrl = connect?.qr_url;
    if (!showQrCode || !qrUrl) {
      setQrDataUrl("");
      setQrError(false);
      return;
    }
    let cancelled = false;
    setQrError(false);
    void import("qrcode")
      .then(async ({ default: QRCode }) => {
        if (cancelled) return;
        const url = await QRCode.toDataURL(qrUrl, {
          width: 184,
          margin: 1,
          color: { dark: "#111827", light: "#ffffff" },
        });
        if (!cancelled) {
          setQrDataUrl(url);
          setQrError(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setQrDataUrl("");
          setQrError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [connect?.qr_url, showQrCode, qrRetryNonce]);

  const renderActionRow = renderActions ?? ((connectButton: ReactNode) => (
    <div className="flex flex-wrap justify-end gap-2">{connectButton}</div>
  ));

  const qrSurface = (
    <BlurMorph
      contentKey={qrDataUrl ? "qr" : qrError ? "qr-error" : "loading"}
      variant="block"
      className="grid place-items-center"
    >
      {qrDataUrl ? (
        <img
          src={qrDataUrl}
          alt={labels.qrAlt ?? labels.scanTitle}
          className="h-[184px] w-[184px]"
        />
      ) : qrError ? (
        <div role="alert" className="flex flex-col items-center gap-2 px-3 text-center text-caption text-destructive">
          <CircleAlert className="h-5 w-5 shrink-0" aria-hidden />
          <span>{tx("settings.channels.qrLoadFailed", "Could not render QR code.")}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setQrRetryNonce((count) => count + 1)}
          >
            {tx("settings.channels.retry", "Retry")}
          </Button>
        </div>
      ) : (
        <LoadingRing className="h-5 w-5 text-muted-foreground" />
      )}
    </BlurMorph>
  );

  return (
    <div className="mt-3 space-y-3">
      {stageKey !== "idle" ? (
        <BlurMorph contentKey={stageKey} variant="block">
          {stageKey === "starting" ? (
            <div role="status" className="flex min-h-[228px] flex-col items-center justify-center gap-3 text-muted-foreground">
              <LoadingRing className="h-5 w-5" />
              <span className="text-caption">{labels.connecting}</span>
            </div>
          ) : stageKey === "pending-minimal" && connect ? (
            (() => {
              const customPending = renderPending?.({ connect, busy, poll: onPoll });
              return (
                <div className="flex min-h-[228px] flex-col items-center justify-center gap-4 py-4">
                  <div className="grid h-[196px] w-[196px] place-items-center rounded-control bg-background shadow-[inset_0_0_0_1px_oklch(0_0_0/0.1)] dark:shadow-[inset_0_0_0_1px_oklch(1_0_0/0.1)]">
                    {qrSurface}
                  </div>
                  <AnimatedPresencePanel open={Boolean(customPending)}>
                    {customPending}
                  </AnimatedPresencePanel>
                </div>
              );
            })()
          ) : stageKey === "pending" && connect ? (
            (() => {
              const customPending = renderPending?.({ connect, busy, poll: onPoll });
              return (
                <div className={`grid items-center gap-4 py-2 ${showQrCode ? "sm:grid-cols-[auto_minmax(0,1fr)]" : ""}`}>
                  {showQrCode ? (
                    <div className="grid h-[196px] w-[196px] place-items-center rounded-control border border-border/60 bg-background">
                      {qrSurface}
                    </div>
                  ) : null}
                  <div className="flex min-w-0 flex-col justify-center">
                    <div className="text-ui-heading text-foreground">
                      {labels.scanTitle}
                    </div>
                    {labels.scanDescription ? (
                      <p className="mt-1 text-caption text-muted-foreground">{labels.scanDescription}</p>
                    ) : null}
                    <BlurMorph contentKey={customPending ? "custom-pending" : "default-pending"} variant="block">
                      {customPending ?? (qrError ? null : (() => {
                        const pendingStatusLabel = !showQrCode || qrDataUrl
                          ? labels.waiting
                          : !connect.qr_url && displayMessage
                            ? displayMessage
                            : labels.connecting;
                        return (
                          <div role="status" className="mt-3 flex items-center gap-2 text-caption text-muted-foreground">
                            <LoadingRing className="h-3.5 w-3.5" />
                            <BlurMorph
                              contentKey={pendingStatusLabel}
                              className="justify-start"
                            >
                              {pendingStatusLabel}
                            </BlurMorph>
                          </div>
                        );
                      })())}
                    </BlurMorph>
                    <div className="mt-4 flex flex-wrap justify-end gap-2">
                      {showQrCode ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => onStart()}
                          disabled={busy}
                        >
                          <RefreshCw
                            className={cn(
                              "mr-1.5 h-3.5 w-3.5 transition-transform",
                              busy && "motion-safe:animate-spin",
                            )}
                            aria-hidden
                          />
                          {tx("common.refresh", "Refresh")}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => onCancel()}
                        disabled={busy}
                      >
                        {tx("settings.actions.cancel", "Cancel")}
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })()
          ) : stageKey === "succeeded" ? (
            <div role="status" className="flex items-center gap-2 text-caption text-emerald-700 dark:text-emerald-200">
              {allowed ? (
                <motion.span
                  initial={{ scale: 0.45, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={MOTION_SPRINGS.bouncy}
                  className="inline-flex shrink-0"
                >
                  <Check className="h-3.5 w-3.5" aria-hidden />
                </motion.span>
              ) : (
                <Check className="h-3.5 w-3.5" aria-hidden />
              )}
              {displayMessage ?? labels.connected}
            </div>
          ) : terminal ? (
            <div role="status" className="flex items-center gap-2 text-caption text-muted-foreground">
              <TerminalIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
              {displayMessage || labels.stopped}
            </div>
          ) : null}
        </BlurMorph>
      ) : null}

      <AnimatedPresencePanel open={Boolean(terminal && succeeded && !suppressSucceeded)}>
        {terminal && succeeded && !suppressSucceeded ? (
          <div role="status" className="flex items-center gap-2 text-caption text-muted-foreground">
            <TerminalIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
            {displayMessage || labels.stopped}
          </div>
        ) : null}
      </AnimatedPresencePanel>

      <AnimatedPresencePanel open={Boolean(error)}>
        {error ? (
          <div role="alert" className="flex items-center gap-2 text-caption text-destructive">
            <CircleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />
            {error}
          </div>
        ) : null}
      </AnimatedPresencePanel>

      {!pending && !(autoStart && busy && !connect) ? renderActionRow(
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => onStart()}
          disabled={!canStart}
        >
          {busy ? (
            <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
          ) : succeeded ? (
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          ) : null}
          {pending
            ? labels.connecting
            : succeeded
              ? labels.scanAgain
              : idleLabel ?? labels.connect}
        </Button>
      ) : null}
    </div>
  );
}

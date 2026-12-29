import { useCallback, useEffect, useRef } from "react";
import { ExternalLink } from "@/icons";
import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import { ChannelQrConnectFlowView, type ChannelQrConnectFlowViewProps, type ChannelQrConnectLabels } from "@/components/settings/channels/ChannelQrConnectFlowView";
import { channelValidationMessage } from "@/components/settings/channels/validationMessages";
import { Button } from "@/components/ui/button";

export function linearConnectLabels(tx: ReturnType<typeof channelTranslator>): ChannelQrConnectLabels {
  return {
    scanTitle: tx("custom.authorizeTitle", "Authorize in Linear"),
    scanDescription: tx("custom.authorizeDescription", "Continue in Linear to choose a workspace and authorize nanobot. Return here when you're done."),
    waiting: tx("custom.waiting", "Waiting for Linear authorization..."),
    connected: tx("custom.connected", "Linear is connected."),
    stopped: tx("custom.stopped", "Authorization stopped."),
    expired: tx("custom.expired", "This Linear authorization has expired. Start again."),
    failed: tx("custom.failed", "Unable to authorize Linear. Try again."),
    connecting: tx("custom.connecting", "Connecting..."),
    scanAgain: tx("custom.reauthorize", "Reauthorize"),
    connect: tx("custom.connect", "Connect Linear"),
  };
}

export function LinearConnectFlowView({
  onBeforeStart,
  onStart,
  ...props
}: ChannelQrConnectFlowViewProps & {
  onBeforeStart?: () => boolean | Promise<boolean>;
}) {
  const { t } = useTranslation();
  const tx = channelTranslator(t, "linear");
  const flowRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const preparingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const revealAuthorization = useCallback((link: HTMLAnchorElement | null) => {
    if (!link) return;
    flowRef.current?.scrollIntoView({ block: "nearest" });
    link.focus({ preventScroll: true });
  }, []);

  const handleStart = useCallback(() => {
    if (!onBeforeStart) {
      onStart();
      return;
    }
    if (preparingRef.current) return;
    const ready = onBeforeStart();
    if (typeof ready === "boolean") {
      if (ready) onStart();
      return;
    }
    preparingRef.current = true;
    void ready
      .catch(() => false)
      .then((ok) => {
        if (ok && mountedRef.current) onStart();
      })
      .finally(() => {
        preparingRef.current = false;
      });
  }, [onBeforeStart, onStart]);

  return (
    <div ref={flowRef} className="mt-3 space-y-3">
      <ChannelQrConnectFlowView {...props} onStart={handleStart} showQrCode={false}
        resolveMessage={(payload) => {
          if (payload.status === "succeeded") return props.labels.connected;
          if (payload.status === "cancelled") return props.labels.stopped;
          if (payload.status === "expired") {
            return payload.message && payload.message !== "This Linear authorization has expired."
              ? channelValidationMessage(payload.message, t)
              : props.labels.expired ?? tx("custom.expired", "This Linear authorization has expired. Start again.");
          }
          if (payload.message) return channelValidationMessage(payload.message, t);
          if (payload.status === "failed") {
            return props.labels.failed ?? tx("custom.failed", "Unable to authorize Linear. Try again.");
          }
          return props.labels.waiting;
        }}
        renderPending={({ connect }) => (
          <div className="mt-3 space-y-3">
            <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
              <span className="h-2 w-2 animate-pulse rounded-full bg-[#5E6AD2] motion-reduce:animate-none" aria-hidden />
              {tx("custom.waiting", "Waiting for Linear authorization...")}
            </div>
            {connect.qr_url ? (
              <Button
                asChild
                size="sm"
                className="h-8 rounded-full px-3 text-[12px] font-semibold"
              >
                <a ref={revealAuthorization} href={connect.qr_url} target="_blank" rel="noreferrer">
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                  {tx("custom.openLinear", "Continue in Linear")}
                </a>
              </Button>
            ) : null}
          </div>
        )}
      />
    </div>
  );
}

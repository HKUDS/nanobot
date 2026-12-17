import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { channelTranslator, type ChannelTranslator } from "@/channel-plugins/i18n";
import {
  ChannelQrConnectFlowView,
  type ChannelQrConnectFlowViewProps,
  type ChannelQrConnectLabels,
  type ChannelQrConnectPendingContext,
} from "@/components/settings/channels/ChannelQrConnectFlowView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BlurMorph, ShakeBox } from "@/components/ui/motion-primitives";
import type { ChannelConnectPayload } from "@/lib/types";
import { cn } from "@/lib/utils";

import { isVerificationChallenge, WEIXIN_AUTH_EXPIRED_MESSAGE } from "./presentation";

function weixinConnectMessage(
  payload: ChannelConnectPayload,
  tx: ChannelTranslator,
): string {
  if (payload.status === "succeeded") {
    return tx("custom.connected", "WeChat is connected.");
  }
  if (payload.status === "expired") {
    return tx("custom.expired", WEIXIN_AUTH_EXPIRED_MESSAGE);
  }
  if (payload.status === "failed") {
    return payload.message
      ?? tx("custom.failed", "Unable to connect WeChat. Try again.");
  }
  if (payload.status === "cancelled") {
    return tx("custom.stopped", "WeChat login stopped.");
  }
  if (isVerificationChallenge(payload)) {
    return payload.verification_failed
      ? tx(
        "custom.verifyMismatch",
        "That code did not match. Enter the new number shown in WeChat.",
      )
      : tx(
        "custom.verifyDescription",
        "Enter the number shown in WeChat to continue.",
      );
  }
  return tx("custom.waiting", "Waiting for WeChat scan...");
}

export function weixinConnectLabels(t: Parameters<typeof channelTranslator>[0]): ChannelQrConnectLabels {
  const tx = channelTranslator(t, "weixin");
  return {
    qrAlt: tx("custom.qrAlt", "WeChat login QR code"),
    scanTitle: tx("custom.scanTitle", "Scan with WeChat"),
    scanDescription: tx("custom.scanDescription", "Scan with WeChat to connect."),
    waiting: tx("custom.waiting", "Waiting for WeChat scan..."),
    connected: tx("custom.connected", "WeChat is connected."),
    stopped: tx("custom.stopped", "WeChat login stopped."),
    connecting: tx("custom.connecting", "Connecting..."),
    scanAgain: t("settings.channels.scanAgain", { defaultValue: "Scan again" }),
    connect: t("settings.channels.connect", { defaultValue: "Connect" }),
  };
}

export type WeixinConnectFlowViewProps = Omit<
  ChannelQrConnectFlowViewProps, "labels" | "renderPending" | "resolveMessage"
>;

export function WeixinConnectFlowView(props: WeixinConnectFlowViewProps) {
  const { t } = useTranslation();
  const tx = channelTranslator(t, "weixin");
  const [verificationCode, setVerificationCode] = useState("");
  const [failNonce, setFailNonce] = useState(0);
  const verificationTitleId = useId();
  const verificationMessageId = useId();

  const renderVerification = ({
    connect,
    busy,
    poll,
  }: ChannelQrConnectPendingContext) => {
    if (!isVerificationChallenge(connect)) return null;
    return (
      <ShakeBox trigger={connect.verification_failed ? `fail-${failNonce}` : false}>
        <form
          className="mt-3 space-y-2"
          aria-labelledby={verificationTitleId}
          onSubmit={(event) => {
            event.preventDefault();
            const code = verificationCode.trim();
            if (busy || !/^\d+$/.test(code)) return;
            void poll({ verify_code: code }).then((payload) => {
              if (!payload) return;
              if (!isVerificationChallenge(payload)) {
                setVerificationCode("");
              } else if (payload.verification_failed) {
                setFailNonce((count) => count + 1);
              }
            });
          }}
        >
          <div id={verificationTitleId} className="text-[12px] font-semibold text-foreground">
            {tx("custom.verifyTitle", "Verification required")}
          </div>
          <p
            id={verificationMessageId}
            role={connect.verification_failed ? "alert" : undefined}
            className={cn(
              "text-[12px] leading-5",
              connect.verification_failed ? "text-destructive" : "text-muted-foreground",
            )}
          >
            <BlurMorph
              contentKey={connect.verification_failed ? "mismatch" : "prompt"}
              className="justify-start"
            >
              {weixinConnectMessage(connect, tx)}
            </BlurMorph>
          </p>
          <div className="flex gap-2">
            <Input
              value={verificationCode}
              onChange={(event) => setVerificationCode(event.target.value)}
              required pattern="\s*[0-9]+\s*"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder={tx("custom.verifyPlaceholder", "Code")}
              aria-label={tx("custom.verifyPlaceholder", "Code")}
              aria-describedby={verificationMessageId}
              className="h-8 max-w-40"
              aria-invalid={connect.verification_failed || undefined}
            />
            <Button
              type="submit"
              size="sm"
              className="h-8 rounded-full px-3 text-[12px] font-semibold"
              disabled={busy}
            >
              {tx("custom.verifySubmit", "Verify")}
            </Button>
          </div>
        </form>
      </ShakeBox>
    );
  };

  return <ChannelQrConnectFlowView
    {...props}
    labels={weixinConnectLabels(t)}
    renderPending={renderVerification}
    resolveMessage={(payload) => weixinConnectMessage(payload, tx)}
  />;
}

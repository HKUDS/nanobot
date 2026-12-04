import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, TriggerIcon } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { copyTextToClipboard } from "@/lib/clipboard";
import type { TriggerCommandResultInfo } from "@/lib/types";

interface TriggerCreatedReceiptProps {
  trigger: TriggerCommandResultInfo;
}

export function TriggerCreatedReceipt({ trigger }: TriggerCreatedReceiptProps) {
  const { t } = useTranslation();
  const showToast = useToast();
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopied(false);
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, [trigger.command]);

  const onCopy = useCallback(() => {
    void copyTextToClipboard(trigger.command).then((ok) => {
      if (!ok) {
        showToast?.({ message: t("fileActions.failed"), tone: "error", dedupeKey: "copy-failed" });
        return;
      }
      setCopied(true);
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        resetTimerRef.current = null;
      }, 1_500);
    });
  }, [showToast, t, trigger.command]);

  const displayName = trigger.name.trim() || trigger.id.trim();

  return (
    <section
      data-trigger-receipt
      data-theme-surface
      aria-label={t("message.triggerReceipt.created")}
      className="w-full max-w-[36rem] min-w-0 rounded-floating border border-border/60 bg-secondary/50 px-3.5 py-3 text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <TriggerIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="select-none text-ui-label text-muted-foreground">
              {t("message.triggerReceipt.created")}
            </span>
            {displayName ? (
              <span
                data-trigger-receipt-name
                className="min-w-0 break-words text-[14px] font-medium leading-snug text-foreground [overflow-wrap:anywhere]"
              >
                {displayName}
              </span>
            ) : null}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-trigger-receipt-copy
          onClick={onCopy}
          className="h-8 shrink-0 gap-1.5 rounded-control px-2.5 text-ui-label font-normal text-muted-foreground hover:text-foreground"
        >
          {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
          {copied ? t("message.triggerReceipt.copied") : t("message.triggerReceipt.copyCommand")}
        </Button>
      </div>
      <pre className="m-0 mt-2.5 overflow-x-auto rounded-control border border-border/55 bg-background/75 px-3 py-2 font-mono text-code leading-relaxed text-foreground dark:bg-background/45">
        <code
          data-trigger-receipt-command
          className="select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
        >
          {trigger.command}
        </code>
      </pre>
    </section>
  );
}

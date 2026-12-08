import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { copyTextToClipboard } from "@/lib/clipboard";
import { useToastAttempt } from "@/hooks/useToastAttempt";

export function useCopyFeedback(text: string, feedbackMs = 1500) {
  const { t } = useTranslation();
  const begin = useToastAttempt(text);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>();
  useEffect(() => {
    setCopied(false);
    return () => window.clearTimeout(timer.current);
  }, [text]);
  const copy = async () => {
    const attempt = begin();
    const ok = await copyTextToClipboard(text);
    if (!attempt.current()) return;
    window.clearTimeout(timer.current);
    setCopied(ok);
    if (ok) timer.current = window.setTimeout(() => setCopied(false), feedbackMs);
    else attempt.show?.({ tone: "error", message: t("fileActions.failed"), dedupeKey: "copy-failed",
      action: { label: t("common.retry"), run: () => void copy() } });
  };
  return { copied, copy };
}

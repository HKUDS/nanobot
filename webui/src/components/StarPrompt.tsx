import { useEffect, useRef, useState } from "react";

import { useTranslation } from "react-i18next";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { StarLinkView, StarPromptView } from "@/components/StarPromptView";
import { starPromptAction } from "@/lib/api";
import { hasAnyDialogMounted } from "@/lib/dom-overlays";
import { useClient } from "@/providers/ClientProvider";

export function StarLink({ onSaved, fullWidth = false }: {
  onSaved?: () => void;
  fullWidth?: boolean;
}) {
  const { client } = useClient();
  const [error, setError] = useState(false);
  const dismiss = () => {
    setError(false);
    void starPromptAction(client, "dismiss").then(onSaved).catch(() => setError(true));
  };
  return <StarLinkView fullWidth={fullWidth} error={error} onActivate={dismiss} />;
}

export function StarPrompt({ ready }: { ready: boolean }) {
  const { client } = useClient();
  const [open, setOpen] = useState(false);
  const beginDismiss = useToastAttempt(client);
  const { t } = useTranslation();
  const [error, setError] = useState(false);
  const attempted = useRef(false);
  const interacted = useRef(false);
  const previousFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const cancel = () => { interacted.current = true; };
    const events = ["pointerdown", "keydown", "input", "wheel"] as const;
    for (const event of events) document.addEventListener(event, cancel, { capture: true, passive: true });
    return () => {
      for (const event of events) document.removeEventListener(event, cancel, true);
    };
  }, []);

  useEffect(() => {
    if (!ready || attempted.current) return;
    let cancelled = false;
    const unsubscribe = client.onStatus((status) => {
      if (status !== "open" || attempted.current) return;
      attempted.current = true;
      if (interacted.current || document.visibilityState !== "visible"
        || hasAnyDialogMounted()) return;
      void starPromptAction(client, "claim").then(({ show }) => {
        if (cancelled || !show || interacted.current || document.visibilityState !== "visible"
          || hasAnyDialogMounted()) return;
        previousFocus.current = document.activeElement instanceof HTMLElement
          ? document.activeElement : null;
        setOpen(true);
      }).catch(() => {});
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [client, ready]);

  const dismissForever = async () => {
    const attempt = beginDismiss();
    setOpen(false);
    setError(false);
    try {
      await starPromptAction(client, "dismiss");
    } catch {
      if (!attempt.current()) return;
      if (attempt.show) attempt.show({ tone: "error", message: t("starPrompt.saveError"), action: { label: t("common.retry"), run: () => void dismissForever() } });
      else { setError(true); setOpen(true); }
    }
  };

  return <StarPromptView open={open} saving={false} error={error}
    onOpenChange={setOpen} onDismissForever={() => void dismissForever()} onStar={() => void dismissForever()}
    onCloseAutoFocus={event => {
      event.preventDefault();
      previousFocus.current?.focus({ preventScroll: true });
    }} />;
}

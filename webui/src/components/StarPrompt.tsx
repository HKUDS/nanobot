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
  const claim = useRef<"idle" | "claimed" | "interrupted">("idle");
  const previousFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const cancel = () => { claim.current = "interrupted"; };
    for (const event of ["pointerdown", "keydown", "input", "wheel"]) {
      document.addEventListener(event, cancel, { capture: true, passive: true, signal: controller.signal });
    }
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!ready || claim.current !== "idle") return;
    const allowed = () => claim.current === "claimed" && document.visibilityState === "visible" && !hasAnyDialogMounted();
    const unsubscribe = client.onStatus(status => {
      if (status !== "open" || claim.current !== "idle") return;
      claim.current = "claimed";
      if (!allowed()) return;
      void starPromptAction(client, "claim").then(({ show }) => {
        if (!show || !allowed()) return;
        previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setOpen(true);
      }).catch(() => {});
    });
    return () => {
      if (claim.current === "claimed") claim.current = "interrupted";
      unsubscribe();
    };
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
    onOpenChange={setOpen} onDismissForever={dismissForever} onStar={dismissForever}
    onCloseAutoFocus={event => {
      event.preventDefault();
      previousFocus.current?.focus({ preventScroll: true });
    }} />;
}

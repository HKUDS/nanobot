import { useEffect, useRef, useState } from "react";

import { useTranslation } from "react-i18next";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { StarLinkView, StarPromptView } from "@/components/StarPromptView";
import { starPromptAction } from "@/lib/api";
import { hasAnyDialogMounted } from "@/lib/dom-overlays";
import { useClient } from "@/providers/ClientProvider";

export const STAR_PROMPT_STORAGE_KEY = "nanobot.starPrompt.dismissedUntil";
export const STAR_PROMPT_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
export const STAR_PROMPT_DEFER_MS = 15_000;

function isLocallyDismissed(now = Date.now()): boolean {
  try {
    const raw = window.localStorage.getItem(STAR_PROMPT_STORAGE_KEY);
    if (!raw) return false;
    if (raw === "forever") return true;
    const until = Number(raw);
    return Number.isFinite(until) && until > now;
  } catch {
    return false;
  }
}

function writeLocalDismissal(value: "forever" | number): void {
  try {
    window.localStorage.setItem(STAR_PROMPT_STORAGE_KEY, String(value));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function isEditingFocus(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
    || element.getAttribute("role") === "textbox";
}

export function StarLink({ onSaved, fullWidth = false }: {
  onSaved?: () => void;
  fullWidth?: boolean;
}) {
  const { client } = useClient();
  const [error, setError] = useState(false);
  const dismiss = () => {
    setError(false);
    void starPromptAction(client, "dismiss")
      .then(() => {
        writeLocalDismissal("forever");
        onSaved?.();
      })
      .catch(() => setError(true));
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
    if (!ready || claim.current !== "idle" || isLocallyDismissed()) return;
    let timer: number | undefined;
    const allowed = () =>
      claim.current === "claimed"
      && document.visibilityState === "visible"
      && !hasAnyDialogMounted()
      && !isEditingFocus(document.activeElement)
      && !isLocallyDismissed();
    const schedule = () => {
      if (timer !== undefined || claim.current !== "idle") return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (claim.current !== "idle") return;
        claim.current = "claimed";
        if (!allowed()) return;
        void starPromptAction(client, "claim").then(({ show }) => {
          if (!show || !allowed()) return;
          previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          setOpen(true);
        }).catch(() => {});
      }, STAR_PROMPT_DEFER_MS);
    };
    const unsubscribe = client.onStatus(status => {
      if (status === "open") schedule();
    });
    return () => {
      window.clearTimeout(timer);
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
      writeLocalDismissal("forever");
    } catch {
      if (!attempt.current()) return;
      if (attempt.show) attempt.show({ tone: "error", message: t("starPrompt.saveError"), action: { label: t("common.retry"), run: () => void dismissForever() } });
      else { setError(true); setOpen(true); }
    }
  };

  const snoozeLater = () => {
    writeLocalDismissal(Date.now() + STAR_PROMPT_COOLDOWN_MS);
    setOpen(false);
    setError(false);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setOpen(true);
      return;
    }
    writeLocalDismissal("forever");
    setOpen(false);
    setError(false);
    void starPromptAction(client, "dismiss").catch(() => {});
  };

  return <StarPromptView open={open} saving={false} error={error}
    onOpenChange={handleOpenChange} onLater={snoozeLater} onDismissForever={dismissForever} onStar={dismissForever}
    onCloseAutoFocus={event => {
      event.preventDefault();
      previousFocus.current?.focus({ preventScroll: true });
    }} />;
}

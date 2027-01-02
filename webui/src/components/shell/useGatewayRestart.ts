import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/components/ui/toast";
import { fetchSettings } from "@/lib/endpoints/settings";
import type { ChatSummary } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import { RESTART_ROUTE_KEY, RESTART_STARTED_KEY, rememberRestartRoute } from "@/shell-route";
import type { useShellSettings } from "./useShellSettings";

interface Attempt {
  started: number;
  disconnected: boolean;
}

interface PendingRestart {
  warning: string;
  proceed: () => void;
}

function restoredAttempt(): Attempt | null {
  try {
    const started = Number(localStorage.getItem(RESTART_STARTED_KEY));
    if (started) return { started, disconnected: false };
  } catch { /* Storage is optional. */ }
  return null;
}

export function useGatewayRestart(
  session: ChatSummary | null,
  settings: ReturnType<typeof useShellSettings>,
  active: boolean,
  temporary: boolean,
) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const showToast = useToast()!;
  const { setSettingsSnapshot, settingsRefreshGenerationRef: generation } = settings;
  const attempt = useRef<Attempt | null>(null);
  const lastBatch = useRef<string | null>(null);
  const [isRestarting, setIsRestarting] = useState(false);
  const [pending, setPending] = useState<PendingRestart | null>(null);
  // Retry can outlive the settings page and the turn that failed to restart.
  const busy = useRef({ active, temporary });
  busy.current = { active, temporary };
  const chatId = useRef<string | null>(null);
  chatId.current = session?.kind === "channel" ? null : session?.chatId ?? null;

  const finish = useCallback(() => {
    attempt.current = null;
    setPending(null);
    setIsRestarting(false);
    try {
      localStorage.removeItem(RESTART_STARTED_KEY);
      localStorage.removeItem(RESTART_ROUTE_KEY);
    } catch { /* Storage is optional. */ }
  }, []);
  const confirmBeforeRestart = useCallback((proceed: () => void) => {
    const { active, temporary } = busy.current;
    if (!active && !temporary) return proceed();
    const warning = active && temporary ? t("app.restart.busyConfirmBoth")
      : active ? t("app.restart.busyConfirmActiveTurns") : t("app.restart.busyConfirmTemporaryChats");
    setPending({ warning, proceed });
  }, [t]);

  const onRestart = useCallback(function restart() {
    function fail(detail?: string) {
      finish();
      showToast({
        message: t("app.restart.failed"), detail: detail || undefined, tone: "error", dedupeKey: "restart-failed",
        action: { label: t("common.retry"), run: () => confirmBeforeRestart(restart) },
      });
    }
    if (["reconnecting", "closed", "error"].includes(client.status)) return fail(t("connection.closed"));
    const id = chatId.current ?? client.defaultChatId;
    if (!id) return fail();
    const next = { started: Date.now(), disconnected: false };
    attempt.current = next;
    setIsRestarting(true);
    rememberRestartRoute();
    try { localStorage.setItem(RESTART_STARTED_KEY, String(next.started)); }
    catch { /* Storage is optional. */ }
    void client.sendSystemCommand(id, "/restart").catch(error => {
      if (attempt.current === next && !next.disconnected) fail(error instanceof Error ? error.message : String(error));
    });
  }, [client, confirmBeforeRestart, finish, showToast, t]);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    async function refresh(version: number, retries = 3) {
      try {
        const payload = await fetchSettings(getToken(), "", client);
        if (!cancelled && version === generation.current) setSettingsSnapshot(payload);
      } catch {
        if (cancelled || version !== generation.current || !retries) return;
        timer = window.setTimeout(() => void refresh(version, retries - 1), 250);
      }
    }
    const unsubscribe = client.onStatus(status => {
      if (status === "open") return;
      const current = attempt.current ?? restoredAttempt();
      if (current) attempt.current = { ...current, disconnected: true };
    });
    function announce(elapsed?: number) {
      const batch = client.startupRecovery;
      let message: string;
      if (batch && batch.expiresAt > Date.now()) {
        if (document.hidden || batch.id === lastBatch.current) return;
        lastBatch.current = batch.id;
        const key = `nanobot-webui.recovery.${client.preferenceScope}`;
        try {
          if (localStorage.getItem(key) === batch.id) return;
          localStorage.setItem(key, batch.id);
        } catch { /* Storage is optional. */ }
        message = t("recovery.autoResumed", { count: batch.count });
      } else if (elapsed !== undefined) {
        message = t("app.restart.completed", { seconds: (elapsed / 1000).toFixed(1) });
      } else return;
      showToast({ message, tone: "success", dedupeKey: "restart-completed" });
    }
    // The ready frame, not the socket opening, tells us which confirmation to show.
    function ready() {
      const current = attempt.current ?? restoredAttempt();
      if (!current) return announce();
      const elapsed = Date.now() - current.started;
      if (!current.disconnected && elapsed < 1500) return;
      finish();
      announce(elapsed);
      void refresh(++generation.current);
    }
    const offReady = client.onReady(ready);
    if (client.defaultChatId && client.status === "open") ready();
    const onVisibility = () => { if (client.status === "open") announce(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      unsubscribe();
      offReady();
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearTimeout(timer);
    };
  }, [client, finish, generation, getToken, setSettingsSnapshot, showToast, t]);

  return {
    settingsProps: { isRestarting, onRestart, confirmBeforeRestart },
    pending,
    dismiss: () => setPending(null),
  };
}

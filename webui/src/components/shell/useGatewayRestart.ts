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

function restoredAttempt(): Attempt | null {
  try {
    const started = Number(localStorage.getItem(RESTART_STARTED_KEY));
    if (started) return { started, disconnected: false };
  } catch { /* Storage is optional. */ }
  return null;
}

export function useGatewayRestart(session: ChatSummary | null, settings: ReturnType<typeof useShellSettings>) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const showToast = useToast()!;
  const { setSettingsSnapshot, settingsRefreshGenerationRef: generation } = settings;
  const attempt = useRef<Attempt | null>(null);
  const completed = useRef<number | null>(null);
  const lastBatch = useRef<string | null>(null);
  const [isRestarting, setIsRestarting] = useState(false);
  const chatId = useRef<string | null>(null);
  chatId.current = session?.kind === "channel" ? null : session?.chatId ?? null;

  const finish = useCallback(() => {
    attempt.current = null;
    setIsRestarting(false);
    try {
      localStorage.removeItem(RESTART_STARTED_KEY);
      localStorage.removeItem(RESTART_ROUTE_KEY);
    } catch { /* Storage is optional. */ }
  }, []);
  const onRestart = useCallback(function restart() {
    function fail(detail?: string) {
      finish();
      showToast({
        message: t("app.restart.failed"), detail: detail || undefined, tone: "error", dedupeKey: "restart-failed",
        action: { label: t("common.retry"), run: restart },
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
  }, [client, finish, showToast, t]);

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
      const current = attempt.current ?? restoredAttempt();
      if (!current) return;
      if (status !== "open") {
        current.disconnected = true;
        attempt.current = current;
        return;
      }
      const elapsed = Date.now() - current.started;
      if (!current.disconnected && elapsed < 1500) return;
      finish();
      completed.current = elapsed;
      void refresh(++generation.current);
    });
    // A socket opens before the gateway sends its recovery summary. Announce both together.
    function announce() {
      const batch = client.startupRecovery;
      const elapsed = completed.current;
      if (document.hidden || client.status !== "open") return;
      completed.current = null;
      if (batch && batch.expiresAt > Date.now()) {
        if (batch.id === lastBatch.current) return;
        lastBatch.current = batch.id;
        const key = `nanobot-webui.recovery.${client.preferenceScope}`;
        try {
          if (localStorage.getItem(key) === batch.id) return;
          localStorage.setItem(key, batch.id);
        } catch { /* In-memory deduplication still works without storage. */ }
        showToast({ message: t("recovery.autoResumed", { count: batch.count }), tone: "success", dedupeKey: "restart-completed" });
      } else if (elapsed !== null) {
        showToast({ message: t("app.restart.completed", { seconds: (elapsed / 1000).toFixed(1) }), tone: "success", dedupeKey: "restart-completed" });
      }
    }
    const offReady = client.onReady(announce);
    if (client.defaultChatId) announce();
    document.addEventListener("visibilitychange", announce);
    return () => {
      cancelled = true;
      unsubscribe();
      offReady();
      document.removeEventListener("visibilitychange", announce);
      window.clearTimeout(timer);
    };
  }, [client, finish, generation, getToken, setSettingsSnapshot, showToast, t]);

  return { isRestarting, onRestart };
}

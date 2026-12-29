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

export interface GatewayRestartBusyState {
  activeTurnCount: number;
  temporaryChatCount: number;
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
  guard?: GatewayRestartBusyState,
) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const showToast = useToast()!;
  const { setSettingsSnapshot, settingsRefreshGenerationRef: generation } = settings;
  const attempt = useRef<Attempt | null>(null);
  const [isRestarting, setIsRestarting] = useState(false);
  const [pendingConfirmation, setPendingConfirmation] = useState<GatewayRestartBusyState | null>(null);
  const pendingAction = useRef<(() => void) | null>(null);
  const busyRef = useRef<GatewayRestartBusyState>({
    activeTurnCount: guard?.activeTurnCount ?? 0,
    temporaryChatCount: guard?.temporaryChatCount ?? 0,
  });
  busyRef.current = {
    activeTurnCount: guard?.activeTurnCount ?? 0,
    temporaryChatCount: guard?.temporaryChatCount ?? 0,
  };
  const chatId = useRef<string | null>(null);
  chatId.current = session?.kind === "channel" ? null : session?.chatId ?? null;

  const finish = useCallback(() => {
    attempt.current = null;
    pendingAction.current = null;
    setPendingConfirmation(null);
    setIsRestarting(false);
    try {
      localStorage.removeItem(RESTART_STARTED_KEY);
      localStorage.removeItem(RESTART_ROUTE_KEY);
    } catch { /* Storage is optional. */ }
  }, []);
  const requestRestart = useCallback((action: () => void) => {
    const { activeTurnCount, temporaryChatCount } = busyRef.current;
    if (activeTurnCount > 0 || temporaryChatCount > 0) {
      pendingAction.current = action;
      setPendingConfirmation({ activeTurnCount, temporaryChatCount });
      return;
    }
    action();
  }, []);

  const executeRestart = useCallback(function restart() {
    function fail(detail?: string) {
      finish();
      showToast({
        message: t("app.restart.failed"), detail: detail || undefined, tone: "error", dedupeKey: "restart-failed",
        action: { label: t("common.retry"), run: () => requestRestart(restart) },
      });
    }
    pendingAction.current = null;
    setPendingConfirmation(null);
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
  }, [client, finish, requestRestart, showToast, t]);

  const confirmRestart = useCallback(() => {
    const action = pendingAction.current ?? executeRestart;
    pendingAction.current = null;
    setPendingConfirmation(null);
    action();
  }, [executeRestart]);

  const cancelRestart = useCallback(() => {
    pendingAction.current = null;
    setPendingConfirmation(null);
  }, []);

  const onRestart = useCallback(() => requestRestart(executeRestart), [executeRestart, requestRestart]);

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
      showToast({ message: t("app.restart.completed", { seconds: (elapsed / 1000).toFixed(1) }), tone: "success", dedupeKey: "restart-completed" });
      void refresh(++generation.current);
    });
    return () => {
      cancelled = true;
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [client, finish, generation, getToken, setSettingsSnapshot, showToast, t]);

  return {
    isRestarting,
    onRestart,
    executeRestart,
    requestRestart,
    pendingConfirmation,
    confirmRestart,
    cancelRestart,
  };
}

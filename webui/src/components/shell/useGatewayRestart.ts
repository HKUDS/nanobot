import { useCallback, useEffect, useRef, useState } from "react";
import { RESTART_ROUTE_KEY, RESTART_STARTED_KEY, rememberRestartRoute } from "@/shell-route";
import type { useToast } from "@/components/ui/toast";
import type { ChatSummary, SettingsPayload } from "@/lib/types";
import { fetchSettings } from "@/lib/endpoints/settings";
import type { TFunction } from "i18next";
import type { NanobotClient } from "@/lib/nanobot-client";

interface GatewayRestartOptions {
  t: TFunction;
  showToast: NonNullable<ReturnType<typeof useToast>>;
  client: NanobotClient;
  getToken: () => string;
  setSettingsSnapshot: (snapshot: SettingsPayload) => void;
  settingsRefreshGenerationRef: React.MutableRefObject<number>;
  activeSession: ChatSummary | null;
}

export function useGatewayRestart({
  t, showToast, client, getToken, setSettingsSnapshot, settingsRefreshGenerationRef,
  activeSession,
}: GatewayRestartOptions) {
  const restartAttemptRef = useRef(0);
  const restartSawDisconnectRef = useRef(false);
  const restartStartedAtRef = useRef(0);
  const [isRestarting, setIsRestarting] = useState(false);

  const clearRestartStorage = useCallback(() => {
    try {
      window.localStorage.removeItem(RESTART_STARTED_KEY);
      window.localStorage.removeItem(RESTART_ROUTE_KEY);
    } catch {
      // ignore storage errors
    }
  }, []);

  const onRestartRef = useRef<() => void>(() => {});
  const onRestart = useCallback(() => {
    const failRestart = (detail?: string) => {
      restartAttemptRef.current += 1;
      restartSawDisconnectRef.current = false;
      restartStartedAtRef.current = 0;
      setIsRestarting(false);
      clearRestartStorage();
      showToast({
        message: t("app.restart.failed"),
        detail: detail || undefined,
        tone: "error",
        dedupeKey: "restart-failed",
        action: { label: t("common.retry"), run: () => onRestartRef.current() },
      });
    };
    if (client.status === "reconnecting" || client.status === "closed" || client.status === "error") {
      failRestart(t("connection.closed"));
      return;
    }
    const chatId = activeSession?.kind === "channel" ? client.defaultChatId : activeSession?.chatId ?? client.defaultChatId;
    if (!chatId) {
      failRestart();
      return;
    }
    const attempt = ++restartAttemptRef.current;
    restartSawDisconnectRef.current = false;
    restartStartedAtRef.current = Date.now();
    setIsRestarting(true);
    rememberRestartRoute();
    try {
      window.localStorage.setItem(RESTART_STARTED_KEY, String(restartStartedAtRef.current));
    } catch {
      // ignore storage errors
    }
    void client.sendSystemCommand(chatId, "/restart").catch((error: unknown) => {
      if (restartAttemptRef.current !== attempt || restartSawDisconnectRef.current) return;
      failRestart(error instanceof Error ? error.message : String(error));
    });
  }, [activeSession, clearRestartStorage, client, showToast, t]);
  onRestartRef.current = onRestart;

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | undefined;
    const refreshSettings = (generation: number, attempt = 0): void => {
      void fetchSettings(getToken(), "", client)
        .then((payload) => {
          if (!cancelled && generation === settingsRefreshGenerationRef.current) {
            setSettingsSnapshot(payload);
          }
        })
        .catch(() => {
          if (cancelled || generation !== settingsRefreshGenerationRef.current || attempt >= 3) return;
          retryTimer = window.setTimeout(() => refreshSettings(generation, attempt + 1), 250);
        });
    };
    const unsubscribe = client.onStatus((status) => {
      // Another tab can consume the reload marker before this tab reconnects.
      const startedAt = restartStartedAtRef.current || (() => {
        try {
          return Number(window.localStorage.getItem(RESTART_STARTED_KEY) ?? "0");
        } catch {
          return 0;
        }
      })();
      if (!startedAt) return;
      if (status !== "open") {
        restartStartedAtRef.current = startedAt;
        restartSawDisconnectRef.current = true;
        return;
      }
      const elapsedMs = Date.now() - startedAt;
      if (!restartSawDisconnectRef.current && elapsedMs < 1500) return;
      clearRestartStorage();
      const refreshGeneration = ++settingsRefreshGenerationRef.current;
      restartAttemptRef.current += 1;
      restartStartedAtRef.current = 0;
      setIsRestarting(false);
      showToast({ message: t("app.restart.completed", { seconds: (elapsedMs / 1000).toFixed(1) }), tone: "success", dedupeKey: "restart-completed" });
      refreshSettings(refreshGeneration);
    });
    return () => {
      cancelled = true;
      unsubscribe();
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [clearRestartStorage, client, getToken, showToast, t]);

  return { isRestarting, onRestart };
}

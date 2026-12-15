import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { motion, useAnimationControls } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useTranslation } from "react-i18next";
import { BellRing } from "@/icons";
import { SettingsRow } from "@/components/settings/shared/SettingsControls";
import { ToggleButton, ToggleButtonSkeleton } from "@/components/ui/toggle-button";
import { Button } from "@/components/ui/button";
import { AnimatedPresencePanel, BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { HoverHint } from "@/components/ui/tooltip";
import { useToast } from "@/components/ui/toast";
import { browserPermissionGranted, enableBrowserNotifications, lastNotificationProblem, notificationProblem, notificationWorkerProblem, showBrowserNotification, type NotificationResult } from "@/lib/browser-notifications";
import { desktopPreferences, showDesktopNotification, type DesktopStatus } from "@/lib/desktop-notifications";
import type { LocalPreferences } from "@/lib/local-preferences";
import { isManagedDesktopWindow } from "@/lib/runtime";
import { NOTIFICATION_STATUS_EVENT } from "@/lib/task-notifications";

const permissionHints = {
  denied: "systemDenied", unsupported: "systemUnavailable",
  unknown: "systemUnknown", default: null, granted: null,
} as const;

export function TaskNotificationSettings({ localPrefs, onChangeLocalPrefs }: {
  localPrefs: LocalPreferences;
  onChangeLocalPrefs: Dispatch<SetStateAction<LocalPreferences>>;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const motionAllowed = useMotionAllowed();
  const bellControls = useAnimationControls();
  const hintId = useId();
  const desktop = isManagedDesktopWindow();
  const [host, setHost] = useState<DesktopStatus | null>(null);
  const [problem, setProblem] = useState(() => desktop ? null : notificationProblem());
  const [workerProblem, setWorkerProblem] = useState<"workerUnavailable" | null>(null);
  const [feedback, setFeedback] = useState<NotificationResult | null>(() => desktop ? null : lastNotificationProblem());
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [ringCount, setRingCount] = useState(0);
  const operation = useRef(0);
  const check = useRef(0);
  const refreshRef = useRef(() => {});

  useEffect(() => {
    const refresh = async () => {
      const id = ++check.current;
      setChecking(true);
      if (desktop) {
        const next = await desktopPreferences();
        if (id === check.current) setHost(next);
      } else {
        const next = notificationProblem();
        setProblem(next);
        const worker = next ? null : await notificationWorkerProblem();
        if (id === check.current) setWorkerProblem(worker);
      }
      if (id === check.current) setChecking(false);
    };
    refreshRef.current = refresh;
    const deliveryStatus = () => { if (!desktop) setFeedback(lastNotificationProblem()); void refresh(); };
    void refresh();
    const worker = desktop ? undefined : navigator.serviceWorker;
    if (desktop) {
      window.addEventListener("focus", refresh);
      document.addEventListener("visibilitychange", refresh);
    }
    window.addEventListener(NOTIFICATION_STATUS_EVENT, deliveryStatus);
    worker?.addEventListener("controllerchange", refresh);
    return () => {
      operation.current++;
      check.current++;
      window.removeEventListener("focus", refresh);
      window.removeEventListener(NOTIFICATION_STATUS_EVENT, deliveryStatus);
      document.removeEventListener("visibilitychange", refresh);
      worker?.removeEventListener("controllerchange", refresh);
    };
  }, [desktop]);

  const granted = !desktop && browserPermissionGranted();
  const enabled = desktop ? !!host?.state?.enabled : localPrefs.browserNotifications && granted;
  const preview = desktop ? !!host?.state?.preview : localPrefs.notificationReplyPreview;
  const revoked = feedback === "revoked" && !granted;
  const permissionHint = host?.state && permissionHints[host.state.permission];
  const hint = host?.paused ? "systemPaused" : host?.failed ? "systemFailed" : permissionHint;
  const detail = desktop ? hint : revoked ? "revoked" : problem || (feedback === "revoked" ? null : feedback) || workerProblem;
  const message = !busy && !checking && detail && detail !== "skipped" ? t(`settings.notifications.${detail}`) : null;
  const canRetry = desktop ? !!hint : !!(problem || workerProblem || revoked || feedback === "workerUnavailable");
  const unavailable = desktop ? !host?.state || (!!permissionHint && permissionHint !== "systemUnknown") : !!problem && !localPrefs.browserNotifications;
  const title = t(desktop ? "settings.rows.systemNotifications" : "settings.rows.browserNotifications");

  async function change(value: boolean, isPreview = false) {
    const id = ++operation.current;
    setFeedback(null);
    if (!desktop && (isPreview || !value)) {
      onChangeLocalPrefs((previous) => ({ ...previous, [isPreview ? "notificationReplyPreview" : "browserNotifications"]: value }));
      return;
    }
    setBusy(true);
    if (desktop) {
      const next = await desktopPreferences(isPreview ? { action: "preview", preview: value } : { action: value ? "requestPermission" : "disable" });
      if (id !== operation.current) return;
      check.current++;
      setChecking(false);
      setHost(next);
    } else {
      const result = await enableBrowserNotifications();
      if (id !== operation.current) return;
      setProblem(notificationProblem());
      setWorkerProblem(result === "workerUnavailable" ? result : null);
      setFeedback(result);
      if (!result) onChangeLocalPrefs((previous) => ({ ...previous, browserNotifications: true }));
    }
    setBusy(false);
  }
  useEffect(() => {
    if (busy || ringCount === 0 || !motionAllowed) return;
    void bellControls.start({
      rotate: [0, -16, 16, -12, 12, -6, 6, 0],
      transition: { duration: 0.55, ease: "easeInOut" },
    });
  }, [bellControls, busy, motionAllowed, ringCount]);

  async function test() {
    const id = ++operation.current;
    setBusy(true);
    const options = { key: `test:${crypto.randomUUID()}`, url: `${window.location.origin}/#/settings?section=notifications`, test: true };
    const body = t("settings.notifications.testBody");
    if (desktop) {
      const result = await showDesktopNotification(body, options);
      if (id !== operation.current) return;
      const sent = result === "systemSubmitted";
      toast?.({ tone: sent ? "success" : "error", message: t(sent ? "settings.notifications.systemSubmitted" : "settings.notifications.systemFailed") });
      if (!sent) refreshRef.current();
    } else {
      const result = await showBrowserNotification(body, options);
      if (id !== operation.current) return;
      setProblem(notificationProblem());
      setFeedback(lastNotificationProblem() ?? result);
    }
    setBusy(false);
    setRingCount((count) => count + 1);
  }
  return <div>
    <SettingsRow targetId="notifications:delivery" title={title}
      description={t(desktop ? "settings.help.systemNotifications" : "settings.help.browserNotifications")}>
      <>
        <AnimatedPresencePanel open={enabled} className="inline-flex items-center">
          <HoverHint content={t("settings.notifications.test")}>
            <Button type="button" variant="ghost" size="icon" aria-label={t("settings.notifications.test")}
              className="-my-1 me-3 h-11 w-11 shrink-0 text-muted-foreground sm:my-0 sm:h-9 sm:w-9"
              disabled={busy || checking || host?.paused || !!problem || !!workerProblem} onClick={() => void test()}>
              <BlurMorph contentKey={busy ? "busy" : "idle"} variant="icon">
                {busy ? <LoadingRing className="h-4 w-4" /> : (
                  <motion.span animate={bellControls} className="inline-flex origin-top">
                    <BellRing className="h-4 w-4" aria-hidden />
                  </motion.span>
                )}
              </BlurMorph>
            </Button>
          </HoverHint>
        </AnimatedPresencePanel>
        {desktop && !host?.state ? <ToggleButtonSkeleton /> : (
          <ToggleButton checked={enabled} disabled={busy || unavailable}
            onChange={(value) => void change(value)}
            ariaLabel={title} aria-describedby={message ? hintId : undefined}
            label={t(enabled ? "settings.values.on" : "settings.values.off")} />
        )}
      </>
    </SettingsRow>
    <div className={message || canRetry ? "settings-list-inset pb-3 text-[12px] leading-5 text-muted-foreground" : undefined}>
      <p id={hintId} role="status" aria-live="polite" aria-atomic="true">{message}</p>
      {canRetry && <Button type="button" variant="ghost" size="sm" disabled={busy || checking}
        className="-ms-3 mt-1 h-8 rounded-full px-3 text-[12px] text-muted-foreground"
        onClick={() => { setFeedback(null); refreshRef.current(); }}>{t("settings.notifications.retry")}</Button>}
    </div>
    <AnimatedPresencePanel open={enabled}>
      <div className="settings-list-inset" aria-hidden="true">
        <div className="border-t border-border/40" />
      </div>
      <SettingsRow targetId="notifications:reply-preview" title={t("settings.rows.notificationReplyPreview")}
        description={t(desktop ? "settings.help.systemReplyPreview" : "settings.help.notificationReplyPreview")}>
        <ToggleButton checked={preview} disabled={busy}
          onChange={(value) => void change(value, true)}
          ariaLabel={t("settings.rows.notificationReplyPreview")}
          label={t(preview ? "settings.values.on" : "settings.values.off")} />
      </SettingsRow>
    </AnimatedPresencePanel>
  </div>;
}

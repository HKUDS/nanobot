import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useTranslation } from "react-i18next";

import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { DismissUpdate, UpdateDocs, UpdateGuide } from "@/components/UpdateGuide";
import { useOptionalVersionCheck } from "@/providers/VersionCheckProvider";
import { ApiError, createUpdateReview, readUpdateReview, readUpdateJob, prepareUpdate, executeUpdate, settleUpdate,
  type UpdateReviewResponse, type UpdateJob } from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";

export const UPDATE_STORAGE_KEY = "nanobot.pending-update.v1";
const RECOVERY_KEY = "nanobot.pending-update-recovery.v1";
const docsHref = "https://github.com/HKUDS/nanobot/blob/main/docs/updating.md#installation-owners";
const terminal = new Set(["preparation_failed", "handoff_failed", "restart_failed", "succeeded", "failed", "cancelled"]);
const empty = {
  review: null as UpdateReviewResponse | null, job: null as UpdateJob | null,
  recovery: "", automatic: false, error: "",
};

function restore(enabled: boolean) {
  try {
    const id = enabled && sessionStorage.getItem(UPDATE_STORAGE_KEY);
    const saved = JSON.parse(sessionStorage.getItem(RECOVERY_KEY) || "null");
    if (id && /^[0-9a-f-]{36}$/.test(id) && saved?.id === id) {
      return { ...empty, recovery: typeof saved.command === "string" ? saved.command : "", automatic: saved.automatic === true };
    }
  } catch { /* Storage may be disabled. */ }
  return empty;
}

function remember(id: string, automatic: boolean, command?: string) {
  try {
    if (!command) sessionStorage.setItem(UPDATE_STORAGE_KEY, id);
    sessionStorage.setItem(RECOVERY_KEY, JSON.stringify({ id, command, automatic }));
  } catch { /* Memory state still works. */ }
}

function forget() {
  try {
    sessionStorage.removeItem(UPDATE_STORAGE_KEY);
    sessionStorage.removeItem(RECOVERY_KEY);
  } catch { /* Storage may be disabled. */ }
}

export interface UpdateFlowDialogProps {
  client: NanobotClient;
  token: string;
  enabled: boolean;
  canSettleHandoff: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pendingId: string | null;
  onPendingIdChange: (id: string | null) => void;
  openRequestSeq: number;
  triggerRef: React.MutableRefObject<HTMLElement | null>;
}

type Request = { kind: "review"; id?: string } | { kind: "prepare"; id: string; automatic: boolean } | { kind: "execute"; id: string };

export function UpdateFlowDialog({ client, token, enabled, canSettleHandoff, open, onOpenChange,
  pendingId, onPendingIdChange, openRequestSeq, triggerRef }: UpdateFlowDialogProps) {
  const { t } = useTranslation();
  const versionCheck = useOptionalVersionCheck();
  const [{ review, job, recovery, automatic, error }, update] = useReducer(
    (state: typeof empty, patch: Partial<typeof empty>) => ({ ...state, ...patch }), empty);
  const [submitting, setSubmitting] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [offline, setOffline] = useState<"reconnecting" | "delayed" | null>(null);
  const [pollAttempt, retry] = useReducer((value: number) => value + 1, 0);
  const flight = useRef<Request | null>(null);
  const approved = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const handledOpenSeq = useRef(0);

  useEffect(() => {
    flight.current = null;
    approved.current = null;
    setSubmitting(false);
    setCheckingStatus(false);
    update(restore(enabled));
  }, [client, token, enabled]);

  // Only the current request can publish a result or release the lock. Consent never survives a host change.
  const submit = useCallback(async (request: Request) => {
    if (flight.current) return;
    flight.current = request;
    const current = () => flight.current === request;
    const { kind, id } = request;
    approved.current = kind === "prepare" ? id : null;
    setSubmitting(true);
    if (kind !== "execute") update({ error: "" });
    let settling = kind === "review" && !!id;
    try {
      if (kind === "review") {
        if (id) {
          const { job } = await settleUpdate(client, id);
          if (!current()) return;
          if (job.mutation_started || !["cancelled", "preparation_failed"].includes(job.recorded_phase)) {
            throw new Error("Update not settled");
          }
          settling = false;
        }
        update(empty);
        onPendingIdChange(null);
        forget();
        const review = await createUpdateReview(client);
        if (current()) update({ review });
        return;
      }
      if (kind === "prepare") {
        remember(id, request.automatic);
        update({ automatic: request.automatic });
      }
      const { job } = await (kind === "prepare" ? prepareUpdate(client, id) : executeUpdate(client, id));
      if (!current()) return;
      update({ job });
      if (kind === "prepare") onPendingIdChange(id);
    } catch (reason) {
      if (!current()) return;
      approved.current = null;
      if (kind !== "prepare") {
        const key = kind === "execute" ? "confirmationUnknown" : settling ? "settleFailed" : "reviewFailed";
        update({ error: t(`updates.${key}`) });
        return;
      }
      // An ambiguous preparation must be polled, not submitted again. Only a verified absence retires it.
      if (reason instanceof ApiError && reason.status >= 400 && reason.status < 500) {
        try {
          const { job } = await readUpdateJob(token, id);
          if (current()) update({ job });
        } catch (readError) {
          if (current() && readError instanceof ApiError && readError.status === 404) {
            forget();
            update({ review: null, error: t("updates.reviewAgainDescription") });
            return;
          }
        }
      }
      if (current()) onPendingIdChange(id);
    } finally {
      if (current()) {
        flight.current = null;
        setSubmitting(false);
      }
    }
  }, [client, token, onPendingIdChange, t]);

  useEffect(() => {
    if (!enabled || !pendingId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let missingSince = 0;
    const schedule = () => { timer = setTimeout(() => void refresh(), 1500); };
    const reconnect = () => {
      missingSince ||= Date.now();
      setOffline(Date.now() - missingSince > 120_000 ? "delayed" : "reconnecting");
    };
    const connected = () => {
      missingSince = 0;
      setOffline(null);
    };
    const refresh = async (manual = false) => {
      const feedback = manual ? new Promise(resolve => setTimeout(resolve, 600)) : Promise.resolve();
      let readingReview = false;
      try {
        if (client.status !== "open") {
          reconnect();
          return schedule();
        }
        const { job } = await readUpdateJob(token, pendingId).finally(() => feedback);
        if (!active) return;
        const { id, recorded_phase: phase, recovery_command: command, running_version: running } = job;
        const automatic = job.automatic_recovery === true;
        update({ job, automatic, error: "", ...(command && { recovery: command }) });
        if (command) remember(id, automatic, command);
        const restoreReview = phase === "ready" && !job.execution_confirmation_id;
        if (!restoreReview) connected();
        if (phase === "ready" && approved.current === id) await submit({ kind: "execute", id });
        if (!active) return;
        if (!job.recovery_active && terminal.has(phase) && (phase !== "succeeded" || running === job.target_version)
          && (!job.service_restored || running === job.previous_version)) return;
        if (restoreReview) {
          readingReview = true;
          const review = await readUpdateReview(token, id);
          if (!active) return;
          update({ review });
          connected();
        }
      } catch (reason) {
        if (!active) return;
        if (reason instanceof ApiError && ([403, 404, 409].includes(reason.status)
          || (reason.status === 401 && client.status === "open"))) {
          approved.current = null;
          connected();
          update({ error: t(readingReview ? "updates.reviewFailed" : "updates.statusFailed") });
          return;
        }
        if (readingReview) update({ error: t("updates.reviewFailed") });
        reconnect();
      } finally {
        if (manual) {
          await feedback;
          if (active) setCheckingStatus(false);
        }
      }
      if (active) schedule();
    };
    void refresh(pollAttempt > 0);
    return () => { active = false; clearTimeout(timer); };
  }, [client, enabled, pendingId, token, submit, t, pollAttempt]);

  useEffect(() => {
    if (openRequestSeq === handledOpenSeq.current) return;
    handledOpenSeq.current = openRequestSeq;
    if (!pendingId) void submit({ kind: "review" });
  }, [submit, openRequestSeq, pendingId]);

  const phase = job?.recorded_phase;
  const plan = review?.plan;
  const restored = job?.service_restored && job.running_version === job.previous_version;
  const done = restored || (phase === "succeeded" && job?.running_version === job?.target_version);
  const reconnecting = offline || (phase === "succeeded" && !done);
  const failed = !job?.recovery_active && !job?.service_restored && !!phase && terminal.has(phase) && phase !== "succeeded";
  const needsRecovery = failed && (job?.mutation_started || phase === "failed");
  const preparing = phase === "preparation_requested" || phase === "preparing";
  const reviewAgain = job && !job.mutation_started && ((enabled && preparing && approved.current !== job.id)
    || (canSettleHandoff && (phase === "handoff_failed" || phase === "cancelled"
      || (phase === "ready" && plan && plan.validity !== "current"))));
  const ready = phase === "ready" && !job?.execution_confirmation_id;
  const restoringReview = !!pendingId && ready && !review && !error;
  const reviewing = (submitting && (!review || !!reviewAgain)) || restoringReview;
  const busy = checkingStatus || submitting || restoringReview || (!!pendingId && !reviewAgain && !error && !failed && !done && !ready);
  const blocked = !reviewAgain && !job?.execution_confirmation_id && review && (!review.installation_allowed ? "permission" : plan?.execution_blocked_reason);
  const guide = blocked && !busy && !error && !pendingId && plan?.validity === "current"
    && ["upgrade", "restart"].includes(plan.action) ? plan.guide : null;
  const title = restored ? "restored" : done ? "done" : reconnecting ? "reconnecting" : reviewing ? "reviewingTitle"
    : busy ? preparing ? "preparing" : phase === "installing" ? "installing" : "working" : failed ? "failed" : "confirm";
  const delayed = offline === "delayed";
  const description = delayed ? t(automatic ? "updates.automaticRecovery" : "updates.delayed") : error || (
    restored ? t("updates.restoredDescription", { version: job?.previous_version }) : done ? t("updates.doneDescription", { version: job?.target_version })
    : reconnecting ? t("updates.reconnectingDescription") : reviewing ? t("updates.reviewing")
    : reviewAgain ? t("updates.reviewAgainDescription") : failed ? t(job?.mutation_started ? "updates.repairRequired" : needsRecovery ? "updates.recoveryBeforeInstall" : "updates.preparationFailed")
    : busy ? t("updates.workingDescription") : guide ? t(`updates.guide.reasons.${guide.reason}`) : blocked ? t(`updates.blocked.${blocked}`)
    : plan ? t("updates.confirmDescription", { version: plan.target_version, host: plan.host }) : t("updates.reviewing"));
  const details = !busy && !blocked && plan;
  const restarts = details && !done ? details.profiles.filter(p => p.restart).length : 0;
  const close = () => {
    onOpenChange(false);
    if (done) {
      forget();
      onPendingIdChange(null);
      window.location.reload();
    }
  };
  const primary = async () => {
    if (blocked || done) return close();
    if (reviewAgain && !error) return submit({ kind: "review", id: job.id });
    if (error || failed) {
      if (!pendingId || (failed && !needsRecovery && !job?.execution_confirmation_id)) return submit({ kind: "review" });
      setCheckingStatus(true);
      return retry();
    }
    if (flight.current || !review?.execution_available || !review.installation_allowed) return;
    const { id, automatic_recovery } = review.plan;
    if (phase !== "ready") return submit({ kind: "prepare", id, automatic: automatic_recovery === true });
    if (ready) {
      await submit({ kind: "execute", id });
      retry();
    }
  };
  const dismiss = versionCheck?.result?.type === "update" && versionCheck.dismissedVersion !== versionCheck.result.latestVersion
    && !done && !busy && !pendingId ? () => {
      versionCheck.dismiss();
      onOpenChange(false);
    } : undefined;

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className={`max-h-[calc(100dvh-2rem)] ${guide ? "flex max-w-md flex-col overflow-hidden" : "max-w-[384px] overflow-y-auto"} gap-0 rounded-panel p-6 motion-reduce:animate-none`}
        onOpenAutoFocus={(event) => { event.preventDefault(); heading.current?.focus(); }}
        onCloseAutoFocus={(event) => { event.preventDefault(); if (triggerRef.current?.isConnected) triggerRef.current.focus(); }}>
        <div aria-live="polite" aria-atomic="true" aria-busy={busy}>
          <img src="/brand/nanobot_mark.svg" alt="" draggable={false} className="mb-3 h-9 w-9 select-none" />
          <AlertDialogTitle ref={heading} tabIndex={-1} className="flex items-center gap-2 text-lg font-semibold leading-7 tracking-tight outline-none">
            {busy && <LoadingRing className="h-4 w-4 shrink-0 text-muted-foreground" />}
            <span>{guide
              ? guide.reason === "restart" ? t("updates.guide.verifyTitle") : t("updates.guide.entry", { method: t(`updates.guide.methods.${guide.method}`) })
              : t(checkingStatus ? "settings.about.checking" : `updates.${title}`)}</span>
          </AlertDialogTitle>
          <AlertDialogDescription className="mt-1.5 text-[13px] leading-5">{description}</AlertDialogDescription>
          {details && details.automatic_recovery && !pendingId && !error &&
            <p className="mt-2 text-xs leading-5 text-muted-foreground">{t("updates.automaticRecovery")}</p>}
          {details && !done && !failed && !error && /\.dev\d+$/.test(details.target_version) &&
            <p className="mt-2 text-xs leading-5 text-muted-foreground">{t("updates.channel.previewWarning")}</p>}
          {restarts > 1 && <p className="mt-2 text-xs text-muted-foreground">{t("updates.sharedInstallation", { count: restarts })}</p>}
        </div>
        {pendingId && recovery && !job?.recovery_active && ((delayed && !automatic) || needsRecovery) && <div className="mt-4 space-y-2 border-t pt-4">
          <p className="text-sm font-medium">{t("updates.recoveryTitle")}</p>
          <p className="text-xs leading-5 text-muted-foreground">{t("updates.recoveryDescription")}</p>
          <Textarea aria-label={t("updates.recoveryTitle")} readOnly value={recovery} rows={4}
            onFocus={event => event.currentTarget.select()}
            className="resize-none rounded-xl border-border/50 bg-muted/40 font-mono text-xs leading-5" />
        </div>}
        {guide && plan ? (
          <div className="min-h-0 overflow-y-auto overscroll-contain">
            <UpdateGuide key={`${token}:${plan.id}`} guide={guide} token={token} targetVersion={plan.target_version}
              docsHref={docsHref} onClose={close} onDismissNotice={dismiss} />
          </div>
        ) : <>
          {blocked && <UpdateDocs href={docsHref} />}
          <div className={`mt-5 grid shrink-0 ${done || blocked || busy ? "grid-cols-1" : "grid-cols-2"} gap-2.5`}>
            {!done && !blocked && <Button variant="secondary" className="rounded-full" onClick={close}>
              {t(failed || error ? "updates.close" : busy ? "updates.hide" : "updates.cancel")}
            </Button>}
            {!busy && <Button variant={blocked ? "secondary" : "accent"} className="min-w-0 whitespace-normal rounded-full" onClick={primary}>
              {t(blocked ? "updates.close" : done ? "updates.return" : reviewAgain && !error ? "updates.reviewAgain" : failed || error ? "updates.checkAgain" : "updates.apply")}
            </Button>}
          </div>
          {dismiss && <DismissUpdate onClick={dismiss} className="mt-2.5" />}
        </>}
      </AlertDialogContent>
    </AlertDialog>
  );
}

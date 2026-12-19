import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { SettingsSectionTitle } from "@/components/settings/shared/SettingsControls";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { RollingNumber } from "@/components/ui/motion-primitives";
import { useToast } from "@/components/ui/toast";
import { Check, PauseCircle, RotateCcw, X } from "@/icons";
import {
  approvePluginJob,
  cancelPluginJob,
  denyPluginJob,
  fetchPluginJobs,
} from "@/lib/api";
import type {
  PluginJobRecord,
  PluginJobSessionOption,
  PluginJobStatus,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";

const ACTIVE_STATUSES = new Set<PluginJobStatus>(["scheduled", "dispatching", "running"]);
const POLL_INTERVAL_MS = 1_200;

function statusToneClass(status: PluginJobStatus): string {
  switch (status) {
    case "pending_approval":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300";
    case "scheduled":
    case "dispatching":
    case "running":
      return "bg-sky-500/15 text-sky-700 dark:text-sky-300";
    case "completed":
      return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
    case "denied":
    case "cancelled":
    case "expired":
      return "bg-muted text-muted-foreground";
    case "failed":
    case "revoked":
    case "interrupted":
      return "bg-destructive/15 text-destructive";
  }
}

export function PluginJobsPanel({
  visible = true,
  searchQuery = "",
}: {
  visible?: boolean;
  searchQuery?: string;
}) {
  const { t } = useTranslation();
  const { client, getToken, token } = useClient();
  const showToast = useToast();

  const [jobs, setJobs] = useState<PluginJobRecord[]>([]);
  const [sessions, setSessions] = useState<PluginJobSessionOption[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedSessions, setSelectedSessions] = useState<Record<string, string>>({});
  const [sessionHints, setSessionHints] = useState<Record<string, string>>({});
  const [busyJobIds, setBusyJobIds] = useState<Record<string, boolean>>({});
  const busyJobIdsRef = useRef<Set<string>>(new Set());

  const loadJobs = useCallback(
    async (options: { notifyError?: boolean; signal?: AbortSignal } = {}) => {
      const activeToken = getToken();
      if (!activeToken) return;
      if (options.notifyError) setRefreshing(true);
      try {
        const payload = await fetchPluginJobs(activeToken);
        if (options.signal?.aborted) return;
        if (!payload || !Array.isArray(payload.jobs)) return;
        setJobs(payload.jobs);
        setSessions(Array.isArray(payload.sessions) ? payload.sessions : []);
      } catch (err) {
        if (options.signal?.aborted) return;
        if (options.notifyError) {
          showToast?.({
            tone: "error",
            message: err instanceof Error ? err.message : t("settings.apps.jobsLoadFailed"),
            dedupeKey: "plugin-jobs:load-error",
          });
        }
      } finally {
        if (!options.signal?.aborted && options.notifyError) {
          setRefreshing(false);
        }
      }
    },
    [getToken, showToast, t],
  );

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void loadJobs({ signal: controller.signal });
    return () => controller.abort();
  }, [loadJobs, token, visible]);

  const hasActiveJobs = useMemo(
    () => jobs.some((job) => ACTIVE_STATUSES.has(job.status)),
    [jobs],
  );

  useEffect(() => {
    if (!visible || !hasActiveJobs) return;
    const timer = window.setInterval(() => {
      void loadJobs();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs, loadJobs, visible]);

  const filteredJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return jobs;
    return jobs.filter((job) =>
      `${job.display_name} ${job.plugin} ${job.title} ${job.instructions} ${job.status}`
        .toLowerCase()
        .includes(q),
    );
  }, [jobs, searchQuery]);

  const updateJobInState = useCallback((updated: PluginJobRecord) => {
    setJobs((prev) => {
      const idx = prev.findIndex((item) => item.job_id === updated.job_id);
      if (idx === -1) return [updated, ...prev];
      const next = [...prev];
      next[idx] = updated;
      return next;
    });
  }, []);

  const runJobAction = useCallback(
    async (
      job: PluginJobRecord,
      action: () => Promise<{ job: PluginJobRecord }>,
      successMessage: string,
    ) => {
      if (busyJobIdsRef.current.has(job.job_id)) return;
      busyJobIdsRef.current.add(job.job_id);
      setBusyJobIds((prev) => ({ ...prev, [job.job_id]: true }));
      try {
        const res = await action();
        if (res?.job) {
          updateJobInState(res.job);
        }
        showToast?.({
          tone: "success",
          message: successMessage,
          dedupeKey: `plugin-jobs:action:${job.job_id}`,
        });
        void loadJobs();
      } catch (err) {
        showToast?.({
          tone: "error",
          message: err instanceof Error ? err.message : t("settings.apps.jobsActionFailed"),
          dedupeKey: `plugin-jobs:error:${job.job_id}`,
        });
        void loadJobs();
      } finally {
        busyJobIdsRef.current.delete(job.job_id);
        setBusyJobIds((prev) => {
          const next = { ...prev };
          delete next[job.job_id];
          return next;
        });
      }
    },
    [loadJobs, showToast, t, updateJobInState],
  );

  const handleApprove = useCallback(
    (job: PluginJobRecord) => {
      const chosenSession = selectedSessions[job.job_id] ?? "";
      if (job.requires_session && !chosenSession) {
        setSessionHints((prev) => ({
          ...prev,
          [job.job_id]: t("settings.apps.jobsSessionRequired"),
        }));
        return;
      }
      setSessionHints((prev) => {
        if (!(job.job_id in prev)) return prev;
        const next = { ...prev };
        delete next[job.job_id];
        return next;
      });
      void runJobAction(
        job,
        () =>
          approvePluginJob(client, {
            jobId: job.job_id,
            sessionKey: chosenSession || null,
          }),
        t("settings.apps.jobsApprovedToast", { title: job.title }),
      );
    },
    [client, runJobAction, selectedSessions, t],
  );

  const handleDeny = useCallback(
    (job: PluginJobRecord) => {
      void runJobAction(
        job,
        () => denyPluginJob(client, job.job_id),
        t("settings.apps.jobsDeniedToast", { title: job.title }),
      );
    },
    [client, runJobAction, t],
  );

  const handleCancel = useCallback(
    (job: PluginJobRecord) => {
      void runJobAction(
        job,
        () => cancelPluginJob(client, job.job_id),
        t("settings.apps.jobsCancelledToast", { title: job.title }),
      );
    },
    [client, runJobAction, t],
  );

  if (!visible || filteredJobs.length === 0) return null;

  return (
    <section
      data-testid="apps-plugin-jobs"
      className="rounded-panel bg-settings-surface px-3 py-3 sm:px-4"
    >
      <div className="settings-section-heading border-b border-border/45 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <SettingsSectionTitle>
            {t("settings.apps.jobsSection")}
          </SettingsSectionTitle>
          <span className="text-[12px] tabular-nums text-muted-foreground">
            <RollingNumber value={filteredJobs.length} />
          </span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="plugin-jobs-refresh"
          onClick={() => void loadJobs({ notifyError: true })}
          disabled={refreshing}
          aria-label={t("settings.apps.jobsRefresh")}
          className="h-7 shrink-0 gap-1.5 rounded-full px-2.5 text-[12px]"
        >
          {refreshing ? <LoadingRing className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
          <span>{t("settings.apps.jobsRefresh")}</span>
        </Button>
      </div>

      <div className="space-y-3 py-3">
        {filteredJobs.map((job) => {
          const isBusy = Boolean(busyJobIds[job.job_id]);
          const isPending = job.status === "pending_approval";
          const isActive = ACTIVE_STATUSES.has(job.status);
          const chosenSessionKey = selectedSessions[job.job_id] ?? "";
          const chosenSession = sessions.find((item) => item.key === chosenSessionKey);
          const sessionHint = sessionHints[job.job_id];
          const sharesResult = job.approved_share_result ?? job.share_result;
          const allowedTools = job.allowed_tools ?? [];
          const effectiveWorkspace =
            (isPending && chosenSession?.workspace_label)
            || job.effective_workspace_label
            || job.workspace_label;

          return (
            <article
              key={job.job_id}
              data-testid={`plugin-job-card:${job.job_id}`}
              className="min-w-0 rounded-control border border-border/60 bg-background/70 p-3 sm:p-3.5"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="min-w-0 break-words text-[14px] font-semibold leading-5 text-foreground">
                    {job.title}
                  </h4>
                  <span
                    data-testid={`plugin-job-status:${job.job_id}`}
                    className={cn(
                      "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium",
                      statusToneClass(job.status),
                    )}
                  >
                    {t(`settings.apps.jobsStatus.${job.status}`)}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-muted-foreground">
                  <span className="font-medium text-foreground/85">{job.display_name}</span>
                  <span className="font-mono text-[11px]">{job.plugin}</span>
                  <span
                    data-testid={`plugin-job-fingerprint:${job.job_id}`}
                    className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]"
                  >
                    {job.package_fingerprint.slice(0, 12)}
                  </span>
                </div>
              </div>

              <div className="mt-2.5 rounded-control bg-muted/45 px-3 py-2">
                <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t("settings.apps.jobsInstructionsLabel")}
                </div>
                <p
                  data-testid={`plugin-job-instructions:${job.job_id}`}
                  className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground"
                >
                  {job.instructions}
                </p>
              </div>

              <dl className="mt-2.5 grid grid-cols-1 gap-x-4 gap-y-2.5 text-[12px] sm:grid-cols-2">
                <div className="min-w-0">
                  <dt className="text-muted-foreground">{t("settings.apps.jobsTargetLabel")}</dt>
                  <dd
                    data-testid={`plugin-job-workspace:${job.job_id}`}
                    className="mt-0.5 break-words font-medium text-foreground"
                  >
                    {t("settings.apps.jobsWorkspaceValue", { workspace: effectiveWorkspace })}
                    {!isPending ? (
                      <span className="block text-[11px] font-normal text-muted-foreground">
                        {job.target_session_title
                          ? t("settings.apps.jobsConversationValue", { title: job.target_session_title })
                          : t("settings.apps.jobsHostWorkspaceRun")}
                      </span>
                    ) : null}
                  </dd>
                </div>

                <div className="min-w-0">
                  <dt className="text-muted-foreground">{t("settings.apps.jobsCapabilitiesLabel")}</dt>
                  <dd
                    data-testid={`plugin-job-capabilities:${job.job_id}`}
                    className="mt-0.5 break-words font-medium text-foreground"
                  >
                    {allowedTools.length > 0
                      ? t("settings.apps.jobsReadonlyCapability")
                      : t("settings.apps.jobsReasoningOnlyCapability")}
                    {allowedTools.length > 0 ? (
                      <span className="mt-1 flex flex-wrap gap-1">
                        {allowedTools.map((toolName) => (
                          <code
                            key={toolName}
                            className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-normal text-foreground/85"
                          >
                            {toolName}
                          </code>
                        ))}
                      </span>
                    ) : null}
                    <span className="mt-1 block text-[11px] font-normal text-muted-foreground">
                      {t("settings.apps.jobsCapabilityRestrictions")}
                    </span>
                  </dd>
                </div>

                <div className="min-w-0">
                  <dt className="text-muted-foreground">{t("settings.apps.jobsTimingLabel")}</dt>
                  <dd className="mt-0.5 font-medium text-foreground">
                    {job.delay_seconds > 0
                      ? t("settings.apps.jobsDelayedValue", { seconds: job.delay_seconds })
                      : t("settings.apps.jobsImmediateValue")}
                  </dd>
                </div>

                <div className="min-w-0">
                  <dt className="text-muted-foreground">{t("settings.apps.jobsSharingLabel")}</dt>
                  <dd
                    data-testid={`plugin-job-sharing:${job.job_id}`}
                    className="mt-0.5 font-medium text-foreground"
                  >
                    {sharesResult
                      ? t("settings.apps.jobsSharedWithPlugin")
                      : t("settings.apps.jobsHostOnly")}
                  </dd>
                </div>
              </dl>

              {isPending ? (
                <div className="mt-2.5">
                  <label
                    htmlFor={`plugin-job-session-${job.job_id}`}
                    className="block text-[12px] font-medium text-muted-foreground"
                  >
                    {job.requires_session
                      ? t("settings.apps.jobsSessionRequiredLabel")
                      : t("settings.apps.jobsSessionOptionalLabel")}
                  </label>
                  <select
                    id={`plugin-job-session-${job.job_id}`}
                    data-testid={`plugin-job-session:${job.job_id}`}
                    value={chosenSessionKey}
                    disabled={isBusy || !job.policy_valid}
                    onChange={(event) => {
                      const val = event.target.value;
                      setSelectedSessions((prev) => ({ ...prev, [job.job_id]: val }));
                      setSessionHints((prev) => {
                        if (!(job.job_id in prev)) return prev;
                        const next = { ...prev };
                        delete next[job.job_id];
                        return next;
                      });
                    }}
                    className="mt-1 h-9 w-full max-w-full rounded-control border border-input bg-background px-2.5 text-[13px] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option value="">
                      {job.requires_session
                        ? t("settings.apps.jobsSelectConversationPlaceholder")
                        : t("settings.apps.jobsHostWorkspaceRun")}
                    </option>
                    {sessions.map((session) => (
                      <option key={session.key} value={session.key}>
                        {session.workspace_label
                          ? `${session.title} (${session.workspace_label})`
                          : session.title}
                      </option>
                    ))}
                  </select>
                  {sessionHint ? (
                    <p className="mt-1 text-[12px] text-destructive" role="alert">
                      {sessionHint}
                    </p>
                  ) : null}
                  {!job.policy_valid ? (
                    <p className="mt-1 text-[12px] text-destructive">
                      {job.policy_reason || t("settings.apps.jobsPolicyInvalid")}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {job.result ? (
                <div className="mt-2.5 rounded-control border border-emerald-500/25 bg-emerald-500/5 px-3 py-2">
                  <div className="text-[11px] font-medium uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
                    {t("settings.apps.jobsResultLabel")}
                  </div>
                  <p
                    data-testid={`plugin-job-result:${job.job_id}`}
                    className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground"
                  >
                    {job.result}
                  </p>
                </div>
              ) : null}

              {job.error ? (
                <p
                  data-testid={`plugin-job-error:${job.job_id}`}
                  className="mt-2 break-words text-[12px] text-muted-foreground"
                >
                  {job.error}
                </p>
              ) : null}

              {isPending ? (
                <div
                  data-testid={`plugin-job-actions:${job.job_id}`}
                  className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-border/45 pt-2.5"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`plugin-job-deny:${job.job_id}`}
                    disabled={isBusy}
                    onClick={() => handleDeny(job)}
                    className="h-8 gap-1 rounded-full px-3 text-[12px]"
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>{t("settings.apps.jobsDeny")}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    data-testid={`plugin-job-approve:${job.job_id}`}
                    disabled={isBusy || !job.policy_valid}
                    onClick={() => handleApprove(job)}
                    className="h-8 gap-1 rounded-full px-3 text-[12px]"
                  >
                    {isBusy ? <LoadingRing className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
                    <span>{t("settings.apps.jobsApprove")}</span>
                  </Button>
                </div>
              ) : isActive ? (
                <div
                  data-testid={`plugin-job-actions:${job.job_id}`}
                  className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-border/45 pt-2.5"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`plugin-job-cancel:${job.job_id}`}
                    disabled={isBusy}
                    onClick={() => handleCancel(job)}
                    className="h-8 gap-1 rounded-full px-3 text-[12px]"
                  >
                    {isBusy ? <LoadingRing className="h-3.5 w-3.5" /> : <PauseCircle className="h-3.5 w-3.5" />}
                    <span>{t("settings.apps.jobsCancel")}</span>
                  </Button>
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { motion } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Check, CircleAlert, ExternalLink, X } from "@/icons";
import { useTranslation } from "react-i18next";

import { channelUiPresentation } from "@/channel-plugins/registry";
import { channelValidationMessage } from "@/components/settings/channels/validationMessages";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import {
  AnimatedPresencePanel,
  BlurMorph,
  useMotionAllowed,
} from "@/components/ui/motion-primitives";
import type { ChannelValidationPayload, NanobotFeatureInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

function channelValidationStatusLabel(
  status: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const labels: Record<string, string> = {
    connected: "Connected",
    configured: "Not verified",
    needs_setup: "Needs setup",
    invalid: "Invalid",
    unsupported: "Manual setup",
  };
  return t(`settings.channels.validation.${status}`, {
    defaultValue: labels[status] ?? "Checked",
  });
}

export function channelValidationStatusClass(status: string): string {
  if (status === "connected") {
    return "bg-emerald-500/10 text-emerald-700 dark:text-emerald-200";
  }
  if (status === "configured") {
    return "bg-blue-500/10 text-blue-700 dark:text-blue-200";
  }
  if (status === "invalid") {
    return "bg-destructive/10 text-destructive";
  }
  return "bg-muted text-muted-foreground";
}

export function channelValidationStatusIcon(status: string): ReactNode {
  if (status === "connected") {
    return <Check className="h-3.5 w-3.5" aria-hidden />;
  }
  if (status === "invalid") {
    return <X className="h-3.5 w-3.5" aria-hidden />;
  }
  return <CircleAlert className="h-3.5 w-3.5" aria-hidden />;
}

function AnimatedCheckIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  const allowed = useMotionAllowed();
  if (!allowed) {
    return <Check className={className} aria-hidden />;
  }
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <motion.path
        d="M5 13l4 4L19 7"
        initial={{ pathLength: 0, opacity: 0.4 }}
        animate={{ pathLength: 1, opacity: 1 }}
        transition={MOTION_SPRINGS.bouncy}
      />
    </svg>
  );
}

function describeRingArc(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
  const toPoint = (deg: number) => {
    const rad = ((deg - 90) * Math.PI) / 180;
    return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)] as const;
  };
  const [x1, y1] = toPoint(startDeg);
  const [x2, y2] = toPoint(endDeg);
  const largeArc = endDeg - startDeg > 180 ? 1 : 0;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

function segmentColorClass(status: string): string {
  if (status === "pass") return "text-emerald-600 dark:text-emerald-400";
  if (status === "fail") return "text-destructive";
  if (status === "warn") return "text-amber-600 dark:text-amber-400";
  return "text-muted-foreground";
}

function ValidationProgressRing({
  checks,
  settledCount,
  validating,
  finished,
  allPassed,
}: {
  checks: Array<{ id: string; status: string }>;
  settledCount: number;
  validating: boolean;
  finished: boolean;
  allPassed: boolean;
}) {
  const allowed = useMotionAllowed();
  const count = checks.length;
  const completedBadge = finished && allPassed;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute right-3 top-3 grid h-7 w-7 place-items-center"
    >
      <BlurMorph
        contentKey={completedBadge ? "complete" : validating ? "validating" : "progress"}
        variant="icon"
      >
        {completedBadge ? (
          <span className="grid h-6 w-6 place-items-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
            <AnimatedCheckIcon className="h-3.5 w-3.5" />
          </span>
        ) : validating || count === 0 ? (
          <LoadingRing className="h-5 w-5 text-muted-foreground/75" />
        ) : (
          <svg viewBox="0 0 28 28" className="h-6 w-6" fill="none" strokeWidth={2.5} strokeLinecap="round">
            {count === 1 ? (
              <>
                <circle cx={14} cy={14} r={10} className="text-border" stroke="currentColor" opacity={0.55} />
                {allowed ? (
                  <motion.circle
                    cx={14}
                    cy={14}
                    r={10}
                    transform="rotate(-90 14 14)"
                    stroke="currentColor"
                    className={settledCount >= 1 ? segmentColorClass(checks[0].status) : "text-muted-foreground"}
                    initial={{ pathLength: 0.15, opacity: 0.45 }}
                    animate={{
                      pathLength: settledCount >= 1 ? 1 : 0.25,
                      opacity: settledCount >= 1 ? 1 : 0.5,
                    }}
                    transition={MOTION_SPRINGS.gentle}
                  />
                ) : (
                  <circle
                    cx={14}
                    cy={14}
                    r={10}
                    stroke="currentColor"
                    className={settledCount >= 1 ? segmentColorClass(checks[0].status) : "text-muted-foreground/40"}
                    opacity={settledCount >= 1 ? 1 : 0.4}
                  />
                )}
              </>
            ) : (
              checks.map((check, index) => {
                const step = 360 / count;
                const gap = Math.min(18, step * 0.24);
                const d = describeRingArc(14, 14, 10, index * step + gap / 2, (index + 1) * step - gap / 2);
                const settled = finished || index < settledCount;
                const active = !finished && index === settledCount;
                return (
                  <g key={check.id}>
                    <path d={d} stroke="currentColor" className="text-border" opacity={0.55} />
                    {settled || active ? (
                      allowed ? (
                        <motion.path
                          d={d}
                          stroke="currentColor"
                          className={settled ? segmentColorClass(check.status) : "text-muted-foreground"}
                          initial={{ pathLength: 0, opacity: 0.35 }}
                          animate={{
                            pathLength: settled ? 1 : 0.35,
                            opacity: settled ? 1 : 0.55,
                          }}
                          transition={MOTION_SPRINGS.gentle}
                        />
                      ) : (
                        <path
                          d={d}
                          stroke="currentColor"
                          className={settled ? segmentColorClass(check.status) : "text-muted-foreground/50"}
                        />
                      )
                    ) : null}
                  </g>
                );
              })
            )}
          </svg>
        )}
      </BlurMorph>
    </div>
  );
}

function channelValidationCheckIcon(status: string): ReactNode {
  if (status === "pass") return <AnimatedCheckIcon className="h-3.5 w-3.5" />;
  if (status === "fail") return <X className="h-3.5 w-3.5" aria-hidden />;
  return <CircleAlert className="h-3.5 w-3.5" aria-hidden />;
}

function channelValidationCheckIconClass(status: string): string {
  if (status === "pass") return "text-emerald-600";
  if (status === "fail") return "text-destructive";
  if (status === "warn") return "text-amber-600";
  return "text-muted-foreground";
}

function visibleValidationChecks(validation: ChannelValidationPayload | null) {
  return (validation?.checks ?? []).filter(
    (check) => check.id !== "manual_review"
      && !(check.id.startsWith("field:") && check.status === "pass"),
  ).slice(0, 6);
}

export function ChannelValidationProgress({
  validation,
  validating,
  feature,
}: {
  validation: ChannelValidationPayload | null;
  validating: boolean;
  feature: NanobotFeatureInfo;
}) {
  const { t } = useTranslation();
  const allowed = useMotionAllowed();
  const checks = useMemo(() => visibleValidationChecks(validation), [validation]);
  const [reveal, setReveal] = useState<{
    validation: ChannelValidationPayload | null;
    settledCheckCount: number;
  }>({ validation: null, settledCheckCount: 0 });
  const settledCheckCount = reveal.validation === validation ? reveal.settledCheckCount : 0;

  useEffect(() => {
    if (validating || !validation) {
      setReveal({ validation: null, settledCheckCount: 0 });
      return;
    }
    setReveal({ validation, settledCheckCount: 0 });
    const timers = checks.map((_, index) => window.setTimeout(
      () => setReveal((current) => (
        current.validation === validation
          ? { validation, settledCheckCount: index + 1 }
          : current
      )),
      (index + 1) * 260,
    ));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [checks, validating, validation]);

  if (!validating && !validation) return null;

  const finished = Boolean(validation) && !validating && settledCheckCount >= checks.length;
  const shownChecks = finished ? checks : checks.slice(0, settledCheckCount + 1);
  const status = validation?.status ?? (feature.configured ? "configured" : "needs_setup");
  const allPassed = status === "connected" && checks.every((check) => check.status === "pass");
  const presentation = channelUiPresentation(feature.name, feature.webui);
  const identity = validation?.identity?.name
    || presentation?.displayName || feature.display_name;
  const workspace = validation?.identity?.workspace;

  const cardContent = (
    <>
      <ValidationProgressRing
        checks={checks}
        settledCount={settledCheckCount}
        validating={validating}
        finished={finished}
        allPassed={allPassed}
      />
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="space-y-2.5"
      >
        {validating ? (
          <div className="flex items-center gap-2 pe-9 px-2.5 text-[12px] font-medium text-foreground/85">
            <LoadingRing className="h-3.5 w-3.5 text-muted-foreground" />
            {t("settings.channels.checking", { defaultValue: "Checking..." })}
          </div>
        ) : null}
        {!validating ? shownChecks.map((check, index) => {
          const pending = !finished && index === settledCheckCount;
          const rowInner = (
            <>
              <span className={cn(
                "mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center",
                pending ? "text-muted-foreground" : channelValidationCheckIconClass(check.status),
              )}>
                <BlurMorph
                  contentKey={pending ? "pending" : check.status}
                  variant="icon"
                >
                  {pending
                    ? <LoadingRing className="h-3.5 w-3.5" />
                    : channelValidationCheckIcon(check.status)}
                </BlurMorph>
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-x-2 font-medium text-foreground/85">
                  <span className="min-w-0 truncate">{channelValidationMessage(check.label, t)}</span>
                  {!pending && check.action_url ? (
                    <a
                      href={check.action_url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-foreground underline decoration-border underline-offset-4"
                    >
                      {t("settings.channels.open")}
                      <ExternalLink className="h-3 w-3" aria-hidden />
                    </a>
                  ) : null}
                </div>
                {!pending && check.status !== "pass" && check.message ? (
                  <div className="text-muted-foreground">
                    {channelValidationMessage(check.message, t)}
                  </div>
                ) : null}
              </div>
            </>
          );

          if (!allowed) {
            return (
              <div
                key={check.id}
                className="flex gap-2 ps-2.5 pe-9 text-[12px] leading-5"
              >
                {rowInner}
              </div>
            );
          }

          return (
            <motion.div
              key={check.id}
              layout="position"
              initial={{ opacity: 0, y: -4, filter: "blur(2px)" }}
              animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
              transition={{ duration: 0.2, ease: MOTION_EASE }}
              className="flex gap-2 ps-2.5 pe-9 text-[12px] leading-5"
            >
              {rowInner}
            </motion.div>
          );
        }) : null}
        <AnimatedPresencePanel open={finished}>
          <div
            className={cn(
              "flex items-center gap-2 rounded-control px-2.5 py-2 text-[12px] font-medium",
              channelValidationStatusClass(status),
            )}
          >
            {status === "connected" ? <AnimatedCheckIcon className="h-3.5 w-3.5" /> : channelValidationStatusIcon(status)}
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold">{identity}</span>
              {workspace ? <span className="block truncate font-normal">{workspace}</span> : null}
            </span>
            <span className="lowercase">{channelValidationStatusLabel(status, t)}</span>
          </div>
        </AnimatedPresencePanel>
      </div>
    </>
  );

  if (!allowed) {
    return (
      <div className="relative rounded-control border border-border/60 bg-muted/25 px-3 py-3">
        {cardContent}
      </div>
    );
  }

  return (
    <motion.div
      layout
      transition={MOTION_SPRINGS.gentle}
      className="relative rounded-control border border-border/60 bg-muted/25 px-3 py-3"
    >
      {cardContent}
    </motion.div>
  );
}

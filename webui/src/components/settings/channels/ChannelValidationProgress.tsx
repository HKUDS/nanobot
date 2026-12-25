import { useEffect, useState, type ReactNode } from "react";
import { m } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Check, CircleAlert, ExternalLink, X } from "@/icons";
import { useTranslation } from "react-i18next";

import { localizedChannelDisplayName } from "./ChannelIdentity";
import { channelValidationMessage } from "./validationMessages";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { AnimatedPresencePanel, BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import type { ChannelValidationPayload, NanobotFeatureInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

const labels: Record<string, string> = {
  connected: "Connected",
  configured: "Not verified",
  needs_setup: "Needs setup",
  invalid: "Invalid",
  unsupported: "Manual setup",
};

export function channelValidationStatusClass(status: string): string {
  if (status === "connected") return "bg-emerald-500/10 text-emerald-700 dark:text-emerald-200";
  if (status === "configured") return "bg-blue-500/10 text-blue-700 dark:text-blue-200";
  if (status === "invalid") return "bg-destructive/10 text-destructive";
  return "bg-muted text-muted-foreground";
}

export function channelValidationStatusIcon(status: string): ReactNode {
  const Icon = status === "connected" ? Check : status === "invalid" ? X : CircleAlert;
  return <Icon className="h-3.5 w-3.5" aria-hidden />;
}

function AnimatedCheckIcon() {
  if (!useMotionAllowed()) return channelValidationStatusIcon("connected");
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4}
      strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5" aria-hidden="true">
      <m.path d="M5 13l4 4L19 7" initial={{ pathLength: 0, opacity: 0.4 }}
        animate={{ pathLength: 1, opacity: 1 }} transition={MOTION_SPRINGS.bouncy} />
    </svg>
  );
}

function checkColor(status: string, ring = false) {
  if (status === "pass") return ring ? "text-emerald-600 dark:text-emerald-400" : "text-emerald-600";
  if (status === "warn") return ring ? "text-amber-600 dark:text-amber-400" : "text-amber-600";
  if (status === "fail") return "text-destructive";
  return "text-muted-foreground";
}

function arc(index: number, count: number) {
  const step = 360 / count;
  const inset = Math.min(9, step * 0.12);
  const point = (degrees: number) => {
    const radians = ((degrees - 90) * Math.PI) / 180;
    return `${(14 + 10 * Math.cos(radians)).toFixed(2)} ${(14 + 10 * Math.sin(radians)).toFixed(2)}`;
  };
  // A single check uses a full circle. The remaining arcs are always under 180 degrees.
  return `M ${point(index * step + inset)} A 10 10 0 0 1 ${point((index + 1) * step - inset)}`;
}

type Checks = ChannelValidationPayload["checks"];

function ValidationProgressRing({ checks, settled, validating, complete }: {
  checks: Checks;
  settled: number;
  validating: boolean;
  complete: boolean;
}) {
  const allowed = useMotionAllowed();
  const count = checks.length;
  const circle = { cx: 14, cy: 14, r: 10, stroke: "currentColor" };
  function segment(check: Checks[number], index: number) {
    const done = index < settled;
    const color = checkColor(check.status, true);
    if (count === 1) {
      return (
        <>
          <circle {...circle} className="text-border" opacity={0.55} />
          {allowed ? (
            <m.circle {...circle} transform="rotate(-90 14 14)" className={done ? color : "text-muted-foreground"}
              initial={{ pathLength: 0.15, opacity: 0.45 }}
              animate={done ? { pathLength: 1, opacity: 1 } : { pathLength: 0.25, opacity: 0.5 }}
              transition={MOTION_SPRINGS.gentle} />
          ) : <circle {...circle} className={done ? color : "text-muted-foreground/40"} opacity={done ? 1 : 0.4} />}
        </>
      );
    }
    const path = { d: arc(index, count), stroke: "currentColor" };
    return (
      <g key={check.id}>
        <path {...path} className="text-border" opacity={0.55} />
        {index <= settled && (allowed ? (
          <m.path {...path} className={done ? color : "text-muted-foreground"}
            initial={{ pathLength: 0, opacity: 0.35 }}
            animate={done ? { pathLength: 1, opacity: 1 } : { pathLength: 0.35, opacity: 0.55 }}
            transition={MOTION_SPRINGS.gentle} />
        ) : <path {...path} className={done ? color : "text-muted-foreground/50"} />)}
      </g>
    );
  }
  return (
    <div aria-hidden="true" className="pointer-events-none absolute right-3 top-3 grid h-7 w-7 place-items-center">
      <BlurMorph contentKey={complete ? "complete" : validating ? "validating" : "progress"} variant="icon">
        {complete ? (
          <span className="grid h-6 w-6 place-items-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
            <AnimatedCheckIcon />
          </span>
        ) : validating || !count ? (
          <LoadingRing className="h-5 w-5 text-muted-foreground/75" />
        ) : (
          <svg viewBox="0 0 28 28" className="h-6 w-6" fill="none" strokeWidth={2.5} strokeLinecap="round">
            {count === 1 ? segment(checks[0], 0) : checks.map(segment)}
          </svg>
        )}
      </BlurMorph>
    </div>
  );
}

function useProgress(validation: ChannelValidationPayload | null, validating: boolean) {
  const checks = (validation?.checks ?? []).filter((check) => check.id !== "manual_review"
    && !(check.id.startsWith("field:") && check.status === "pass"));
  const [reveal, setReveal] = useState<{ result: ChannelValidationPayload; count: number } | null>(null);
  const count = checks.length;
  useEffect(() => {
    setReveal(null);
    if (validating || !validation) return;
    const timers = Array.from({ length: count }, (_, index) => window.setTimeout(
      () => setReveal({ result: validation, count: index + 1 }), (index + 1) * 260,
    ));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [validation, validating, count]);
  const settled = reveal && reveal.result === validation ? reveal.count : 0;
  return { checks, settled, finished: !validating && !!validation && settled >= count };
}

export function ChannelValidationProgress({ validation, validating, feature }: {
  validation: ChannelValidationPayload | null;
  validating: boolean;
  feature: NanobotFeatureInfo;
}) {
  const { t } = useTranslation();
  const allowed = useMotionAllowed();
  const { checks, settled, finished } = useProgress(validation, validating);
  if (!validating && !validation) return null;
  const status = validation?.status ?? (feature.configured ? "configured" : "needs_setup");
  const complete = finished && status === "connected" && checks.every((check) => check.status === "pass");
  const identity = validation?.identity?.name || localizedChannelDisplayName(feature, t);
  const workspace = validation?.identity?.workspace;

  function row(check: Checks[number], index: number) {
    const pending = index === settled;
    const color = pending ? "text-muted-foreground" : checkColor(check.status);
    const content = <>
      <span className={cn("mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center", color)}>
        <BlurMorph contentKey={pending ? "pending" : check.status} variant="icon">
          {pending ? <LoadingRing className="h-3.5 w-3.5" /> : check.status === "pass" ? <AnimatedCheckIcon />
            : channelValidationStatusIcon(check.status === "fail" ? "invalid" : "configured")}
        </BlurMorph>
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-x-2 font-medium text-foreground/85">
          <span className="min-w-0 truncate">{channelValidationMessage(check.label, t)}</span>
          {!pending && check.action_url && (
            <a href={check.action_url} target="_blank" rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-foreground underline decoration-border underline-offset-4">
              {t("settings.channels.open")}
              <ExternalLink className="h-3 w-3" aria-hidden />
            </a>
          )}
        </div>
        {!pending && check.status !== "pass" && check.message && (
          <div className="text-muted-foreground">{channelValidationMessage(check.message, t)}</div>
        )}
      </div>
    </>;
    const className = "flex gap-2 ps-2.5 pe-9 text-[12px] leading-5";
    return allowed ? (
      <m.div key={check.id} className={className} layout="position"
        initial={{ opacity: 0, y: -4, filter: "blur(2px)" }}
        animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
        transition={{ duration: 0.2, ease: MOTION_EASE }}>
        {content}
      </m.div>
    ) : <div key={check.id} className={className}>{content}</div>;
  }

  const card = <>
    <ValidationProgressRing checks={checks} settled={settled} validating={validating} complete={complete} />
    <div role="status" aria-live="polite" aria-atomic="true" className="space-y-2.5">
      {validating ? (
        <div className="flex items-center gap-2 pe-9 px-2.5 text-[12px] font-medium text-foreground/85">
          <LoadingRing className="h-3.5 w-3.5 text-muted-foreground" />
          {t("settings.channels.checking", "Checking...")}
        </div>
      ) : checks.slice(0, settled + 1).map(row)}
      <AnimatedPresencePanel open={finished}>
        <div className={cn(
          "flex items-center gap-2 rounded-control px-2.5 py-2 text-[12px] font-medium",
          channelValidationStatusClass(status),
        )}>
          {status === "connected" ? <AnimatedCheckIcon /> : channelValidationStatusIcon(status)}
          <span className="min-w-0 flex-1">
            <span className="block truncate font-semibold">{identity}</span>
            {workspace && <span className="block truncate font-normal">{workspace}</span>}
          </span>
          <span className="lowercase">{t(`settings.channels.validation.${status}`, { defaultValue: labels[status] ?? "Checked" })}</span>
        </div>
      </AnimatedPresencePanel>
    </div>
  </>;
  const className = "relative rounded-control border border-border/60 bg-muted/25 px-3 py-3";
  return allowed ? <m.div layout transition={MOTION_SPRINGS.gentle} className={className}>{card}</m.div>
    : <div className={className}>{card}</div>;
}

import { useMemo } from "react";
import { AlertCircle, Globe2, WebSearchIcon } from "@/icons";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";

import { ActivityStep } from "@/components/thread/activity/ActivityStep";
import { WebActivityRow } from "@/components/thread/activity/WebActivityRow";
import {
  presentWebSearchAction,
  type WebSearchRunModel,
} from "@/components/thread/activity/web-search-model";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { browserSafeFaviconUrls } from "@/lib/provider-brand";
import { cn } from "@/lib/utils";

export function WebSearchRun({ run, turnActive }: { run: WebSearchRunModel; turnActive: boolean }) {
  return (
    <>
      <WebSearchActionRow run={run} turnActive={turnActive} />
      {run.sources.map((source, index) => (
        <WebActivityRow
          key={source.href}
          title={source.title}
          href={source.href}
          host={source.host}
          displayUrl={source.displayUrl}
          animateEnter={turnActive}
          enterDelay={Math.min(index, 6) * 0.035}
        />
      ))}
    </>
  );
}

export function WebSearchActionRow({ run, turnActive }: { run: WebSearchRunModel; turnActive: boolean }) {
  const { t } = useTranslation();
  const active = run.status === "running" && turnActive;
  const status = run.status === "running" && !turnActive ? "done" : run.status;
  const presentation = presentWebSearchAction(run.query, status, run.target, t);
  const sourceHosts = useMemo(() => {
    const hosts: string[] = [];
    const seen = new Set<string>();
    for (const source of run.sources) {
      if (!source.host || seen.has(source.host)) continue;
      seen.add(source.host);
      hosts.push(source.host);
      if (hosts.length >= 4) break;
    }
    return hosts;
  }, [run.sources]);

  return (
    <ActivityStep
      icon={status === "error" ? AlertCircle : WebSearchIcon}
      active={active}
      tone={status === "error" ? "error" : status === "done" ? "success" : "active"}
      label={presentation.label}
      detail={presentation.detail}
      labelClassName={presentation.detail ? "max-w-[50%]" : undefined}
      trailing={sourceHosts.length > 0 ? (
        <SourceFaviconStack hosts={sourceHosts} animate={turnActive} />
      ) : undefined}
    />
  );
}

function SourceFaviconStack({ hosts, animate }: { hosts: string[]; animate: boolean }) {
  return (
    <span
      aria-hidden
      className="ml-1 inline-flex shrink-0 items-center -space-x-1"
    >
      {hosts.map((host, index) => (
        <StackedSourceFavicon
          key={host}
          host={host}
          index={index}
          animate={animate}
        />
      ))}
    </span>
  );
}

function StackedSourceFavicon({ host, index, animate }: { host: string; index: number; animate: boolean }) {
  const motionAllowed = useMotionAllowed();
  const candidates = useMemo(() => browserSafeFaviconUrls(host), [host]);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(candidates);

  const badgeClass = "relative inline-grid h-4 w-4 place-items-center overflow-hidden rounded-full bg-background ring-1 ring-border/70";
  const inner = logoUrl ? (
    <img
      src={logoUrl}
      alt=""
      className={cn(
        "h-3 w-3 rounded-full object-contain transition-opacity duration-150",
        logoLoaded ? "opacity-100" : "opacity-0",
      )}
      decoding="async"
      loading="lazy"
      referrerPolicy="no-referrer"
      draggable={false}
      onLoad={onLogoLoad}
      onError={onLogoError}
    />
  ) : (
    <Globe2 className="h-2.5 w-2.5 text-muted-foreground/65" />
  );

  if (animate && motionAllowed) {
    return (
      <motion.span
        initial={{ opacity: 0, scale: 0.7 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ ...MOTION_SPRINGS.snappy, delay: index * 0.04 }}
        className={badgeClass}
      >
        {inner}
      </motion.span>
    );
  }

  return <span className={badgeClass}>{inner}</span>;
}

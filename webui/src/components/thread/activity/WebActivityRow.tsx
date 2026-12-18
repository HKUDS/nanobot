import { useMemo } from "react";

import { ActivityStep, type ActivityStepTone } from "@/components/thread/activity/ActivityStep";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { browserSafeFaviconUrls } from "@/lib/provider-brand";
import { cn } from "@/lib/utils";

interface WebActivityRowProps {
  action?: string;
  title: string;
  href: string;
  host: string;
  displayUrl: string;
  active?: boolean;
  tone?: ActivityStepTone;
  animateEnter?: boolean;
  enterDelay?: number;
}

export function WebActivityRow({
  action,
  title,
  href,
  host,
  displayUrl,
  active = false,
  tone = active ? "active" : "neutral",
  animateEnter = false,
  enterDelay = 0,
}: WebActivityRowProps) {
  const candidates = useMemo(() => browserSafeFaviconUrls(host), [host]);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(candidates);

  return (
    <ActivityStep
      showMarker={false}
      active={active}
      tone={tone}
      animateEnter={animateEnter}
      enterDelay={enterDelay}
      className="text-[12px]"
      label={(
        <a
          href={href}
          target="_blank"
          rel="noreferrer noopener"
          aria-label={action ? `${action} ${title}` : `${title}, ${displayUrl}`}
          className="group/weblink relative flex min-w-0 items-center gap-1.5 overflow-hidden font-normal transition-colors duration-150"
        >
          {logoUrl ? (
            <img
              src={logoUrl}
              alt=""
              className={cn(
                "h-3.5 w-3.5 shrink-0 rounded-mark object-contain transition-opacity duration-150",
                logoLoaded ? "opacity-100" : "pointer-events-none absolute opacity-0",
                active && "motion-safe:animate-pulse",
              )}
              decoding="async"
              loading="lazy"
              referrerPolicy="no-referrer"
              draggable={false}
              onLoad={onLogoLoad}
              onError={onLogoError}
              data-testid={`activity-web-favicon-${host}`}
            />
          ) : null}
          {action ? (
            <span className={cn("shrink-0", tone === "error" ? "text-destructive/85" : "text-muted-foreground")}>
              {action}
            </span>
          ) : null}
          <span className="min-w-0 truncate text-foreground/85 group-hover/weblink:text-content-link">
            {title}
          </span>
        </a>
      )}
      contentClassName="overflow-hidden"
    />
  );
}

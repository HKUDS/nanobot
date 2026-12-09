import { Globe2 } from "@/icons";
import { useMemo } from "react";

import { ActivityStep, type ActivityStepTone } from "@/components/thread/activity/ActivityStep";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { browserSafeFaviconUrls } from "@/lib/provider-brand";
import { cn } from "@/lib/utils";

interface WebActivityRowProps {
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
  title,
  href,
  host,
  displayUrl,
  active = false,
  tone = active ? "active" : "neutral",
  animateEnter = false,
  enterDelay = 0,
}: WebActivityRowProps) {
  return (
    <ActivityStep
      marker={<WebFavicon host={host} active={active} />}
      active={active}
      tone={tone}
      animateEnter={animateEnter}
      enterDelay={enterDelay}
      label={(
        <a
          href={href}
          target="_blank"
          rel="noreferrer noopener"
          aria-label={`${title}, ${displayUrl}`}
          className="group/weblink flex min-w-0 items-center gap-2 overflow-hidden text-content-link transition-colors duration-150 hover:text-[var(--web-activity-link-hover)]"
        >
          <span className="min-w-0 truncate font-medium">{title}</span>
          <span
            className={cn(
              "max-w-[9rem] shrink truncate rounded-full bg-muted/65 px-2.5 py-0.5 font-mono text-ui-label leading-4 text-muted-foreground sm:max-w-[18rem]",
              "transition-[transform,background-color,color] duration-150 motion-safe:group-hover/weblink:translate-x-0.5 motion-safe:group-hover/weblink:bg-muted/90",
            )}
            data-testid="activity-web-url"
          >
            {displayUrl}
          </span>
        </a>
      )}
      contentClassName="overflow-hidden"
    />
  );
}

function WebFavicon({ host, active }: { host: string; active: boolean }) {
  const candidates = useMemo(() => browserSafeFaviconUrls(host), [host]);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(candidates);

  if (!logoUrl) {
    return <Globe2 className="h-4 w-4 shrink-0 text-muted-foreground/52" aria-hidden />;
  }

  return (
    <img
      src={logoUrl}
      alt=""
      className={cn(
        "h-4 w-4 shrink-0 rounded-mark object-contain transition-opacity duration-150",
        logoLoaded ? "opacity-100" : "opacity-0",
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
  );
}

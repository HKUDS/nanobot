import { useMemo, type ComponentProps } from "react";
import { browserSafeFaviconUrls } from "@/lib/provider-brand";
import { cn } from "@/lib/utils";
import { ActivityStep } from "./ActivityStep";
import { useActivityLogo } from "./CliAppLogoMark";
import type { WebSearchRunModel } from "./web-search-model";

type WebActivityRowProps = WebSearchRunModel["sources"][number] & { action?: string }
  & Pick<ComponentProps<typeof ActivityStep>, "active" | "tone" | "animateEnter" | "enterDelay">;

export function WebActivityRow({
  action, title, href, host, displayUrl, active = false, tone = active ? "active" : "neutral", animateEnter, enterDelay,
}: WebActivityRowProps) {
  const candidates = useMemo(() => browserSafeFaviconUrls(host), [host]);
  const logo = useActivityLogo(candidates, "h-3.5 w-3.5 shrink-0 rounded-mark", "pointer-events-none absolute opacity-0");
  const label = (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      aria-label={action ? `${action} ${title}` : `${title}, ${displayUrl}`}
      className="group/weblink relative flex min-w-0 items-center gap-1.5 overflow-hidden font-normal transition-colors duration-150"
    >
      {logo && (
        <img
          {...logo}
          className={cn(logo.className, active && "motion-safe:animate-pulse")}
          referrerPolicy="no-referrer"
          draggable={false}
          data-testid={`activity-web-favicon-${host}`}
        />
      )}
      {action ? <span className={cn("shrink-0", tone === "error" ? "text-destructive/85" : "text-muted-foreground")}>{action}</span> : null}
      <span className="min-w-0 truncate text-foreground/85 group-hover/weblink:text-content-link">{title}</span>
    </a>
  );
  return (
    <ActivityStep
      {...{ active, tone, label, animateEnter, enterDelay }}
      showMarker={false}
      className="text-[12px]"
      contentClassName="overflow-hidden"
    />
  );
}

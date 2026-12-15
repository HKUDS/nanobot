import { useMemo } from "react";

import { capabilityInitials } from "@/components/CliAppMentionText";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { Terminal } from "@/icons";
import { logoFallbackUrls } from "@/lib/provider-brand";
import type { CliAppInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

export function CliAppLogoMark({
  name,
  app,
  active,
  failed,
}: {
  name: string;
  app?: CliAppInfo;
  active: boolean;
  failed: boolean;
}) {
  const logoUrls = useMemo(() => logoFallbackUrls(app?.logo_url), [app?.logo_url]);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(logoUrls);
  const color = failed ? "var(--traj-error)" : app?.brand_color || "var(--traj-branch-2)";
  const showMonogram = !logoUrl && Boolean(app);

  return (
    <span
      data-testid={`activity-cli-logo-${name.toLowerCase()}`}
      className={cn(
        "grid h-4 w-4 shrink-0 place-items-center overflow-hidden rounded-mark",
        showMonogram
          ? "text-[6.5px] font-semibold text-white"
          : failed
            ? "text-destructive/85"
            : "text-muted-foreground",
        active && "motion-safe:animate-pulse",
      )}
      style={{ backgroundColor: showMonogram ? color : "transparent" }}
      aria-hidden
    >
      {logoUrl ? (
        <img
          src={logoUrl}
          alt=""
          decoding="async"
          loading="lazy"
          className={cn(
            "h-full w-full object-contain transition-opacity duration-150",
            logoLoaded ? "opacity-100" : "opacity-0",
          )}
          onLoad={onLogoLoad}
          onError={onLogoError}
        />
      ) : app ? (
        capabilityInitials(app).slice(0, 2)
      ) : (
        <Terminal className="h-3.5 w-3.5" aria-hidden />
      )}
    </span>
  );
}

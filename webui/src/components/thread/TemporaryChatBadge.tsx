import { useTranslation } from "react-i18next";

import { TemporaryChatIcon } from "@/icons";
import { HoverHint } from "@/components/ui/hover-hint";
import { cn } from "@/lib/utils";

interface TemporaryChatBadgeProps {
  className?: string;
}

export function TemporaryChatBadge({ className }: TemporaryChatBadgeProps) {
  const { t } = useTranslation();
  const detail = `${t("temporaryChat.retention")} ${t("temporaryChat.expiration")}`;
  return (
    <HoverHint content={detail} side="bottom" showOnFocus>
      <span
        tabIndex={0}
        data-testid="temporary-chat-badge"
        className={cn(
          "host-no-drag inline-flex h-5 shrink-0 select-none items-center gap-1 rounded-full bg-foreground/[0.06] px-2 text-ui-micro font-medium leading-none text-muted-foreground transition-colors hover:bg-foreground/[0.09] hover:text-foreground/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-white/[0.08] dark:hover:bg-white/[0.12]",
          className,
        )}
      >
        <TemporaryChatIcon className="h-3 w-3 shrink-0 text-[var(--temporary-control-active)]" aria-hidden />
        <span>{t("temporaryChat.badge")}</span>
      </span>
    </HoverHint>
  );
}

import { useTranslation } from "react-i18next";
import { PlayPauseIcon } from "@/components/icons/PlayPauseIcon";
import { HoverHint } from "@/components/ui/tooltip";

export function ContextReplayButton({
  disabled,
  playing = false,
  paused = false,
  onToggle,
  onPlay,
}: {
  disabled: boolean;
  playing?: boolean;
  paused?: boolean;
  onToggle?: () => void;
  onPlay?: () => void;
}) {
  const { t } = useTranslation();
  const label = playing
    ? t("thread.composer.context.pauseHistory", { defaultValue: "Pause context history" })
    : paused
      ? t("thread.composer.context.resumeHistory", { defaultValue: "Resume context history" })
      : t("thread.composer.context.playHistory", { defaultValue: "Play context history" });
  return <HoverHint content={label} side="top" enabled={!disabled}><button type="button" aria-label={label} aria-pressed={playing} disabled={disabled} onClick={onToggle ?? onPlay}
    className="context-inspector-surface liquid-glass-modal grid size-14 shrink-0 place-items-center rounded-[20px] text-foreground/80 transition-colors enabled:hover:bg-muted enabled:hover:text-orange-500 disabled:cursor-default disabled:text-foreground/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <PlayPauseIcon playing={playing} className="size-[18px]" />
  </button></HoverHint>;
}

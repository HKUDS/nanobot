import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Menu, TemporaryChatIcon } from "@/icons";
import { ThemeToggleIcon } from "@/components/icons/ThemeToggleIcon";
import { Button } from "@/components/ui/button";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { TemporaryChatBadge } from "@/components/thread/TemporaryChatBadge";
import { HoverHint } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { SessionHandle } from "@/lib/types";

const controlsClassName = cn(
  "pointer-events-auto flex items-center gap-0.5 rounded-compact bg-background p-px empty:hidden",
  "[&_button]:h-7 [&_button]:w-7 [&_button>svg]:h-3.5 [&_button>svg]:w-3.5",
  "forced-colors:bg-[Canvas] forced-colors:outline forced-colors:outline-1 forced-colors:outline-[ButtonText]",
);
const iconButton = { variant: "ghost", size: "icon" } as const;

interface ThreadHeaderActionsProps {
  actions?: ReactNode;
  promptNavigatorAction?: ReactNode;
  sessionInfoAction?: ReactNode;
  temporaryChatEnabled?: boolean;
  temporaryChatDisabled?: boolean;
  onTemporaryChatEnabledChange?: (enabled: boolean) => void;
}

export function ThreadHeaderActions({
  actions, promptNavigatorAction, sessionInfoAction,
  temporaryChatEnabled: enabled = false, temporaryChatDisabled = false, onTemporaryChatEnabledChange,
}: ThreadHeaderActionsProps) {
  const { t } = useTranslation();
  const title = t("temporaryChat.title");
  return (
    <>
      {sessionInfoAction}
      {promptNavigatorAction}
      {actions}
      {onTemporaryChatEnabledChange && (
        <HoverHint content={title} side="bottom">
          <Button {...iconButton} type="button" disabled={temporaryChatDisabled}
            aria-label={title} aria-pressed={enabled} onClick={() => onTemporaryChatEnabledChange(!enabled)}
            className="host-no-drag h-8 w-8 shrink-0 rounded-control text-muted-foreground hover:text-foreground">
            <TemporaryChatIcon data-testid="temporary-chat-icon" aria-hidden className={cn(
              "h-4 w-4 motion-safe:transition-colors",
              enabled ? "text-[var(--temporary-control-active)] motion-safe:duration-150" : "text-current motion-safe:duration-75",
            )} />
          </Button>
        </HoverHint>
      )}
    </>
  );
}

interface ThreadHeaderProps extends ThreadHeaderActionsProps {
  className?: string;
  title: string;
  handle?: SessionHandle | null;
  onToggleSidebar: () => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  hideSidebarToggleForHostChrome?: boolean;
  hideSidebarToggle?: boolean;
  hideThemeButton?: boolean;
  hideTitle?: boolean;
  minimal?: boolean;
  temporary?: boolean;
  goal?: ReactNode;
}

export function ThreadHeader({
  className, title, handle, onToggleSidebar, theme, onToggleTheme, hideSidebarToggleForHostChrome,
  hideSidebarToggle, hideThemeButton, hideTitle, minimal, temporary, goal, ...actions
}: ThreadHeaderProps) {
  const { t } = useTranslation();
  const showTitle = !minimal && !hideTitle;
  const showTemporaryBadge = Boolean(temporary && !minimal);
  return (
    <div data-testid="thread-header" className={cn(
      "thread-header-container pointer-events-none inset-x-0 top-0 z-30 flex shrink-0 items-center justify-between gap-3 px-3 py-1",
      goal && "thread-header-with-goal",
      "[position:var(--thread-header-position,absolute)]",
      minimal && "h-11", className,
    )}>
      <div data-theme-surface data-header-controls="start" className={cn(
        controlsClassName, "relative min-w-0", hideSidebarToggleForHostChrome && !showTitle && !handle && !showTemporaryBadge && "lg:hidden",
      )}>
        {!hideSidebarToggle && (
          <Button {...iconButton} aria-label={t("thread.header.toggleSidebar")} onClick={onToggleSidebar}
            className={cn("h-7 w-7 rounded-control text-muted-foreground hover:text-foreground", hideSidebarToggleForHostChrome && "lg:hidden")}>
            <Menu className="h-3.5 w-3.5" />
          </Button>
        )}
        {showTitle && (
          <div className="flex min-w-0 items-center rounded-md px-1.5 py-1 text-[12px] font-medium text-muted-foreground">
            <span className="max-w-[min(60vw,32rem)] truncate">{title}</span>
          </div>
        )}
        {showTemporaryBadge && <TemporaryChatBadge className="mx-1" />}
        {handle && (
          <span data-header-handle className="flex shrink-0 items-center rounded-md px-1.5 py-1 text-[12px] font-medium">
            <SessionHandleLabel id={handle.id}>@{handle.name}</SessionHandleLabel>
          </span>
        )}
      </div>
      {goal}
      <div data-theme-surface data-header-controls="end" className={cn(controlsClassName, "ml-auto shrink-0")}>
        <ThreadHeaderActions {...actions} />
        {!hideThemeButton && (
          <Button {...iconButton} aria-label={t("thread.header.toggleTheme")} onClick={onToggleTheme}
            className="host-no-drag h-8 w-8 rounded-control text-muted-foreground/85 hover:text-foreground">
            <ThemeToggleIcon theme={theme} />
          </Button>
        )}
      </div>
    </div>
  );
}

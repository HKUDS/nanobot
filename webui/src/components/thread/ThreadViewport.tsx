import { forwardRef, type ComponentProps, type ReactNode, useMemo, useRef } from "react";
import { ArrowDown } from "@/icons";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { PromptRail } from "./PromptRail";
import { ThreadMessages } from "./ThreadMessages";
import { DiagramScope } from "@/components/markdown-diagrams/context";
import { DiffViewportContext } from "./activity/DiffViewportContext";
import { ThreadHistoryStatus } from "./ThreadHistoryStatus";
import { HISTORY_HOLD_PX } from "./thread-history-spring";
import { useThreadViewport, type ThreadViewportHandle, type ViewportSource } from "./useThreadViewport";
import { Button } from "@/components/ui/button";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { cachedUserPromptAnchors, type PromptAnchorCache } from "./promptNavigation";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";

export type { ThreadViewportHandle } from "./useThreadViewport";
export { INITIAL_HISTORY_WINDOW, HISTORY_WINDOW_INCREMENT, windowMessages } from "@/application/viewport/history-window";

type MessageOptions = Pick<ComponentProps<typeof ThreadMessages>,
  | "temporary" | "runStartedAt" | "retryStatus" | "cliApps" | "mcpPresets" | "slashCommands" | "traceDetailScope"
  | "onLoadTraceDetails" | "onOpenFilePreview" | "onForkFromMessage" | "quotedUnits" | "onQuoteSelection">;

interface ThreadViewportProps extends ViewportSource, MessageOptions {
  toastViewport?: ReactNode;
  navigationFrame?: HTMLElement | null;
  emptyState?: ReactNode;
  initialLoading?: boolean;
  initialError?: string | null;
  onRetryInitial?: () => void;
  showScrollToBottomButton?: boolean;
}

export const ThreadViewport = forwardRef<ThreadViewportHandle, ThreadViewportProps>(function ThreadViewport({
  toastViewport, navigationFrame, emptyState, initialLoading = false, initialError = null, onRetryInitial,
  showScrollToBottomButton = true, conversationKey = null, messagesKey = conversationKey, fromWelcome = false,
  conversationReady = true, composer, navigation, messages, isStreaming, activeTurnId, submittedPromptTurnId,
  onComposerLayoutChange, forkBoundaryMessageCount, hasMoreBefore, loadingOlder, olderError, userMessageOffset, onLoadOlder,
  ...messageOptions
}, ref) {
  const { t, i18n } = useTranslation();
  const smallScreen = useMediaQuery("(max-width: 767px)");
  const view = useThreadViewport({
    conversationKey, messagesKey, fromWelcome, conversationReady, composer, navigation, messages, isStreaming, activeTurnId,
    submittedPromptTurnId, onComposerLayoutChange, forkBoundaryMessageCount, hasMoreBefore, loadingOlder, olderError,
    userMessageOffset, onLoadOlder,
  }, ref);
  const { dom, scroll, hasMessages, composerDockHeight, keyboardInsetBottom, retainedHistorySlotKey: slot } = view;
  const history = navigation?.window;
  const threadLayout = hasMessages || initialLoading || !!initialError;
  const hasComposer = composer != null;
  const inline = hasComposer && threadLayout;
  const gap = inline && composerDockHeight > 0 ? composerDockHeight + 16 : undefined;
  const buttonBottom = keyboardInsetBottom + (composerDockHeight > 0 ? composerDockHeight + 16 : hasComposer ? 192 : 16);
  const showButton = showScrollToBottomButton && (history || view.canJumpToBottom);
  const detached = !!history && !history.hasMoreAfter;
  const scrollClasses = cn(
    "thread-viewport-scrollbar scroll-auto [overflow-anchor:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
    view.hasVerticalOverflow ? "overflow-y-auto" : "overflow-hidden",
  );
  const fallbackCache = useRef<PromptAnchorCache | null>(null);
  const locale = i18n.resolvedLanguage || i18n.language;
  const railPrompts = useMemo(() => navigation?.prompts ?? cachedUserPromptAnchors(fallbackCache, view.messages, locale),
    [locale, view.messages, navigation?.prompts]);

  const navigating = navigation && navigation.operation !== "older"
    && (navigation.loading || (navigation.operation !== "search" && navigation.error));
  const newer = navigation?.operation === "newer";
  const navigationBottom = showButton ? buttonBottom + 44 : hasComposer ? buttonBottom : 8;
  const showHeader = !navigating && conversationReady;
  const showInitial = showHeader && view.historyUnknown && hasMessages && view.atHistoryTop && (initialLoading || initialError);
  const showOlder = showHeader && !view.historyUnknown && !view.historySlotCompleted && view.messages.length > 0
    && (view.atHistoryTop && (!view.historyExhausted || view.showHistoryExhausted) || view.historyPhase !== "hidden" || view.loadingOlder);
  const preview = view.historyPhase === "feedback";
  const status = showOlder ? (
    <ThreadHistoryStatus ref={dom.setHistoryStatus} operation="older" preview={preview} exhausted={view.historyExhausted}
      loading={view.loadingOlder} error={view.olderError} onRetry={scroll.loadEarlier}
      floating={!slot && !!(view.loadingOlder || view.olderError)}
      className={!slot && !(view.historyExhausted && view.showHistoryExhausted)
        ? cn("thread-history-reveal", preview && "thread-history-feedback") : undefined} />
  ) : null;
  const beforeUnit = slot ? { key: slot, content: (
    <div ref={dom.setHistorySlot} className="thread-history-slot relative" style={{ height: HISTORY_HOLD_PX }}>
      {status}
    </div>
  ) } : undefined;

  return (
    <div className="thread-viewport relative flex min-h-0 flex-1 overflow-hidden">
      {toastViewport}
      <div ref={dom.viewportFrameRef}
        className={cn("thread-viewport-frame absolute inset-0", hasMessages ? "overflow-hidden" : scrollClasses)}
        style={keyboardInsetBottom > 0 ? { bottom: keyboardInsetBottom } : undefined}>
        <div ref={dom.contentRef} data-testid={threadLayout ? undefined : "thread-welcome-layout"}
          data-layout={hasComposer ? (threadLayout ? "thread" : "hero") : "external"}
          data-inline-composer={inline || undefined}
          style={inline ? { "--scrollbar-bottom": `${composerDockHeight}px` } as React.CSSProperties : undefined}
          className={cn("thread-layout relative mx-auto grid min-h-full w-full",
            threadLayout ? "h-full" : "max-w-[72rem] px-[var(--page-gutter)] pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6 sm:py-12")}>
          {hasMessages ? (
            <div ref={dom.setMessageRegion} data-testid="thread-message-region"
              style={gap ? { scrollPaddingBottom: gap } : undefined}
              className={cn(scrollClasses, inline && "row-span-2",
                "thread-message-viewport relative col-start-1 row-start-1 flex min-h-0 min-w-0 flex-col",
                "justify-start overflow-x-hidden overscroll-y-none pb-0")}>
              <div ref={dom.messageContentRef} className="w-full shrink-0">
                <DiffViewportContext.Provider value={dom.diffViewport}>
                  <DiagramScope identity={conversationKey}>
                    <ThreadMessages {...messageOptions} key={fromWelcome ? null : messagesKey} editScope={messagesKey}
                      messages={view.visibleMessages} isStreaming={view.isStreaming} activeTurnId={view.activeTurnId}
                      historyComplete={view.historyExhausted && !history?.hasMoreAfter} hasMoreAfter={history?.hasMoreAfter === true}
                      historyRows={dom.historyRows}
                      searchHit={navigation?.target?.query ? navigation.target : undefined} beforeUnit={beforeUnit} topInset
                      hiddenUserMessageCount={view.hiddenUserMessageCount} forkBoundaryMessageCount={view.visibleForkBoundaryMessageCount} />
                  </DiagramScope>
                </DiffViewportContext.Provider>
              </div>
              <div ref={dom.promptSpaceRef} aria-hidden className="pointer-events-none absolute start-0 top-0 w-px" />
              <div ref={dom.endGapRef} aria-hidden className="thread-message-end-gap shrink-0" style={gap ? { height: gap } : undefined} />
              <div ref={dom.bottomRef} aria-hidden className="h-px shrink-0" />
            </div>
          ) : (
            <div ref={dom.emptyStateRef} data-testid="thread-empty-region"
              className={cn("thread-empty-region relative row-start-1 min-h-0 min-w-0 w-full",
                initialLoading ? "overflow-hidden" : cn("flex items-center justify-center", hasComposer && "sm:items-end sm:pb-8"))}>
              {emptyState}
            </div>
          )}
          {hasMessages && view.hasVerticalOverflow && <Scrollbar viewport={dom.messageRegionRef} onInteract={scroll.yieldToUser} />}
          {hasComposer && (
            <>
              <div ref={dom.composerDockRef} data-testid="thread-composer-dock" data-theme-surface
                onInputCapture={event => { if (event.target instanceof HTMLTextAreaElement) view.motion.handleComposerInput(); }}
                className={cn("col-start-1 row-start-2 z-10 w-full relative",
                  threadLayout ? "thread-composer-dock pointer-events-none" : "self-center")}>
                <div className={threadLayout
                  ? "px-[var(--page-gutter)] pb-[calc(0.25rem+env(safe-area-inset-bottom))] sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]" : ""}>
                  <div data-testid="thread-composer-motion" className="pointer-events-auto mx-auto w-full max-w-[58rem]">
                    {composer}
                  </div>
                </div>
              </div>
              <div aria-hidden className="thread-layout-spacer row-start-3 min-h-0 overflow-hidden" />
            </>
          )}
        </div>
        {!slot && status}
        {showInitial && <ThreadHistoryStatus loading={initialLoading} error={initialError} floating onRetry={() => onRetryInitial?.()} />}
        {navigating && navigation && (
          <ThreadHistoryStatus loading={navigation.loading} error={navigation.error} operation={navigation.operation} floating
            placement={newer ? "bottom" : "top"} onRetry={navigation.retry}
            className={newer ? "mb-[var(--pane-composer-overlap,0px)]" : undefined}
            style={newer ? { bottom: navigationBottom } : undefined} />
        )}
        {!hasMessages && <div ref={dom.bottomRef} aria-hidden className="h-px" />}
      </div>
      {hasMessages && !smallScreen && (
        <PromptRail prompts={railPrompts} userIds={view.railUserIds} scrollRef={dom.scrollRef}
          navigationFrame={navigationFrame} onJumpToPrompt={view.jumpToUserPrompt} />
      )}
      {showButton && <ScrollToBottomGlassButton bottom={buttonBottom} onClick={view.jumpToBottom} showLabel={detached}
        label={detached ? t("thread.returnToLive") : t("thread.scrollToBottom")} />}
    </div>
  );
});

const hiddenButton = { scale: 0.85, y: 8, opacity: 0 };

function ScrollToBottomGlassButton({ bottom, label, showLabel, onClick }: {
  bottom: number; label: string; showLabel: boolean; onClick: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const motionAllowed = useMotionAllowed();
  useLiquidGlass(buttonRef, { rim: "along", refract: true });
  const button = (
    <Button ref={buttonRef} variant="ghost" size={showLabel ? "sm" : "icon"} onClick={onClick}
      aria-label={showLabel ? undefined : label}
      className={cn(
        "liquid-glass-capsule h-9 rounded-full text-foreground/80",
        showLabel ? "gap-1.5 px-3 text-xs font-medium" : "w-9",
        "transition-[color,transform] duration-150 hover:text-foreground",
        "motion-safe:active:scale-90 motion-reduce:transition-none",
      )}>
      <ArrowDown className={showLabel ? "h-3.5 w-3.5 shrink-0" : "h-4 w-4"} aria-hidden={showLabel || undefined} />
      {showLabel && <span>{label}</span>}
    </Button>
  );
  return (
    <div className="absolute left-1/2 z-20 mb-[var(--pane-composer-overlap,0px)] -translate-x-1/2" style={{ bottom }}>
      {motionAllowed ? (
        <m.div initial={hiddenButton} animate={{ scale: 1, y: 0, opacity: 1 }} exit={hiddenButton} transition={MOTION_SPRINGS.snappy}>
          {button}
        </m.div>
      ) : button}
    </div>
  );
}

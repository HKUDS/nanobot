import { forwardRef, type ReactNode, useMemo, useRef } from "react";
import { ArrowDown } from "@/icons";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";
import { useMediaQuery } from "@/hooks/useMediaQuery";

import { PromptRail } from "@/components/thread/PromptRail";
import type { QuoteSelection } from "./AssistantSelectionAction";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { DiagramScope } from "@/components/markdown-diagrams/context";
import { DiffViewportContext } from "./activity/DiffViewportContext";
import { ThreadHistoryStatus } from "@/components/thread/ThreadHistoryStatus";
import { HISTORY_HOLD_PX } from "./thread-history-spring";
import { useThreadViewport, type ThreadViewportHandle, type ViewportSource } from "./useThreadViewport";
import { Button } from "@/components/ui/button";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { cachedUserPromptAnchors, type PromptAnchorCache } from "@/components/thread/promptNavigation";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import type { CliAppInfo, McpPresetInfo, RetryStatus, SlashCommand } from "@/lib/types";

export type { ThreadViewportHandle } from "./useThreadViewport";
export { INITIAL_HISTORY_WINDOW, HISTORY_WINDOW_INCREMENT, windowMessages } from "@/application/viewport/history-window";

interface ThreadViewportProps extends ViewportSource {
  temporary?: boolean;
  runStartedAt?: number | null;
  retryStatus?: RetryStatus | null;
  toastViewport?: ReactNode;
  navigationFrame?: HTMLElement | null;
  emptyState?: ReactNode;
  initialLoading?: boolean;
  initialError?: string | null;
  onRetryInitial?: () => void;
  showScrollToBottomButton?: boolean;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  slashCommands?: SlashCommand[];
  traceDetailScope?: string | null;
  onLoadTraceDetails?: (refs: string[]) => void | Promise<void>;
  onOpenFilePreview?: (path: string) => void;
  onForkFromMessage?: (beforeUserIndex: number) => void;
  quotedUnits?: ReadonlySet<string>;
  onQuoteSelection?: QuoteSelection;
}

const EMPTY_CLI_APPS: CliAppInfo[] = [];
const EMPTY_MCP_PRESETS: McpPresetInfo[] = [];
const EMPTY_SLASH_COMMANDS: SlashCommand[] = [];

export const ThreadViewport = forwardRef<ThreadViewportHandle, ThreadViewportProps>(function ThreadViewport(props, ref) {
  const {
    navigation, temporary = false, runStartedAt = null, retryStatus = null, composer, toastViewport, navigationFrame,
    emptyState, initialLoading = false, initialError = null, onRetryInitial, conversationKey = null,
    messagesKey = conversationKey, fromWelcome = false, conversationReady = true, showScrollToBottomButton = true,
    cliApps = EMPTY_CLI_APPS, mcpPresets = EMPTY_MCP_PRESETS, slashCommands = EMPTY_SLASH_COMMANDS,
    traceDetailScope = null, onLoadTraceDetails, onOpenFilePreview, onForkFromMessage, quotedUnits, onQuoteSelection,
  } = props;
  const { t, i18n } = useTranslation();
  const smallScreen = useMediaQuery("(max-width: 767px)");
  const {
    dom, motion, scroll, jumpToUserPrompt, jumpToBottom, hasMessages, messages, visibleMessages, isStreaming, activeTurnId,
    canJumpToBottom, composerDockHeight, keyboardInsetBottom, hasVerticalOverflow, atHistoryTop, historyPhase,
    retainedHistorySlotKey, historySlotCompleted, historyExhausted, showHistoryExhausted, loadingOlder, olderError,
    historyUnknown, railUserIds, hiddenUserMessageCount, visibleForkBoundaryMessageCount,
  } = useThreadViewport(props, ref);
  const {
    scrollRef, viewportFrameRef, contentRef, messageRegionRef, messageContentRef, diffViewport, historyRows,
    emptyStateRef, composerDockRef, bottomRef, promptSpaceRef, endGapRef, setMessageRegion, setHistoryStatus, setHistorySlot,
  } = dom;
  const historyWindow = navigation?.window;
  const hasThreadLayout = hasMessages || initialLoading || Boolean(initialError);
  const hasComposer = composer !== null && composer !== undefined;
  const scrollButtonBottom = keyboardInsetBottom + (composerDockHeight > 0 ? composerDockHeight + 16 : hasComposer ? 192 : 16);
  const scrollViewportStyle = keyboardInsetBottom > 0 ? { bottom: keyboardInsetBottom } : undefined;
  const fallbackCache = useRef<PromptAnchorCache | null>(null);
  const locale = i18n.resolvedLanguage || i18n.language;
  const railPrompts = useMemo(() => navigation?.prompts ?? cachedUserPromptAnchors(fallbackCache, messages, locale),
    [locale, messages, navigation?.prompts]);

  const navigationStatus = navigation?.operation !== "older"
    && Boolean(navigation?.loading || (navigation?.operation !== "search" && navigation?.error));
  const showInitialHistoryStatus = !navigationStatus && historyUnknown && hasMessages && conversationReady
    && atHistoryTop && Boolean(initialLoading || initialError);
  const showHistoryStatus = !historyUnknown && !historySlotCompleted && !navigationStatus && messages.length > 0 && conversationReady
    && (atHistoryTop && (!historyExhausted || showHistoryExhausted) || historyPhase !== "hidden" || loadingOlder);
  const detachedAtTail = Boolean(historyWindow && !historyWindow.hasMoreAfter);
  const showScrollButton = showScrollToBottomButton && (historyWindow || canJumpToBottom);
  const navigationAtBottom = navigation?.operation === "newer";
  const navigationBottomOffset = navigationAtBottom
    ? (showScrollButton ? scrollButtonBottom + 44 : (hasComposer ? scrollButtonBottom : 8))
    : undefined;
  const historyStatus = showHistoryStatus ? (
    <ThreadHistoryStatus
      ref={setHistoryStatus}
      loading={loadingOlder}
      error={olderError}
      exhausted={historyExhausted}
      preview={historyPhase === "feedback"}
      operation="older"
      floating={!retainedHistorySlotKey && Boolean(loadingOlder || olderError)}
      onRetry={scroll.loadEarlier}
      className={!retainedHistorySlotKey && !(historyExhausted && showHistoryExhausted) ? cn("thread-history-reveal", historyPhase === "feedback" && "thread-history-feedback") : undefined}
    />
  ) : null;

  return (
    <div className="thread-viewport relative flex min-h-0 flex-1 overflow-hidden">
      {toastViewport}
      <div
        ref={viewportFrameRef}
        className={cn(
          "thread-viewport-frame absolute inset-0",
          hasMessages
            ? "overflow-hidden"
            : cn(
                "thread-viewport-scrollbar scroll-auto",
                "[overflow-anchor:none] [scrollbar-width:none]",
                "[&::-webkit-scrollbar]:hidden",
                hasVerticalOverflow ? "overflow-y-auto" : "overflow-hidden",
              ),
        )}
        style={scrollViewportStyle}
      >
        <div
          ref={contentRef}
          data-testid={!hasThreadLayout ? "thread-welcome-layout" : undefined}
          data-layout={hasComposer ? (hasThreadLayout ? "thread" : "hero") : "external"}
          data-inline-composer={hasComposer && hasThreadLayout ? "true" : undefined}
          style={hasComposer && hasThreadLayout ? { "--scrollbar-bottom": `${composerDockHeight}px` } as React.CSSProperties : undefined}
          className={cn(
            "thread-layout relative mx-auto grid min-h-full w-full",
            hasThreadLayout
              ? "h-full"
              : "max-w-[72rem] px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6 sm:px-4 sm:py-12",
          )}
        >
          {hasMessages ? (
            <div
              ref={setMessageRegion}
              data-testid="thread-message-region"
              style={hasComposer && hasThreadLayout && composerDockHeight > 0 ? { scrollPaddingBottom: composerDockHeight + 16 } : undefined}
              className={cn(
                "thread-message-viewport thread-viewport-scrollbar relative col-start-1 row-start-1 flex min-h-0 min-w-0 flex-col",
                hasComposer && hasThreadLayout && "row-span-2",
                "scroll-auto justify-start overflow-x-hidden overscroll-y-none pb-0",
                "[overflow-anchor:none] [scrollbar-width:none]",
                "[&::-webkit-scrollbar]:hidden",
                hasVerticalOverflow ? "overflow-y-auto" : "overflow-hidden",
              )}
            >
              <div ref={messageContentRef} className="w-full shrink-0">
                <DiffViewportContext.Provider value={diffViewport}>
                <DiagramScope identity={conversationKey}>
                <ThreadMessages
                  editScope={messagesKey}
                  historyComplete={historyExhausted && !historyWindow?.hasMoreAfter}
                  historyRows={historyRows}
                  searchHitId={navigation?.target?.search ? navigation.target.id : undefined}
                  searchHitSequence={navigation?.target?.search ? navigation.target.sequence : undefined}
                  key={fromWelcome ? null : messagesKey}
                  messages={visibleMessages}
                  topInset
                  beforeUnit={retainedHistorySlotKey ? { key: retainedHistorySlotKey, content: (
                    <div ref={setHistorySlot} className="thread-history-slot relative" style={{ height: HISTORY_HOLD_PX }}>
                      {historyStatus}
                    </div>
                  ) } : undefined}
                  temporary={temporary}
                  isStreaming={isStreaming}
                  activeTurnId={activeTurnId}
                  runStartedAt={runStartedAt}
                  retryStatus={retryStatus}
                  hiddenUserMessageCount={hiddenUserMessageCount}
                  cliApps={cliApps}
                  mcpPresets={mcpPresets}
                  slashCommands={slashCommands}
                  forkBoundaryMessageCount={visibleForkBoundaryMessageCount}
                  traceDetailScope={traceDetailScope}
                  onLoadTraceDetails={onLoadTraceDetails}
                  onOpenFilePreview={onOpenFilePreview}
                  onForkFromMessage={onForkFromMessage}
                  quotedUnits={quotedUnits}
                  onQuoteSelection={onQuoteSelection}
                />
                </DiagramScope>
                </DiffViewportContext.Provider>
              </div>
              <div ref={promptSpaceRef} aria-hidden className="pointer-events-none absolute start-0 top-0 w-px" />
              <div
                ref={endGapRef}
                aria-hidden
                className="thread-message-end-gap shrink-0"
                style={hasComposer && hasThreadLayout && composerDockHeight > 0 ? { height: composerDockHeight + 16 } : undefined}
              />
              <div ref={bottomRef} aria-hidden className="h-px shrink-0" />
            </div>
          ) : (
            <div
              ref={emptyStateRef}
              data-testid="thread-empty-region"
              className={cn(
                "relative row-start-1 min-h-0 min-w-0 w-full",
                initialLoading
                  ? "overflow-hidden"
                  : cn("flex items-center justify-center", hasComposer && "sm:items-end sm:pb-8"),
                "thread-empty-region",
              )}
            >
              {emptyState}
            </div>
          )}

          {hasMessages && hasVerticalOverflow && <Scrollbar viewport={messageRegionRef} onInteract={scroll.yieldToUser} />}
          {hasComposer ? (
            <div
              ref={composerDockRef}
              data-testid="thread-composer-dock"
              data-theme-surface
              onInputCapture={(event) => {
                if (event.target instanceof HTMLTextAreaElement) {
                  motion.handleComposerInput();
                }
              }}
              className={cn(
                "col-start-1 row-start-2 z-10 w-full",
                hasThreadLayout ? "thread-composer-dock pointer-events-none relative" : "relative self-center",
              )}
            >
              <div
                className={cn(
                  hasThreadLayout
                    ? "px-3 pb-[calc(0.25rem+env(safe-area-inset-bottom))] sm:px-4 sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
                    : "",
                )}
              >
                <div
                  data-testid="thread-composer-motion"
                  className="pointer-events-auto mx-auto w-full max-w-[58rem]"
                >
                  {composer}
                </div>
              </div>
            </div>
          ) : null}

          {hasComposer ? (
            <div
              aria-hidden
              className="thread-layout-spacer row-start-3 min-h-0 overflow-hidden"
            />
          ) : null}
        </div>
        {!retainedHistorySlotKey ? historyStatus : null}
        {showInitialHistoryStatus ? <ThreadHistoryStatus loading={initialLoading}
          error={initialError} floating onRetry={() => onRetryInitial?.()} /> : null}
        {navigationStatus && navigation ? <ThreadHistoryStatus
          loading={navigation.loading}
          error={navigation.error}
          operation={navigation.operation}
          placement={navigationAtBottom ? "bottom" : "top"}
          floating
          className={navigationAtBottom ? "mb-[var(--pane-composer-overlap,0px)]" : undefined}
          style={navigationBottomOffset !== undefined ? { bottom: navigationBottomOffset } : undefined}
          onRetry={navigation.retry}
        /> : null}
        {!hasMessages ? <div ref={bottomRef} aria-hidden className="h-px" /> : null}
      </div>

      {hasMessages && !smallScreen ? (
        <PromptRail
          prompts={railPrompts}
          userIds={railUserIds}
          scrollRef={scrollRef}
          navigationFrame={navigationFrame}
          onJumpToPrompt={jumpToUserPrompt}
        />
      ) : null}

      {showScrollButton ? (
        <ScrollToBottomGlassButton
          bottom={scrollButtonBottom}
          label={detachedAtTail ? t("thread.returnToLive") : t("thread.scrollToBottom")}
          showLabel={detachedAtTail}
          onClick={jumpToBottom}
        />
      ) : null}
    </div>
  );
});

function ScrollToBottomGlassButton({
  bottom,
  label,
  showLabel = false,
  onClick,
}: {
  bottom: number;
  label: string;
  showLabel?: boolean;
  onClick: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const motionAllowed = useMotionAllowed();
  useLiquidGlass(buttonRef, { rim: "along", refract: true });
  const button = (
    <Button
      ref={buttonRef}
      variant="ghost"
      size={showLabel ? "sm" : "icon"}
      onClick={onClick}
      className={cn(
        "liquid-glass-capsule h-9 rounded-full text-foreground/80",
        showLabel ? "gap-1.5 px-3 text-xs font-medium" : "w-9",
        "transition-[color,transform] duration-150 hover:text-foreground",
        "motion-safe:active:scale-90 motion-reduce:transition-none",
      )}
      aria-label={showLabel ? undefined : label}
    >
      <ArrowDown className={cn(showLabel ? "h-3.5 w-3.5 shrink-0" : "h-4 w-4")} aria-hidden={showLabel || undefined} />
      {showLabel ? <span>{label}</span> : null}
    </Button>
  );
  return (
    <div
      className="absolute left-1/2 z-20 mb-[var(--pane-composer-overlap,0px)] -translate-x-1/2"
      style={{ bottom }}
    >
      {motionAllowed ? (
        <m.div
          initial={{ scale: 0.85, y: 8, opacity: 0 }}
          animate={{ scale: 1, y: 0, opacity: 1 }}
          exit={{ scale: 0.85, y: 8, opacity: 0 }}
          transition={MOTION_SPRINGS.snappy}
        >
          {button}
        </m.div>
      ) : button}
    </div>
  );
}

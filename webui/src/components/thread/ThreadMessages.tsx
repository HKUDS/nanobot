import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MoreHorizontal } from "@/icons";
import { useTranslation } from "react-i18next";
import { MessageBlockMenuActions, MessageBubble, MessageCopyButton } from "@/components/MessageBubble";
import { FallbackResponseSources } from "@/components/ResponseSourceBadge";
import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { InlineSubagentStatusRow, projectInlineSubagentMessages } from "@/components/thread/InlineSubagentStatus";
import { useSubagentTasks } from "@/components/thread/subagent-tasks-context";
import { sameHistoryRowIdentity, type HistoryRowIdentity, type HistoryRowSource } from "@/components/thread/history-row-identity";
import { ThreadDivider } from "@/components/thread/ThreadDivider";
import { AssistantSelectionAction, type QuoteSelection } from "@/components/thread/AssistantSelectionAction";
import { editSourceId, messageEditorSlots, useMessageEditing } from "@/components/thread/MessageEditing";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useFloatingPortal } from "@/components/ui/floating-portal";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { isAnswerClosed, leadingDisplayNoopCount, projectActivityTimeline, type TurnUnit } from "@/lib/activity-timeline";
import { formatMessageHoverTime } from "@/lib/format-time";
import { hasKeyboardFocusIntent } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";
import type { CliAppInfo, McpPresetInfo, RetryStatus, SlashCommand, UIMessage } from "@/lib/types";

interface ThreadMessagesProps {
  editScope?: string | null;
  historyComplete?: boolean;
  historyRows?: WeakMap<HTMLElement, HistoryRowIdentity>;
  searchHitId?: string;
  searchHitSequence?: number;
  messages: UIMessage[];
  beforeUnit?: { key: string; content: ReactNode };
  topInset?: boolean;
  temporary?: boolean;
  isStreaming?: boolean;
  activeTurnId?: string | null;
  runStartedAt?: number | null;
  retryStatus?: RetryStatus | null;
  hiddenUserMessageCount?: number;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  slashCommands?: SlashCommand[];
  forkBoundaryMessageCount?: number | null;
  traceDetailScope?: string | null;
  onLoadTraceDetails?: (refs: string[]) => void | Promise<void>;
  onOpenFilePreview?: (path: string) => void;
  onForkFromMessage?: (beforeUserIndex: number) => void;
  quotedUnits?: ReadonlySet<string>;
  onQuoteSelection?: QuoteSelection;
}

type DisplayUnit = TurnUnit;

export function buildDisplayUnits(messages: UIMessage[]): DisplayUnit[] {
  return projectActivityTimeline(messages);
}

export function assistantForkFlags(units: DisplayUnit[]): boolean[] {
  const flags = new Array<boolean>(units.length).fill(true);
  let hasLaterUnitBeforeUser = false;
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const unit = units[i];
    if (unit.type === "message" && unit.message.role === "user") {
      hasLaterUnitBeforeUser = false;
      continue;
    }
    if (
      unit.type === "message"
      && (unit.message.kind === "compaction" || unit.message.kind === "turn_stopped" || unit.message.kind === "inline_subagent")
    ) {
      flags[i] = false;
      continue;
    }
    if (unit.type === "message" && unit.message.role === "assistant") {
      flags[i] = !hasLaterUnitBeforeUser;
    }
    hasLaterUnitBeforeUser = true;
  }
  return flags;
}

function ThreadPromptInset() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const column = ref.current!;
    const viewport = column.closest<HTMLElement>(".thread-message-viewport");
    const frame = viewport?.closest(".thread-viewport-frame");
    const shell = column.closest(":has(> [data-workspace-topbar][data-topbar-overlay])");
    const bar = shell?.querySelector<HTMLElement>(":scope > [data-workspace-topbar]");
    if (!viewport || !frame || !bar) return;

    const capsules = () => Array.from(bar.querySelectorAll(".liquid-glass-capsule"));
    const update = () => {
      const { left, right } = column.getBoundingClientRect();
      const { top } = frame.getBoundingClientRect();
      const overlaps = (control: Element) => {
        const bounds = control.getBoundingClientRect();
        return bounds.bottom > top && bounds.width > 0 && bounds.left < right && left < bounds.right;
      };
      const controls = capsules();
      const title = controls.find((control) => control.classList.contains("session-crumb-detail"));
      const overlay = bar.getBoundingClientRect().bottom > top;
      const titleOverlap = overlay && !!title && overlaps(title);
      const obstructed = overlay && (
        getComputedStyle(bar).pointerEvents !== "none" || controls.some((control) => control !== title && overlaps(control))
      );
      if (viewport.hasAttribute("data-topbar-title-overlap") !== titleOverlap) {
        viewport.toggleAttribute("data-topbar-title-overlap", titleOverlap);
      }
      if (viewport.hasAttribute("data-topbar-overlap") !== obstructed) {
        viewport.toggleAttribute("data-topbar-overlap", obstructed);
      }
    };
    update();
    const observer = new ResizeObserver(update);
    for (const element of [bar, frame, column]) observer.observe(element);
    for (const capsule of capsules()) {
      observer.observe(capsule);
      observer.observe(capsule.parentElement!);
    }
    return () => {
      observer.disconnect();
      viewport.removeAttribute("data-topbar-title-overlap");
      viewport.removeAttribute("data-topbar-overlap");
    };
  }, []);
  return <div ref={ref} aria-hidden className="thread-prompt-inset mx-auto w-full max-w-[var(--content-column-width)]" />;
}

const OFFSCREEN_RESIZE_SETTLE_MS = 120;
const EMPTY_CLI_APPS: CliAppInfo[] = [];
const EMPTY_MCP_PRESETS: McpPresetInfo[] = [];
const EMPTY_SLASH_COMMANDS: SlashCommand[] = [];
const EMPTY_SUBAGENT_TASKS: readonly [] = [];

interface OffscreenLayoutMetrics {
  width: number;
  fontSize: number;
}

function readReadingFontSize(element: HTMLElement): number {
  const style = getComputedStyle(element);
  const rootStyle = getComputedStyle(document.documentElement);
  const raw = (
    style.getPropertyValue("--text-reading-size").trim()
    || rootStyle.getPropertyValue("--text-reading-size").trim()
  );
  const parsed = Number.parseFloat(raw);
  if (Number.isFinite(parsed) && parsed > 0) {
    if (raw.endsWith("rem")) {
      const rootPx = Number.parseFloat(rootStyle.fontSize) || 16;
      return parsed * rootPx;
    }
    return parsed;
  }
  const custom = Number.parseFloat(
    style.getPropertyValue("--custom-reading-size").trim()
    || rootStyle.getPropertyValue("--custom-reading-size").trim(),
  );
  if (Number.isFinite(custom) && custom > 0) return custom;
  const fallback = Number.parseFloat(style.fontSize) || Number.parseFloat(rootStyle.fontSize);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 16;
}

function estimatePlaceholderHeight(
  measured: { height: number; width: number; fontSize: number },
  current: OffscreenLayoutMetrics,
): number {
  const widthRatio = measured.width > 0 && current.width > 0 ? measured.width / current.width : 1;
  const fontRatio = measured.fontSize > 0 && current.fontSize > 0 ? current.fontSize / measured.fontSize : 1;
  if (Math.abs(widthRatio - 1) < 0.005 && Math.abs(fontRatio - 1) < 0.005) return measured.height;
  return Math.max(24, Math.round(measured.height * widthRatio * fontRatio));
}

export function ThreadMessages({
  editScope,
  historyComplete = false,
  historyRows,
  searchHitId,
  searchHitSequence,
  messages,
  beforeUnit,
  topInset = false,
  temporary = false,
  isStreaming = false,
  activeTurnId = null,
  runStartedAt = null,
  retryStatus = null,
  hiddenUserMessageCount = 0,
  cliApps = EMPTY_CLI_APPS,
  mcpPresets = EMPTY_MCP_PRESETS,
  slashCommands = EMPTY_SLASH_COMMANDS,
  forkBoundaryMessageCount = null,
  traceDetailScope = null,
  onLoadTraceDetails,
  onOpenFilePreview,
  onForkFromMessage,
  quotedUnits,
  onQuoteSelection,
}: ThreadMessagesProps) {
  const { t } = useTranslation();
  const messageListRef = useRef<HTMLDivElement>(null);
  const noHover = useMediaQuery("(hover: none)");
  const [narrowList, setNarrowList] = useState(false);
  const layoutMetricsRef = useRef<OffscreenLayoutMetrics>({ width: 0, fontSize: 16 });
  const fontSizeInitializedRef = useRef(false);
  const layoutListenersRef = useRef(new Set<(metrics: OffscreenLayoutMetrics) => void>());
  const getOffscreenLayoutMetrics = useCallback((): OffscreenLayoutMetrics => {
    const list = messageListRef.current;
    if (!fontSizeInitializedRef.current && list) {
      fontSizeInitializedRef.current = true;
      layoutMetricsRef.current = {
        width: layoutMetricsRef.current.width,
        fontSize: readReadingFontSize(list),
      };
    }
    return layoutMetricsRef.current;
  }, []);
  const subscribeOffscreenLayout = useCallback((listener: (metrics: OffscreenLayoutMetrics) => void) => {
    layoutListenersRef.current.add(listener);
    return () => {
      layoutListenersRef.current.delete(listener);
    };
  }, []);
  useLayoutEffect(() => {
    const list = messageListRef.current;
    if (!list) return;
    let settleTimer: number | null = null;
    let inResizeBurst = false;
    let lastNotifiedWidth = layoutMetricsRef.current.width;
    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
      inResizeBurst = false;
    };
    const notifyListeners = () => {
      const current = layoutMetricsRef.current;
      lastNotifiedWidth = current.width;
      for (const listener of layoutListenersRef.current) listener(current);
    };
    const scheduleWidthFanOut = () => {
      if (layoutListenersRef.current.size === 0) return;
      if (!inResizeBurst) {
        inResizeBurst = true;
        notifyListeners();
      }
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        inResizeBurst = false;
        if (Math.abs(layoutMetricsRef.current.width - lastNotifiedWidth) >= 2) {
          notifyListeners();
        }
      }, OFFSCREEN_RESIZE_SETTLE_MS);
    };
    const syncWidth = (observedWidth: number) => {
      if (!noHover) setNarrowList(observedWidth > 0 && observedWidth < 768);
      const previous = layoutMetricsRef.current;
      const fontSize = fontSizeInitializedRef.current
        ? previous.fontSize
        : (fontSizeInitializedRef.current = true, readReadingFontSize(list));
      const widthChanged = observedWidth > 0 && Math.abs(observedWidth - previous.width) >= 2;
      layoutMetricsRef.current = {
        width: observedWidth > 0 ? observedWidth : previous.width,
        fontSize,
      };
      if (widthChanged) scheduleWidthFanOut();
    };
    const syncFontSize = () => {
      const previous = layoutMetricsRef.current;
      const fontSize = readReadingFontSize(list);
      fontSizeInitializedRef.current = true;
      const fontChanged = Math.abs(fontSize - previous.fontSize) >= 0.25;
      layoutMetricsRef.current = {
        width: previous.width,
        fontSize,
      };
      if (fontChanged) {
        clearSettleTimer();
        notifyListeners();
      }
    };
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(([entry]) => syncWidth(entry.contentRect.width));
    if (observer) {
      observer.observe(list);
    } else {
      syncWidth(list.getBoundingClientRect().width);
    }
    const rootObserver = typeof MutationObserver === "undefined"
      ? null
      : new MutationObserver(syncFontSize);
    rootObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reading-text-size", "style", "lang"],
    });
    return () => {
      clearSettleTimer();
      observer?.disconnect();
      rootObserver?.disconnect();
    };
  }, [noHover]);
  const mobileActions = noHover || narrowList;
  const subagentContext = useSubagentTasks();
  const projectedMessages = useMemo(
    () => projectInlineSubagentMessages(
      messages,
      subagentContext?.available ? subagentContext.tasks : EMPTY_SUBAGENT_TASKS,
    ),
    [messages, subagentContext?.available, subagentContext?.tasks],
  );
  const units = useMemo(() => buildDisplayUnits(projectedMessages), [projectedMessages]);
  const forkBoundaryAfterUnitIndex = useMemo(() => {
    if (forkBoundaryMessageCount != null && forkBoundaryMessageCount > 0
      && forkBoundaryMessageCount <= leadingDisplayNoopCount(messages)) return -1;
    return unitIndexAfterMessageCount(units, forkBoundaryMessageCount);
  }, [forkBoundaryMessageCount, messages, units]);
  const forkFlags = useMemo(() => assistantForkFlags(units), [units]);
  const liveActivityClusterIndices = useMemo(
    () => isStreaming
      ? currentActivityClusterIndices(units, activeTurnId)
      : new Set<number>(),
    [activeTurnId, isStreaming, units],
  );
  const pendingTurn = useMemo(
    () => pendingTurnProjection(messages, activeTurnId),
    [activeTurnId, messages],
  );
  const pendingActivity = (
    isStreaming
    && liveActivityClusterIndices.size === 0
    && pendingTurn !== null
    && (retryStatus !== null || !pendingTurn.hasVisibleOutput)
  ) ? pendingTurn : null;
  const currentTurnStartIndex = isStreaming
    ? activeTurnStartIndex(units, activeTurnId)
    : units.length;
  const unitKeys = useMemo(() => unitKeysForDisplay(units), [units]);
  const scrollAnchors = useMemo(() => scrollAnchorsForUnits(units), [units]);
  const messageBlocks = useMemo(
    () => classifyMessageBlocks(units, isStreaming, activeTurnId, currentTurnStartIndex),
    [activeTurnId, currentTurnStartIndex, isStreaming, units],
  );
  const offscreenObserverRef = useRef<{
    observer: IntersectionObserver;
    listeners: Map<Element, (entry: IntersectionObserverEntry) => void>;
  } | null>(null);
  useEffect(() => () => {
    offscreenObserverRef.current?.observer.disconnect();
    offscreenObserverRef.current = null;
  }, []);
  const observeOffscreen = useCallback((
    element: HTMLElement,
    onEntry: (entry: IntersectionObserverEntry) => void,
  ): (() => void) | undefined => {
    if (typeof IntersectionObserver === "undefined") return undefined;
    let shared = offscreenObserverRef.current;
    if (!shared) {
      const listeners = new Map<Element, (entry: IntersectionObserverEntry) => void>();
      const observer = new IntersectionObserver((entries) => {
        if (!entries.length) return;
        const hasTarget = entries.some((entry) => entry && entry.target != null);
        if (!hasTarget) {
          const last = entries[entries.length - 1];
          if (last) {
            for (const listener of listeners.values()) listener(last);
          }
          return;
        }
        const latestByTarget = new Map<Element, IntersectionObserverEntry>();
        for (const entry of entries) {
          if (entry?.target) latestByTarget.set(entry.target, entry);
        }
        for (const [target, entry] of latestByTarget) {
          listeners.get(target)?.(entry);
        }
      }, { rootMargin: "1000px 0px" });
      shared = { observer, listeners };
      offscreenObserverRef.current = shared;
    }
    shared.listeners.set(element, onEntry);
    shared.observer.observe(element);
    return () => {
      shared!.listeners.delete(element);
      if (typeof shared!.observer.unobserve === "function") {
        shared!.observer.unobserve(element);
      } else if (shared!.listeners.size === 0) {
        shared!.observer.disconnect();
        if (offscreenObserverRef.current === shared) offscreenObserverRef.current = null;
      }
    };
  }, []);

  const [openContextBlockKey, setOpenContextBlockKey] = useState<string | null>(null);
  if (!mobileActions && openContextBlockKey !== null) setOpenContextBlockKey(null);
  const activeContextBlockKeyRef = useRef<string | null>(null);
  const openContextBlockKeyRef = useRef<string | null>(openContextBlockKey);
  openContextBlockKeyRef.current = openContextBlockKey;
  const appliedContextBlockRef = useRef<{ key: string; element: HTMLElement } | null>(null);
  const contextBlockElementsRef = useRef(new Map<string, HTMLElement>());
  const pointedContextBlockRef = useRef<string | null>(null);
  const syncActiveContextBlockDom = useCallback(() => {
    const nextKey = openContextBlockKeyRef.current ?? activeContextBlockKeyRef.current;
    const nextElement = nextKey ? contextBlockElementsRef.current.get(nextKey) ?? null : null;
    const applied = appliedContextBlockRef.current;
    if (applied && (applied.key !== nextKey || applied.element !== nextElement)) {
      applied.element.removeAttribute("data-context-block-active");
      appliedContextBlockRef.current = null;
    }
    if (nextKey && nextElement) {
      if (nextElement.getAttribute("data-context-block-active") !== "true") {
        nextElement.setAttribute("data-context-block-active", "true");
        for (const timeEl of nextElement.querySelectorAll<HTMLTimeElement>("time[data-message-hover-time]")) {
          const parsed = Date.parse(timeEl.dateTime);
          if (Number.isFinite(parsed)) {
            const label = formatMessageHoverTime(parsed);
            if (timeEl.textContent !== label) timeEl.textContent = label;
          }
        }
      }
      appliedContextBlockRef.current = { key: nextKey, element: nextElement };
    }
  }, []);
  const registerContextBlockElement = useCallback((key: string, element: HTMLElement | null) => {
    const elements = contextBlockElementsRef.current;
    if (element) {
      elements.set(key, element);
    } else {
      const existing = elements.get(key);
      if (existing) {
        existing.removeAttribute("data-context-block-active");
        elements.delete(key);
      }
      if (appliedContextBlockRef.current?.key === key) {
        appliedContextBlockRef.current = null;
      }
    }
    syncActiveContextBlockDom();
  }, [syncActiveContextBlockDom]);
  useLayoutEffect(() => {
    syncActiveContextBlockDom();
  }, [openContextBlockKey, syncActiveContextBlockDom]);
  const setContextBlockActive = useCallback((key: string | null) => {
    activeContextBlockKeyRef.current = key;
    if (openContextBlockKeyRef.current !== null && openContextBlockKeyRef.current !== key) {
      openContextBlockKeyRef.current = null;
      setOpenContextBlockKey(null);
    }
    syncActiveContextBlockDom();
  }, [syncActiveContextBlockDom]);
  const setContextBlockPointed = useCallback((key: string | null) => {
    pointedContextBlockRef.current = key;
    setContextBlockActive(key);
  }, [setContextBlockActive]);
  const setContextBlockFocused = useCallback((key: string | null) => {
    setContextBlockActive(key ?? pointedContextBlockRef.current);
  }, [setContextBlockActive]);
  const setContextBlockMenuOpen = useCallback((key: string, open: boolean) => {
    setOpenContextBlockKey((current) => open ? key : current === key ? null : current);
  }, []);
  const editing = useMessageEditing(editScope);
  const selected = editing?.message;
  const focusReturn = useRef<{ row: HTMLElement; scope: string } | null>(null);
  useLayoutEffect(() => {
    const list = messageListRef.current;
    if (selected && list && editScope) {
      const row = list.querySelector<HTMLElement>("[data-thread-editing]");
      focusReturn.current = row ? { row, scope: editScope } : null;
      return;
    }
    const target = focusReturn.current;
    focusReturn.current = null;
    if (!target || target.scope !== editScope || !list?.contains(target.row)) return;
    const trigger = target.row.querySelector<HTMLButtonElement>(
      mobileActions ? "[data-message-block-menu-trigger]" : "[data-message-block-edit-action]",
    );
    (trigger?.disabled ? trigger.parentElement : trigger)?.focus({ preventScroll: true });
  }, [selected, editScope, mobileActions]);
  let editSourceVisible = false;
  let nextUserIndex = hiddenUserMessageCount;
  const preludeIndex = Math.max(0, beforeUnit ? unitKeys.indexOf(beforeUnit.key) : 0);
  const inset = topInset ? <ThreadPromptInset /> : null;
  const preludeInset = preludeIndex === 0 ? inset : null;
  const renderPrelude = (prefix: ReactNode, marginTop?: string) => prefix || preludeInset
    ? <div key="thread-prelude" data-thread-prelude={preludeInset ? "top" : undefined} className={cn("flow-root", marginTop)}>{prefix}{preludeInset}</div> : null;

  return (
    <div ref={messageListRef} data-compact-message-actions={mobileActions || undefined} className="flex w-full flex-col">
      <AssistantSelectionAction
        containerRef={messageListRef}
        onQuoteSelection={onQuoteSelection}
      />
      {[
        preludeIndex > 0 ? <Fragment key="top-inset">{inset}</Fragment> : null,
        units.length === 0 ? renderPrelude(null) : null,
        ...units.flatMap((unit, index) => {
        const next = units[index + 1];
        const hasBodyBelow =
          unit.type === "activity"
          && next?.type === "message"
          && next.message.role === "assistant";
        const activityOutcome: "stopped" | undefined =
          unit.type === "activity"
          && next?.type === "message"
          && next.message.kind === "turn_stopped"
            ? "stopped"
            : undefined;
        const contextBlockKey = unit.type === "message"
          && unit.message.kind !== "compaction"
          && unit.message.kind !== "inline_subagent"
          ? `message-block-${unitKeys[index]}`
          : undefined;
        const suppressUnit = messageBlocks.suppressedUnitIndices.has(index);
        const previousVisibleIndex = previousVisibleUnitIndex(
          index,
          messageBlocks.suppressedUnitIndices,
        );
        const marginTop = suppressUnit || previousVisibleIndex < 0
          ? ""
          : marginAfterPrevUnit(units[previousVisibleIndex], unit);
        const deferOffscreenRender =
          index < units.length - 1 && !quotedUnits?.has(unitKeys[index])
          && (
            unit.type === "activity"
              ? !liveActivityClusterIndices.has(index)
              : unit.message.role === "assistant" && !unit.message.isStreaming && unit.message.kind !== "inline_subagent"
          );
        const userPromptId =
          unit.type === "message" && unit.message.role === "user"
            ? unit.message.id
            : undefined;
        const unitSearchHitId = searchHitId && unit.type === "message"
          && (unit.message.id === searchHitId || unit.answerIds?.includes(searchHitId))
          ? searchHitId : undefined;
        const isEditing = !!selected && unit.type === "message" && !!userPromptId
          && editSourceId(unit.message) === editSourceId(selected);
        if (isEditing) editSourceVisible = true;
        const forkIndex =
          unit.type === "message" && unit.message.role === "assistant" && forkFlags[index]
            ? nextUserIndex
            : undefined;
        const unitTurnStreaming = unit.type === "activity"
          ? liveActivityClusterIndices.has(index)
          : messageBlocks.activeAnswers.has(index);
        if (
          unit.type === "message"
          && unit.message.role === "user"
          && unit.message.deliveryStatus !== "failed"
        ) nextUserIndex += 1;

        const prefix = beforeUnit?.key === unitKeys[index] ? beforeUnit.content : null;
        const prelude = index === preludeIndex ? renderPrelude(prefix, marginTop) : null;
        return [
          prelude,
          index === 0 && forkBoundaryAfterUnitIndex === -1
            ? <ForkBoundaryDivider key="leading-fork-boundary" label={t("thread.forkedFromHistory")} />
            : null,
          <Fragment key={`unit:${unitKeys[index]}`}>
          <ThreadDisplayUnit
            key={unitKeys[index]}
            unitKey={unitKeys[index]}
            scrollAnchor={scrollAnchors[index]}
            historyRows={historyRows}
            unit={unit}
            mobileActions={mobileActions}
            marginTop={prelude ? "" : marginTop}
            userPromptId={userPromptId}
            searchHitId={unitSearchHitId}
            searchHitSequence={unitSearchHitId ? searchHitSequence : undefined}
            editing={editing}
            isEditing={isEditing}
            hasBodyBelow={hasBodyBelow}
            activityOutcome={activityOutcome}
            suppressUnit={suppressUnit}
            contextBlockKey={contextBlockKey}
            contextBlockMenuOpen={contextBlockKey === openContextBlockKey}
            registerContextBlockElement={registerContextBlockElement}
            deferOffscreenRender={deferOffscreenRender}
            observeOffscreen={observeOffscreen}
            getOffscreenLayoutMetrics={getOffscreenLayoutMetrics}
            subscribeOffscreenLayout={subscribeOffscreenLayout}
            isTurnStreaming={unitTurnStreaming}
            runStartedAtMs={unit.type === "activity" && unitTurnStreaming && runStartedAt != null ? runStartedAt * 1000 : undefined}
            retryStatus={
              unit.type === "activity" && liveActivityClusterIndices.has(index)
                ? retryStatus
                : null
            }
            forkIndex={forkIndex}
            showForkBoundary={index === forkBoundaryAfterUnitIndex}
            forkBoundaryLabel={t("thread.forkedFromHistory")}
            temporary={temporary}
            cliApps={cliApps}
            mcpPresets={mcpPresets}
            slashCommands={slashCommands}
            traceDetailScope={traceDetailScope}
            onLoadTraceDetails={onLoadTraceDetails}
            onOpenFilePreview={onOpenFilePreview}
            onForkFromMessage={onForkFromMessage}
            onContextBlockActiveChange={setContextBlockPointed}
            onContextBlockFocusChange={setContextBlockFocused}
            onContextBlockMenuOpenChange={setContextBlockMenuOpen}
          />
          </Fragment>,
        ];
      })]}
      {selected && !editSourceVisible ? <div className={cn("thread-message-row", units.length > 0 && "mt-5")}>
        <MessageBubble message={selected} editor={messageEditorSlots(historyComplete)} />
      </div> : null}
      {pendingActivity ? (
        <div className={cn("thread-message-row", units.length > 0 && "mt-5")}>
          <AgentActivityCluster
            messages={[]}
            isTurnStreaming
            hasBodyBelow={false}
            retryStatus={retryStatus}
            startedAtMs={
              pendingActivity.startedAtMs ?? (runStartedAt != null ? runStartedAt * 1000 : undefined)
            }
          />
        </div>
      ) : null}
    </div>
  );
}

interface PendingTurnProjection {
  startedAtMs?: number;
  hasVisibleOutput: boolean;
}

function pendingTurnProjection(
  messages: UIMessage[],
  activeTurnId: string | null,
): PendingTurnProjection | null {
  let promptIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.role === "user"
      && message.deliveryStatus !== "failed"
      && (activeTurnId === null || message.turnId === activeTurnId)
    ) {
      promptIndex = index;
      break;
    }
  }
  if (promptIndex < 0 && activeTurnId === null) return null;

  const prompt = messages[promptIndex];
  const hasVisibleOutput = messages.slice(promptIndex + 1).some((message) => {
    if (message.role === "user") return false;
    if (activeTurnId && (message.turnId ? message.turnId !== activeTurnId : promptIndex < 0)) return false;
    return (
      message.content.trim().length > 0
      || !!message.backgroundHandoffTaskId
      || !!message.reasoning?.trim()
      || !!message.reasoningStreaming
      || message.kind === "trace"
      || !!message.media?.length
    );
  });

  return {
    ...(typeof prompt?.createdAt === "number" && Number.isFinite(prompt.createdAt)
      ? { startedAtMs: prompt.createdAt }
      : {}),
    hasVisibleOutput,
  };
}

interface ThreadDisplayUnitProps {
  mobileActions: boolean;
  unitKey: string;
  scrollAnchor: HistoryRowIdentity;
  historyRows?: WeakMap<HTMLElement, HistoryRowIdentity>;
  unit: DisplayUnit;
  marginTop: string;
  userPromptId?: string;
  searchHitId?: string;
  searchHitSequence?: number;
  editing: ReturnType<typeof useMessageEditing>;
  isEditing: boolean;
  hasBodyBelow: boolean;
  activityOutcome?: "stopped";
  suppressUnit: boolean;
  contextBlockKey?: string;
  contextBlockMenuOpen: boolean;
  registerContextBlockElement: (key: string, element: HTMLElement | null) => void;
  deferOffscreenRender: boolean;
  observeOffscreen: (
    element: HTMLElement,
    onEntry: (entry: IntersectionObserverEntry) => void,
  ) => (() => void) | undefined;
  getOffscreenLayoutMetrics: () => OffscreenLayoutMetrics;
  subscribeOffscreenLayout: (listener: (metrics: OffscreenLayoutMetrics) => void) => () => void;
  isTurnStreaming: boolean;
  runStartedAtMs?: number;
  retryStatus: RetryStatus | null;
  forkIndex?: number;
  showForkBoundary: boolean;
  forkBoundaryLabel: string;
  temporary: boolean;
  cliApps: CliAppInfo[];
  mcpPresets: McpPresetInfo[];
  slashCommands: SlashCommand[];
  traceDetailScope: string | null;
  onLoadTraceDetails?: (refs: string[]) => void | Promise<void>;
  onOpenFilePreview?: (path: string) => void;
  onForkFromMessage?: (beforeUserIndex: number) => void;
  onContextBlockActiveChange: (key: string | null) => void;
  onContextBlockFocusChange: (key: string | null) => void;
  onContextBlockMenuOpenChange: (key: string, open: boolean) => void;
}

interface MessageBlockMenuProps {
  mobileActions: boolean;
  message: UIMessage;
  isTurnStreaming: boolean;
  contextBlockKey: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onForkFromHere?: () => void;
  onEdit?: () => boolean;
  editDisabledReason?: string | null;
}

function MessageBlockMenu({
  mobileActions,
  message,
  isTurnStreaming,
  contextBlockKey,
  open,
  onOpenChange,
  onForkFromHere,
  onEdit,
  editDisabledReason,
}: MessageBlockMenuProps) {
  const { t } = useTranslation();
  const portal = useFloatingPortal();
  const label = t("message.actions");
  const editingRef = useRef(false);
  if (isTurnStreaming && ((!message.content.trim() && !message.backgroundHandoffTaskId) || !isAnswerClosed(message))) return null;
  const actions = <MessageBlockMenuActions
    message={message}
    isTurnStreaming={isTurnStreaming}
    onForkFromHere={onForkFromHere ? () => { if (mobileActions) onOpenChange(false); onForkFromHere(); } : undefined}
    onEdit={onEdit && mobileActions ? () => {
      editingRef.current = onEdit();
      onOpenChange(false);
    } : onEdit}
    editDisabledReason={editDisabledReason}
    sheet={mobileActions}
  />;
  if (mobileActions) {
    return <div data-message-mobile-actions className={cn("mt-1 flex items-center", message.role === "user" ? "me-2 justify-end" : "-ms-2")}>
      <MessageCopyButton message={message} className="h-11 w-8 [&_svg]:h-4 [&_svg]:w-4" />
      {!isTurnStreaming && <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogTrigger asChild>
          <button type="button" data-message-block-menu-trigger aria-label={label}
            className="inline-flex h-11 w-8 items-center justify-center rounded-control text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          </button>
        </DialogTrigger>
        <DialogContent placement="bottom" portalContainer={portal} aria-describedby={undefined}
          overlayClassName={portal ? "pointer-events-auto bg-black/25 backdrop-blur-[8px]" : undefined}
          data-message-mobile-sheet data-message-context-menu-block={contextBlockKey}
          className="gap-2 p-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))] outline-none"
          onCloseAutoFocus={(event) => {
            const startedEdit = editingRef.current;
            editingRef.current = false;
            if (startedEdit) event.preventDefault();
          }}>
          <DialogTitle className="px-2 pb-2 text-sm font-medium text-muted-foreground">{label}</DialogTitle>
          {actions}
        </DialogContent>
      </Dialog>}
    </div>;
  }
  return <div data-message-side-actions className="message-side-actions" data-side={message.role === "user" && !message.sessionMessage ? "right" : "left"}>
    {actions}
  </div>;
}

const ThreadDisplayUnit = memo(function ThreadDisplayUnit({
  mobileActions,
  unitKey,
  scrollAnchor,
  historyRows,
  unit,
  marginTop,
  userPromptId,
  searchHitId,
  searchHitSequence,
  editing,
  isEditing,
  hasBodyBelow,
  activityOutcome,
  suppressUnit,
  contextBlockKey,
  contextBlockMenuOpen,
  registerContextBlockElement,
  deferOffscreenRender,
  observeOffscreen,
  getOffscreenLayoutMetrics,
  subscribeOffscreenLayout,
  isTurnStreaming,
  runStartedAtMs,
  retryStatus,
  forkIndex,
  showForkBoundary,
  forkBoundaryLabel,
  temporary,
  cliApps,
  mcpPresets,
  slashCommands,
  traceDetailScope,
  onLoadTraceDetails,
  onOpenFilePreview,
  onForkFromMessage,
  onContextBlockActiveChange,
  onContextBlockFocusChange,
  onContextBlockMenuOpenChange,
}: ThreadDisplayUnitProps) {
  const elementRef = useRef<HTMLDivElement>(null);
  const searchHitContentRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!searchHitId) return;
    const row = elementRef.current;
    const content = searchHitContentRef.current;
    if (!row || !content) return;
    if (hasKeyboardFocusIntent(row.ownerDocument)) {
      row.focus({ preventScroll: true });
    }
    content.style.animation = "none";
    void content.offsetWidth;
    content.style.animation = "";
  }, [searchHitId, searchHitSequence]);
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element || !historyRows) return;
    historyRows.set(element, scrollAnchor);
    return () => { historyRows.delete(element); };
  }, [historyRows, scrollAnchor]);
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element || !contextBlockKey) return;
    registerContextBlockElement(contextBlockKey, element);
    return () => { registerContextBlockElement(contextBlockKey, null); };
  }, [contextBlockKey, registerContextBlockElement]);
  const measuredLayoutRef = useRef<{ height: number; width: number; fontSize: number } | null>(null);
  const placeholderHeightRef = useRef(0);
  const [nearViewport, setNearViewport] = useState(true);
  const [interacted, setInteracted] = useState(false);
  const retainContent = !deferOffscreenRender || interacted || nearViewport || !!searchHitId;
  useEffect(() => {
    const element = elementRef.current;
    if (!element || !deferOffscreenRender || interacted) return;
    return observeOffscreen(element, (entry) => {
      if (!entry.isIntersecting) {
        // Compact actions can change the row height between intersection sampling and delivery.
        const { height, width } = element.getBoundingClientRect();
        if (height <= 0) return;
        const currentLayout = getOffscreenLayoutMetrics();
        measuredLayoutRef.current = {
          height,
          width: currentLayout.width || width,
          fontSize: currentLayout.fontSize,
        };
        placeholderHeightRef.current = height;
      }
      setNearViewport(entry.isIntersecting);
    });
  }, [deferOffscreenRender, getOffscreenLayoutMetrics, interacted, observeOffscreen]);
  useLayoutEffect(() => {
    if (retainContent || suppressUnit) {
      elementRef.current?.style.removeProperty("height");
    }
  }, [retainContent, suppressUnit]);
  useEffect(() => {
    if (retainContent || suppressUnit) return;
    return subscribeOffscreenLayout((next) => {
      const measured = measuredLayoutRef.current;
      if (!measured) return;
      const estimated = estimatePlaceholderHeight(measured, next);
      if (placeholderHeightRef.current === estimated) return;
      placeholderHeightRef.current = estimated;
      if (elementRef.current) elementRef.current.style.height = `${estimated}px`;
    });
  }, [retainContent, subscribeOffscreenLayout, suppressUnit]);
  const beginEdit = unit.type === "message" && unit.message.role === "user" ? editing?.begin : undefined;
  const blockMenu = unit.type === "message" && contextBlockKey !== undefined && !isEditing ? (
    <MessageBlockMenu
      mobileActions={mobileActions}
      message={unit.message}
      isTurnStreaming={isTurnStreaming}
      contextBlockKey={contextBlockKey}
      open={contextBlockMenuOpen}
      onOpenChange={(open) => onContextBlockMenuOpenChange(contextBlockKey, open)}
      onForkFromHere={onForkFromMessage && forkIndex !== undefined ? () => onForkFromMessage(forkIndex) : undefined}
      onEdit={beginEdit ? () => beginEdit(unit.message) : undefined}
      editDisabledReason={beginEdit && editing?.reason?.(unit.message)}
    />
  ) : null;
  return (
    <>
      <div
        ref={elementRef}
        className={cn(
          "thread-message-row",
          marginTop,
          contextBlockKey !== undefined && "message-context-hit-area relative",
        )}
        style={retainContent || suppressUnit ? undefined : { height: placeholderHeightRef.current }}
        onPointerDownCapture={() => {
          setInteracted(true);
          onContextBlockActiveChange(contextBlockKey ?? null);
        }}
        data-thread-display-unit={unitKey}
        data-thread-editing={isEditing || undefined}
        data-user-prompt-id={userPromptId}
        data-search-hit-id={searchHitId}
        tabIndex={searchHitId ? -1 : undefined}
        data-message-context-block={contextBlockKey}
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
          onContextBlockActiveChange(contextBlockKey ?? null);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "touch") return;
          onContextBlockActiveChange(contextBlockKeyForTarget(event.relatedTarget) ?? null);
        }}
        onFocusCapture={() => {
          setInteracted(true);
          onContextBlockFocusChange(contextBlockKey ?? null);
        }}
        onBlurCapture={(event) => {
          onContextBlockFocusChange(contextBlockKeyForTarget(event.relatedTarget) ?? null);
        }}
      >
        {retainContent && !suppressUnit ? unit.type === "activity" ? (
          <AgentActivityCluster
            messages={unit.messages}
            isTurnStreaming={isTurnStreaming}
            outcome={isTurnStreaming ? undefined : activityOutcome}
            retryStatus={retryStatus}
            hasBodyBelow={hasBodyBelow}
            turnLatencyMs={unit.turnLatencyMs}
            startedAtMs={unit.startedAtMs ?? (isTurnStreaming ? runStartedAtMs : undefined)}
            cliApps={cliApps}
            mcpPresets={mcpPresets}
            traceDetailScope={traceDetailScope}
            onLoadTraceDetails={onLoadTraceDetails}
            onOpenFilePreview={onOpenFilePreview}
          />
        ) : unit.message.kind === "inline_subagent" && unit.message.inlineSubagentTaskId ? (
          <InlineSubagentStatusRow taskId={unit.message.inlineSubagentTaskId} />
        ) : (
          <div ref={searchHitContentRef} className={searchHitId ? "search-hit-content" : undefined}>
            <MessageBubble
              message={unit.message}
              editor={isEditing ? messageEditorSlots() : undefined}
              temporary={temporary}
              cliApps={cliApps}
              mcpPresets={mcpPresets}
              slashCommands={slashCommands}
              onOpenFilePreview={onOpenFilePreview}
              contextMenu={!mobileActions ? blockMenu : undefined}
            />
            {mobileActions ? blockMenu : null}
            {unit.message.role === "assistant"
            && unit.message.kind !== "compaction"
            && isTurnStreaming ? (
              <FallbackResponseSources
                sources={unit.message.responseSources}
                className="relative mt-0.5 text-muted-foreground"
              />
            ) : null}
          </div>
        ) : null}
      </div>
      {showForkBoundary ? <ForkBoundaryDivider label={forkBoundaryLabel} /> : null}
    </>
  );
}, threadDisplayUnitPropsEqual);

function threadDisplayUnitPropsEqual(
  previous: ThreadDisplayUnitProps,
  next: ThreadDisplayUnitProps,
): boolean {
  return (
    displayUnitsEqual(previous.unit, next.unit)
    && previous.historyRows === next.historyRows
    && sameHistoryRowIdentity(previous.scrollAnchor, next.scrollAnchor)
    && previous.mobileActions === next.mobileActions
    && previous.marginTop === next.marginTop
    && previous.userPromptId === next.userPromptId
    && previous.searchHitId === next.searchHitId
    && previous.searchHitSequence === next.searchHitSequence
    && previous.editing === next.editing
    && previous.isEditing === next.isEditing
    && previous.hasBodyBelow === next.hasBodyBelow
    && previous.activityOutcome === next.activityOutcome
    && previous.suppressUnit === next.suppressUnit
    && previous.contextBlockKey === next.contextBlockKey
    && previous.contextBlockMenuOpen === next.contextBlockMenuOpen
    && previous.registerContextBlockElement === next.registerContextBlockElement
    && previous.deferOffscreenRender === next.deferOffscreenRender
    && previous.isTurnStreaming === next.isTurnStreaming
    && previous.runStartedAtMs === next.runStartedAtMs
    && previous.retryStatus === next.retryStatus
    && previous.forkIndex === next.forkIndex
    && previous.showForkBoundary === next.showForkBoundary
    && previous.forkBoundaryLabel === next.forkBoundaryLabel
    && previous.temporary === next.temporary
    && previous.cliApps === next.cliApps
    && previous.mcpPresets === next.mcpPresets
    && previous.slashCommands === next.slashCommands
    && previous.traceDetailScope === next.traceDetailScope
    && previous.onLoadTraceDetails === next.onLoadTraceDetails
    && previous.onOpenFilePreview === next.onOpenFilePreview
    && previous.onForkFromMessage === next.onForkFromMessage
    && previous.onContextBlockActiveChange === next.onContextBlockActiveChange
    && previous.onContextBlockFocusChange === next.onContextBlockFocusChange
    && previous.onContextBlockMenuOpenChange === next.onContextBlockMenuOpenChange
  );
}

function contextBlockKeyForTarget(target: EventTarget | null): string | undefined {
  if (!(target instanceof Element)) return undefined;
  const owner = target.closest<HTMLElement>(
    "[data-message-context-block], [data-message-context-menu-block]",
  );
  return owner?.dataset.messageContextBlock ?? owner?.dataset.messageContextMenuBlock;
}

function activeTurnStartIndex(units: DisplayUnit[], activeTurnId: string | null): number {
  if (activeTurnId) {
    const index = units.findIndex((unit) => (
      unit.type === "message"
      && unit.message.role === "user"
      && unit.message.deliveryStatus !== "failed"
      && unit.message.turnId === activeTurnId
    ));
    if (index >= 0) return index;
  }
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const unit = units[i];
    if (
      unit.type === "message"
      && unit.message.role === "user"
      && unit.message.deliveryStatus !== "failed"
    ) return i;
  }
  return -1;
}

function displayUnitsEqual(previous: DisplayUnit, next: DisplayUnit): boolean {
  if (previous === next) return true;
  if (previous.type !== next.type) return false;
  if (previous.type === "message" && next.type === "message") {
    return (
      previous.sourceMessageCount === next.sourceMessageCount
      && shallowMessageEqual(previous.message, next.message)
    );
  }
  if (previous.type !== "activity" || next.type !== "activity") return false;
  return (
    previous.sourceMessageCount === next.sourceMessageCount
    && previous.turnLatencyMs === next.turnLatencyMs
    && previous.startedAtMs === next.startedAtMs
    && previous.messages.length === next.messages.length
    && previous.messages.every((message, index) =>
      shallowMessageEqual(message, next.messages[index]))
  );
}

function shallowMessageEqual(previous: UIMessage, next: UIMessage): boolean {
  if (previous === next) return true;
  const previousKeys = Object.keys(previous) as Array<keyof UIMessage>;
  const nextKeys = Object.keys(next) as Array<keyof UIMessage>;
  return previousKeys.length === nextKeys.length
    && previousKeys.every((key) => previous[key] === next[key]);
}

function unitIndexAfterMessageCount(
  units: DisplayUnit[],
  messageCount: number | null | undefined,
): number | null {
  if (messageCount == null || messageCount <= 0) return null;
  let seen = 0;
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    seen += unit.sourceMessageCount;
    if (seen >= messageCount) return i;
  }
  return null;
}

function ForkBoundaryDivider({ label }: { label: string }) {
  return (
    <div className="thread-message-row my-5">
      <ThreadDivider>{label}</ThreadDivider>
    </div>
  );
}

function currentActivityClusterIndices(
  units: DisplayUnit[],
  activeTurnId: string | null,
): Set<number> {
  const indices = new Set<number>();
  if (activeTurnId) {
    for (let i = units.length - 1; i >= 0; i -= 1) {
      const unit = units[i];
      if (
        unit.type === "activity"
        && unit.messages.some((message) => message.turnId === activeTurnId)
      ) {
        indices.add(i);
        return indices;
      }
    }
  }

  let markedCurrentActivity = false;
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const unit = units[i];
    const turnId = displayUnitTurnId(unit);
    if (activeTurnId && turnId && turnId !== activeTurnId) break;
    if (unit.type === "activity") {
      if (!unit.messages.length) continue;
      if (!markedCurrentActivity) {
        indices.add(i);
        markedCurrentActivity = true;
      }
      continue;
    }
    if (unit.message.role === "assistant" && unit.message.isStreaming) continue;
    if (unit.message.role === "user") break;
  }
  return indices;
}

export function unitKeysForDisplay(units: DisplayUnit[]): string[] {
  const occurrences = new Map<string, number>();
  return units.map((unit, index) => {
    const base = unitKeyBase(unit, index);
    if (!base.startsWith("turn-")) return base;
    const next = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, next);
    return base.endsWith("-user") && next === 1 ? base : `${base}-${next}`;
  });
}

function scrollAnchorsForUnits(units: DisplayUnit[]): HistoryRowIdentity[] {
  const sourceKeys = units.map((unit) => {
    const messages = unit.type === "message" ? [unit.message] : unit.messages;
    const edges = messages.length > 1 ? [messages[0], messages[messages.length - 1]] : messages;
    const streams: HistoryRowSource[] = [];
    const sequences: HistoryRowSource[] = [];
    const ids: HistoryRowSource[] = [];
    for (const message of edges) {
      const stream = unit.type === "message" ? message.streamId : message.reasoningStreamId;
      if (message.turnId && stream) streams.push({ kind: "stream", key: `${unit.type}\0s\0${message.turnId}\0${stream}` });
      const sequence = message.projectionStartSeq ?? message.turnSeq;
      if (message.turnId && Number.isFinite(sequence)) {
        sequences.push({ kind: "sequence", key: `${unit.type}\0q\0${message.turnId}\0${sequence}` });
      }
      ids.push({ kind: "id", key: `${unit.type}\0i\0${message.id}` });
    }
    return Array.from(new Map([...streams, ...sequences, ...ids].map((source) => [source.key, source])).values());
  });
  const sourceCounts = new Map<string, number>();
  const bases = units.map(unitKeyBase);
  const baseCounts = new Map<string, number>();
  for (const sources of sourceKeys) for (const source of sources) {
    sourceCounts.set(source.key, (sourceCounts.get(source.key) ?? 0) + 1);
  }
  for (const base of bases) baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  return sourceKeys.map((sources, index) => ({
    sources: sources.filter((source) => sourceCounts.get(source.key) === 1),
    ...(bases[index].startsWith("turn-") && baseCounts.get(bases[index]) === 1
      ? { fallback: bases[index] } : {}),
  }));
}

function unitKeyBase(unit: DisplayUnit, index: number): string {
  if (unit.type === "activity") {
    const anchor = unit.messages[0];
    const turnKey = stableTurnMessageKey(anchor, "activity");
    if (turnKey) return turnKey;
    const anchorId = anchor?.id;
    return anchorId != null ? `activity-${anchorId}` : `activity-idx-${index}`;
  }
  const turnKey = stableTurnMessageKey(unit.message);
  if (turnKey) return turnKey;
  return unit.message.id;
}

function stableTurnMessageKey(message: UIMessage | undefined, fallbackPhase?: string): string | null {
  if (!message?.turnId) return null;
  const phase = message.turnPhase ?? fallbackPhase ?? message.kind ?? message.role;
  if (message.role === "user") return `turn-${message.turnId}-user`;
  if (message.kind === "trace") {
    return `turn-${message.turnId}-${phase}-${message.activitySegmentId ?? "activity"}`;
  }
  return `turn-${message.turnId}-${phase}`;
}

function marginAfterPrevUnit(
  prev: DisplayUnit,
  current?: DisplayUnit,
): string {
  if (prev.type === "activity") {
    if (current?.type === "message" && current.message.kind === "turn_stopped") {
      return "mt-1.5";
    }
    if (current?.type === "message" && current.message.role === "assistant") {
      return "mt-2";
    }
    return "mt-3.5";
  }
  const p = prev.message;
  if (p.role === "user" && current?.type === "message" && current.message.kind === "inline_subagent") {
    return "mt-3";
  }
  if (p.role === "assistant" && current?.type === "activity") {
    return "mt-3.5";
  }
  const denseP =
    p.kind === "trace"
    || (
      p.role === "assistant"
      && p.content.trim().length === 0
      && (!!p.reasoning || !!p.reasoningStreaming)
    );
  if (denseP) {
    return "mt-2";
  }
  if (p.role === "assistant" && !p.isStreaming && p.content.trim().length > 0) {
    return "mt-5";
  }
  return "mt-5";
}

function classifyMessageBlocks(
  units: DisplayUnit[],
  isStreaming: boolean,
  activeTurnId: string | null,
  currentTurnStartIndex: number,
) {
  const result = {
    activeAnswers: new Set<number>(),
    suppressedUnitIndices: new Set(units.flatMap((unit, index) =>
      unit.type === "activity" && !unit.messages.length ? [index] : [])),
  };
  let lastCompactionIndex: number | undefined;
  let groupStart = 0;
  let groupTurnId: string | undefined;

  const flushGroup = (end: number) => {
    if (groupStart >= end) return;
    const indices = Array.from({ length: end - groupStart }, (_, offset) => groupStart + offset);
    const groupIsStreaming = isStreaming && indices.some((index) => {
      const unit = units[index];
      const turnId = displayUnitTurnId(unit);
      if (activeTurnId && turnId) return turnId === activeTurnId;
      return index > currentTurnStartIndex;
    });
    if (!groupIsStreaming) return;
    for (const index of indices) {
      const unit = units[index];
      if (unit.type === "message" && unit.message.role === "assistant") result.activeAnswers.add(index);
    }
  };

  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    if (unit.type === "message" && unit.message.kind === "compaction") {
      if (lastCompactionIndex !== undefined) result.suppressedUnitIndices.add(lastCompactionIndex);
      lastCompactionIndex = index;
    }
    if (unit.type === "message" && unit.message.role === "user") {
      flushGroup(index);
      groupStart = index + 1;
      groupTurnId = unit.message.turnId;
      continue;
    }
    const turnId = displayUnitTurnId(unit);
    if (turnId && groupTurnId && turnId !== groupTurnId) {
      flushGroup(index);
      groupStart = index;
      groupTurnId = turnId;
    } else if (turnId && !groupTurnId) {
      groupTurnId = turnId;
    }
  }
  flushGroup(units.length);
  return result;
}

function displayUnitTurnId(unit: DisplayUnit): string | undefined {
  return unit.type === "activity"
    ? unit.messages.find((message) => message.turnId)?.turnId
    : unit.message.turnId;
}

function previousVisibleUnitIndex(
  index: number,
  suppressedUnitIndices: ReadonlySet<number>,
): number {
  for (let previous = index - 1; previous >= 0; previous -= 1) {
    if (!suppressedUnitIndices.has(previous)) return previous;
  }
  return -1;
}

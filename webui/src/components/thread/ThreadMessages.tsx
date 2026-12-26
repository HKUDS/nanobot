import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MoreHorizontal } from "@/icons";
import { useTranslation } from "react-i18next";
import { MessageBlockMenuActions, MessageBubble, MessageCopyButton } from "@/components/MessageBubble";
import { FallbackResponseSources } from "@/components/ResponseSourceBadge";
import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { sameHistoryRowIdentity, type HistoryRowIdentity, type HistoryRowSource } from "@/components/thread/history-row-identity";
import { sameSearchHitInk, searchHitInk, SearchHitInkLayer, type SearchHitInk } from "@/components/thread/searchHitInk";
import { ThreadDivider } from "@/components/thread/ThreadDivider";
import { sameAnswerLayout, shallowMessageEqual, StreamingAnswer, streamingAnswer, useDisplayUnit, useStreamingAnswer } from "./streaming-answer";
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
  searchHitQuery?: string;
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

export const buildDisplayUnits = projectActivityTimeline;

export function assistantForkFlags(units: DisplayUnit[]): boolean[] {
  const flags = new Array<boolean>(units.length).fill(true);
  let last = true;
  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i];
    const message = unit.type === "message" ? unit.message : undefined;
    if (message?.role === "user") last = true;
    else if (message?.kind === "compaction" || message?.kind === "turn_stopped") flags[i] = false;
    else {
      if (message?.role === "assistant") flags[i] = last;
      last = false;
    }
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
      viewport.toggleAttribute("data-topbar-title-overlap", titleOverlap);
      viewport.toggleAttribute("data-topbar-overlap", obstructed);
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

interface OffscreenLayoutMetrics {
  width: number;
  fontSize: number;
}

function readReadingFontSize(element: HTMLElement): number {
  const style = getComputedStyle(element);
  const rootStyle = getComputedStyle(document.documentElement);
  const css = (name: string) => style.getPropertyValue(name).trim() || rootStyle.getPropertyValue(name).trim();
  const raw = css("--text-reading-size");
  const parsed = Number.parseFloat(raw);
  if (Number.isFinite(parsed) && parsed > 0) return raw.endsWith("rem") ? parsed * (Number.parseFloat(rootStyle.fontSize) || 16) : parsed;
  const custom = Number.parseFloat(css("--custom-reading-size"));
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

// One intersection observer per list. Measure fonts lazily, and resize only
// placeholders, once at each edge of a burst rather than on every pixel.
function createRowLayout() {
  const placeholders = new Set<(size: OffscreenLayoutMetrics) => void>();
  const rows = new Map<Element, (entry: IntersectionObserverEntry) => void>();
  let intersection: IntersectionObserver | undefined;
  let width = 0;
  let fontSize: number | undefined;
  function metrics(list: HTMLElement) {
    return { width, fontSize: fontSize ??= readReadingFontSize(list) };
  }
  return {
    placeholders,
    metrics,
    observe(element: HTMLElement, receive: (entry: IntersectionObserverEntry) => void) {
      if (typeof IntersectionObserver === "undefined") return;
      intersection ??= new IntersectionObserver(entries => {
        const latest = new Map<Element, IntersectionObserverEntry>();
        for (const entry of entries) if (entry?.target) latest.set(entry.target, entry);
        for (const [target, entry] of latest) rows.get(target)?.(entry);
        const last = entries.at(-1);
        if (!latest.size && last) for (const listener of rows.values()) listener(last);
      }, { rootMargin: "1000px 0px" });
      rows.set(element, receive);
      intersection.observe(element);
      return () => {
        rows.delete(element);
        intersection?.unobserve?.(element);
        if (!rows.size) {
          intersection?.disconnect();
          intersection = undefined;
        }
      };
    },
    attach(list: HTMLElement, narrow?: (value: boolean) => void) {
      let timer: number | undefined;
      let notified = width;
      function notify() {
        notified = width;
        const size = metrics(list);
        for (const resize of placeholders) resize(size);
      }
      function measure(next: number) {
        narrow?.(next > 0 && next < 768);
        const previous = width;
        fontSize ??= readReadingFontSize(list);
        if (next > 0) width = next;
        if (Math.abs(previous - width) < 2 || !placeholders.size) return;
        if (timer === undefined) notify();
        else window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          timer = undefined;
          if (Math.abs(width - notified) >= 2) notify();
        }, OFFSCREEN_RESIZE_SETTLE_MS);
      }
      const resize = typeof ResizeObserver === "undefined" ? null
        : new ResizeObserver(([entry]) => measure(entry.contentRect.width));
      if (resize) resize.observe(list);
      else measure(list.getBoundingClientRect().width);
      const font = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
        const previous = fontSize ?? 16;
        fontSize = readReadingFontSize(list);
        if (Math.abs(fontSize - previous) < 0.25) return;
        window.clearTimeout(timer);
        timer = undefined;
        notify();
      });
      font?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reading-text-size", "style", "lang"] });
      return () => {
        window.clearTimeout(timer);
        resize?.disconnect();
        font?.disconnect();
      };
    },
  };
}

export function ThreadMessages(props: ThreadMessagesProps) {
  const { messages, isStreaming } = props;
  const units = useMemo(() => buildDisplayUnits(messages), [messages]);
  const answer = useStreamingAnswer(messages, units, !!isStreaming);
  return (
    <StreamingAnswer.Provider value={answer}>
      <ThreadList {...props} units={units} />
    </StreamingAnswer.Provider>
  );
}

type ThreadListProps = ThreadMessagesProps & { units: DisplayUnit[] };

const ThreadList = memo(function ThreadList({
  units, messages, editScope, historyComplete = false, searchHitId, searchHitSequence, searchHitQuery,
  beforeUnit, topInset, quotedUnits, onQuoteSelection, hiddenUserMessageCount = 0,
  isStreaming = false, activeTurnId = null, runStartedAt, retryStatus = null, forkBoundaryMessageCount,
  ...rowOptions
}: ThreadListProps) {
  const { t } = useTranslation();
  const messageListRef = useRef<HTMLDivElement>(null);
  const noHover = useMediaQuery("(hover: none)");
  const [narrowList, setNarrowList] = useState(false);
  const [layout] = useState(createRowLayout);
  useLayoutEffect(() => {
    const list = messageListRef.current;
    if (list) return layout.attach(list, noHover ? undefined : setNarrowList);
  }, [layout, noHover]);
  const mobileActions = noHover || narrowList;
  const forkBoundaryAfterUnitIndex = useMemo(() => {
    if (forkBoundaryMessageCount != null && forkBoundaryMessageCount > 0
      && forkBoundaryMessageCount <= leadingDisplayNoopCount(messages)) return -1;
    return unitIndexAfterMessageCount(units, forkBoundaryMessageCount);
  }, [forkBoundaryMessageCount, messages, units]);
  const forkFlags = useMemo(() => assistantForkFlags(units), [units]);
  const liveActivity = isStreaming ? currentActivity(units, activeTurnId) : -1;
  const pendingActivity = useMemo(() => {
    if (!isStreaming || liveActivity !== -1) return null;
    const turn = pendingTurnProjection(messages, activeTurnId);
    return retryStatus || !turn?.hasVisibleOutput ? turn : null;
  }, [isStreaming, liveActivity, messages, activeTurnId, retryStatus]);
  const unitKeys = useMemo(() => unitKeysForDisplay(units), [units]);
  const scrollAnchors = useMemo(() => scrollAnchorsForUnits(units), [units]);
  const messageBlocks = useMemo(() => classifyMessageBlocks(units, isStreaming, activeTurnId),
    [units, isStreaming, activeTurnId]);

  const [openContextBlockKey, setOpenContextBlockKey] = useState<string | null>(null);
  if (!mobileActions && openContextBlockKey !== null) setOpenContextBlockKey(null);
  const [actions] = useState(() => rowActions(setOpenContextBlockKey));
  useLayoutEffect(() => actions.sync(openContextBlockKey), [actions, openContextBlockKey]);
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
  let previousVisible: DisplayUnit | undefined;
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
        const following = unit.type === "activity" && next?.type === "message" ? next.message : undefined;
        const message = unit.type === "message" ? unit.message : undefined;
        const user = message?.role === "user" ? message : undefined;
        const assistant = message?.role === "assistant";
        const contextBlockKey = message && message.kind !== "compaction" ? `message-block-${unitKeys[index]}` : undefined;
        const suppressUnit = messageBlocks.suppressedUnitIndices.has(index);
        const marginTop = previousVisible && !suppressUnit ? marginAfterPrevUnit(previousVisible, unit) : "";
        if (!suppressUnit) previousVisible = unit;
        const deferOffscreenRender = index < units.length - 1 && !quotedUnits?.has(unitKeys[index])
          && (message ? assistant && !message.isStreaming : index !== liveActivity);
        const unitSearchHitId = searchHitId && unit.type === "message"
          && (unit.message.id === searchHitId || unit.answerIds?.includes(searchHitId))
          ? searchHitId : undefined;
        const isEditing = !!selected && !!user?.id && editSourceId(user) === editSourceId(selected);
        if (isEditing) editSourceVisible = true;
        const forkIndex = assistant && forkFlags[index] ? nextUserIndex : undefined;
        if (user && user.deliveryStatus !== "failed") nextUserIndex += 1;

        const prefix = beforeUnit?.key === unitKeys[index] ? beforeUnit.content : null;
        const prelude = index === preludeIndex ? renderPrelude(prefix, marginTop) : null;
        return [
          prelude,
          index === 0 && forkBoundaryAfterUnitIndex === -1
            ? <ForkBoundaryDivider key="leading-fork-boundary" label={t("thread.forkedFromHistory")} />
            : null,
          <ThreadDisplayUnit
            {...rowOptions}
            key={`unit:${unitKeys[index]}`}
            unitKey={unitKeys[index]}
            tail={index === units.length - 1}
            scrollAnchor={scrollAnchors[index]}
            unit={unit}
            mobileActions={mobileActions}
            marginTop={prelude ? "" : marginTop}
            userPromptId={user?.id}
            searchHitId={unitSearchHitId}
            searchHitQuery={unitSearchHitId ? searchHitQuery : undefined}
            searchHitSequence={unitSearchHitId ? searchHitSequence : undefined}
            editing={editing}
            isEditing={isEditing}
            hasBodyBelow={following?.role === "assistant"}
            activityOutcome={following?.kind === "turn_stopped" ? "stopped" : undefined}
            suppressUnit={suppressUnit}
            contextBlockKey={contextBlockKey}
            contextBlockMenuOpen={contextBlockKey === openContextBlockKey}
            actions={actions}
            deferOffscreenRender={deferOffscreenRender}
            layout={layout}
            isTurnStreaming={index === liveActivity || messageBlocks.activeAnswers.has(index)}
            runStartedAtMs={index === liveActivity && runStartedAt != null ? runStartedAt * 1000 : undefined}
            retryStatus={index === liveActivity ? retryStatus : null}
            forkIndex={forkIndex}
          />,
          index === forkBoundaryAfterUnitIndex
            ? <ForkBoundaryDivider key="fork-boundary" label={t("thread.forkedFromHistory")} />
            : null,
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
}, function sameList(previous, next) {
  if (!next.isStreaming || !streamingAnswer(previous.messages, previous.units)
    || !streamingAnswer(next.messages, next.units)) return false;
  const keys = Object.keys(previous) as (keyof ThreadListProps)[];
  return keys.length === Object.keys(next).length
    && keys.every((key) => key === "messages" || key === "units"
      || (Object.hasOwn(next, key) && Object.is(previous[key], next[key])))
    && sameAnswerLayout(previous.messages, next.messages);
});

function acceptedPrompt(row: UIMessage) {
  return row.role === "user" && row.deliveryStatus !== "failed";
}

function pendingTurnProjection(messages: UIMessage[], active: string | null) {
  let hasVisibleOutput = false;
  let unscopedOutput = false;
  // Walk only the current turn. Untagged output needs a matching prompt
  // before we can attribute it to a run restored from the server.
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (active && row.turnId && row.turnId !== active) continue;
    if (row.role === "user") {
      if (!acceptedPrompt(row) || (active !== null && row.turnId !== active)) continue;
      return { startedAtMs: Number.isFinite(row.createdAt) ? row.createdAt : undefined,
        hasVisibleOutput: hasVisibleOutput || unscopedOutput };
    }
    if (!row.content.trim() && !row.reasoning?.trim() && !row.reasoningStreaming
      && row.kind !== "trace" && !row.media?.length) continue;
    if (active && !row.turnId) unscopedOutput = true;
    else hasVisibleOutput = true;
  }
  return active === null ? null : { startedAtMs: undefined, hasVisibleOutput };
}

// Hover and keyboard focus affect only the old and new row. React owns the
// mobile menu; a change of target also dismisses that menu.
function rowActions(setOpen: (update: (key: string | null) => string | null) => void) {
  const elements = new Map<string, HTMLElement>();
  let open: string | null = null;
  let active: string | null = null;
  let pointed: string | null = null;
  let applied: HTMLElement | undefined;
  function sync(menu = open) {
    open = menu;
    const key = open ?? active;
    const next = key ? elements.get(key) : undefined;
    if (next === applied) return;
    applied?.removeAttribute("data-context-block-active");
    applied = next;
    if (!next) return;
    next.setAttribute("data-context-block-active", "true");
    for (const time of next.querySelectorAll<HTMLTimeElement>("time[data-message-hover-time]")) {
      const parsed = Date.parse(time.dateTime);
      if (!Number.isFinite(parsed)) continue;
      const label = formatMessageHoverTime(parsed);
      if (time.textContent !== label) time.textContent = label;
    }
  }
  function activate(key: string | null) {
    active = key;
    if (open !== null && open !== key) {
      open = null;
      setOpen(() => null);
    }
    sync();
  }
  return {
    sync,
    point(key: string | null) { activate(pointed = key); },
    focus(key: string | null) { activate(key ?? pointed); },
    menu(key: string, show: boolean) { setOpen(current => show ? key : current === key ? null : current); },
    register(key: string, element: HTMLElement) {
      elements.set(key, element);
      sync();
      return () => {
        elements.delete(key);
        sync();
      };
    },
  };
}

interface ThreadDisplayUnitProps extends Pick<ThreadMessagesProps,
  "cliApps" | "mcpPresets" | "slashCommands" | "temporary" | "historyRows" | "traceDetailScope"
  | "onLoadTraceDetails" | "onOpenFilePreview" | "onForkFromMessage" | "searchHitId" | "searchHitSequence"
  | "searchHitQuery"> {
  tail: boolean;
  mobileActions: boolean;
  unitKey: string;
  scrollAnchor: HistoryRowIdentity;
  unit: DisplayUnit;
  marginTop: string;
  userPromptId?: string;
  editing: ReturnType<typeof useMessageEditing>;
  isEditing: boolean;
  hasBodyBelow: boolean;
  activityOutcome?: "stopped";
  suppressUnit: boolean;
  contextBlockKey?: string;
  contextBlockMenuOpen: boolean;
  actions: ReturnType<typeof rowActions>;
  deferOffscreenRender: boolean;
  layout: ReturnType<typeof createRowLayout>;
  isTurnStreaming: boolean;
  runStartedAtMs?: number;
  retryStatus: RetryStatus | null;
  forkIndex?: number;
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
  if (isTurnStreaming && (!message.content.trim() || !isAnswerClosed(message))) return null;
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

type SearchHitHighlight =
  | { kind: "ink"; ink: SearchHitInk }
  | { kind: "fallback" }
  | null;

function isSearchHitOverlayNode(node: Node): boolean {
  return node instanceof Element
    && (node.hasAttribute("data-search-ink") || node.hasAttribute("data-search-match-anchor"));
}

function isSearchHitContentMutation(record: MutationRecord): boolean {
  if (record.target instanceof Element && record.target.closest("[data-search-ink], [data-search-match-anchor]")) {
    return false;
  }
  if (record.type === "childList") {
    const nodes = [...record.addedNodes, ...record.removedNodes];
    if (nodes.length > 0 && nodes.every(isSearchHitOverlayNode)) return false;
  }
  return true;
}

const ThreadDisplayUnit = memo(function ThreadDisplayUnit({
  unit: row, unitKey, tail, scrollAnchor, historyRows, marginTop, userPromptId,
  searchHitId, searchHitQuery, searchHitSequence, editing, isEditing, suppressUnit, deferOffscreenRender, layout,
  mobileActions, contextBlockKey, contextBlockMenuOpen, actions, forkIndex, onForkFromMessage,
  hasBodyBelow, activityOutcome, isTurnStreaming, runStartedAtMs, retryStatus,
  temporary = false, traceDetailScope = null, onLoadTraceDetails, onOpenFilePreview,
  cliApps = EMPTY_CLI_APPS, mcpPresets = EMPTY_MCP_PRESETS, slashCommands = EMPTY_SLASH_COMMANDS,
}: ThreadDisplayUnitProps) {
  const unit = useDisplayUnit(row, tail);
  const elementRef = useRef<HTMLDivElement>(null);
  const searchHitContentRef = useRef<HTMLDivElement>(null);
  const [searchHit, setSearchHit] = useState<SearchHitHighlight>(null);
  useLayoutEffect(() => {
    if (!searchHitId) {
      setSearchHit(null);
      return;
    }
    const row = elementRef.current;
    const content = searchHitContentRef.current;
    if (!row || !content) return;
    if (hasKeyboardFocusIntent(row.ownerDocument)) {
      row.focus({ preventScroll: true });
    }
    const restartFallback = () => {
      content.style.animation = "none";
      void content.offsetWidth;
      content.style.animation = "";
    };
    if (!searchHitQuery) {
      setSearchHit(previous => previous?.kind === "fallback" ? previous : { kind: "fallback" });
      restartFallback();
      return;
    }
    const draw = (restart: boolean) => {
      const next = searchHitInk(content, searchHitQuery);
      if (next) {
        setSearchHit(previous => previous?.kind === "ink" && sameSearchHitInk(previous.ink, next)
          ? previous : { kind: "ink", ink: next });
        return;
      }
      setSearchHit(previous => previous?.kind === "fallback" ? previous : { kind: "fallback" });
      if (restart) restartFallback();
    };
    draw(true);
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => draw(false));
    resizeObserver?.observe(content);
    const mutationObserver = typeof MutationObserver === "undefined" ? null : new MutationObserver((records) => {
      if (records.some(isSearchHitContentMutation)) draw(false);
    });
    mutationObserver?.observe(content, { childList: true, characterData: true, subtree: true });
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [searchHitId, searchHitQuery, searchHitSequence]);
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element || !historyRows) return;
    historyRows.set(element, scrollAnchor);
    return () => { historyRows.delete(element); };
  }, [historyRows, scrollAnchor]);
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element || !contextBlockKey) return;
    return actions.register(contextBlockKey, element);
  }, [contextBlockKey, actions]);
  const measuredLayoutRef = useRef<{ height: number; width: number; fontSize: number } | null>(null);
  const placeholderHeightRef = useRef(0);
  const [nearViewport, setNearViewport] = useState(true);
  const [interacted, setInteracted] = useState(false);
  const retainContent = !deferOffscreenRender || interacted || nearViewport || !!searchHitId;
  useEffect(() => {
    const element = elementRef.current;
    if (!element || !deferOffscreenRender || interacted) return;
    return layout.observe(element, (entry) => {
      if (!entry.isIntersecting) {
        // Compact actions can change the row height between intersection sampling and delivery.
        const { height, width } = element.getBoundingClientRect();
        if (height <= 0) return;
        const currentLayout = layout.metrics(element.parentElement ?? element);
        measuredLayoutRef.current = {
          height,
          width: currentLayout.width || width,
          fontSize: currentLayout.fontSize,
        };
        placeholderHeightRef.current = height;
      }
      setNearViewport(entry.isIntersecting);
    });
  }, [deferOffscreenRender, interacted, layout]);
  useLayoutEffect(() => {
    if (retainContent || suppressUnit) {
      elementRef.current?.style.removeProperty("height");
    }
  }, [retainContent, suppressUnit]);
  useEffect(() => {
    if (retainContent || suppressUnit) return;
    const resize = (next: OffscreenLayoutMetrics) => {
      const measured = measuredLayoutRef.current;
      if (!measured) return;
      const estimated = estimatePlaceholderHeight(measured, next);
      if (placeholderHeightRef.current === estimated) return;
      placeholderHeightRef.current = estimated;
      if (elementRef.current) elementRef.current.style.height = `${estimated}px`;
    };
    layout.placeholders.add(resize);
    return () => { layout.placeholders.delete(resize); };
  }, [retainContent, layout, suppressUnit]);
  const beginEdit = unit.type === "message" && unit.message.role === "user" ? editing?.begin : undefined;
  const blockMenu = unit.type === "message" && contextBlockKey !== undefined && !isEditing ? (
    <MessageBlockMenu
      mobileActions={mobileActions}
      message={unit.message}
      isTurnStreaming={isTurnStreaming}
      contextBlockKey={contextBlockKey}
      open={contextBlockMenuOpen}
      onOpenChange={(open) => actions.menu(contextBlockKey, open)}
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
          actions.point(contextBlockKey ?? null);
        }}
        data-thread-display-unit={unitKey}
        data-thread-editing={isEditing || undefined}
        data-user-prompt-id={userPromptId}
        data-search-hit-id={searchHitId}
        tabIndex={searchHitId ? -1 : undefined}
        data-message-context-block={contextBlockKey}
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
          actions.point(contextBlockKey ?? null);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "touch") return;
          actions.point(contextBlockKeyForTarget(event.relatedTarget) ?? null);
        }}
        onFocusCapture={() => {
          setInteracted(true);
          actions.focus(contextBlockKey ?? null);
        }}
        onBlurCapture={(event) => {
          actions.focus(contextBlockKeyForTarget(event.relatedTarget) ?? null);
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
        ) : (
          <div
            ref={searchHitContentRef}
            className={searchHitId ? "search-hit-content" : undefined}
            data-search-hit-fallback={searchHit?.kind === "fallback" ? "" : undefined}
          >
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
            {searchHit?.kind === "ink" ? <SearchHitInkLayer key={searchHitSequence ?? 0} ink={searchHit.ink} /> : null}
          </div>
        ) : null}
      </div>
    </>
  );
}, threadDisplayUnitPropsEqual);

function threadDisplayUnitPropsEqual(
  previous: ThreadDisplayUnitProps,
  next: ThreadDisplayUnitProps,
): boolean {
  const keys = Object.keys(previous) as (keyof ThreadDisplayUnitProps)[];
  return displayUnitsEqual(previous.unit, next.unit)
    && sameHistoryRowIdentity(previous.scrollAnchor, next.scrollAnchor)
    && keys.length === Object.keys(next).length
    && keys.every(key => key === "unit" || key === "scrollAnchor" || Object.is(previous[key], next[key]));
}

function contextBlockKeyForTarget(target: EventTarget | null): string | undefined {
  if (!(target instanceof Element)) return undefined;
  const owner = target.closest<HTMLElement>(
    "[data-message-context-block], [data-message-context-menu-block]",
  );
  return owner?.dataset.messageContextBlock ?? owner?.dataset.messageContextMenuBlock;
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

function currentActivity(units: DisplayUnit[], activeTurnId: string | null) {
  if (activeTurnId) {
    for (let i = units.length - 1; i >= 0; i--) {
      const unit = units[i];
      if (unit.type === "activity" && unit.messages.some(message => message.turnId === activeTurnId)) return i;
    }
  }
  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i];
    const turnId = displayUnitTurnId(unit);
    if (activeTurnId && turnId && turnId !== activeTurnId) break;
    if (unit.type === "message" && unit.message.role === "user") break;
    if (unit.type === "activity" && unit.messages.length) return i;
  }
  return -1;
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

function marginAfterPrevUnit(prev: DisplayUnit, current: DisplayUnit) {
  if (prev.type === "activity") {
    if (current.type === "activity") return "mt-3.5";
    if (current.message.kind === "turn_stopped") return "mt-1.5";
    return current.message.role === "assistant" ? "mt-2" : "mt-3.5";
  }
  const { role, kind, content, reasoning, reasoningStreaming } = prev.message;
  if (role === "assistant" && current.type === "activity") return "mt-3.5";
  const reasoningOnly = role === "assistant" && !content.trim() && (reasoning || reasoningStreaming);
  return kind === "trace" || reasoningOnly ? "mt-2" : "mt-5";
}

function classifyMessageBlocks(units: DisplayUnit[], isStreaming: boolean, activeTurnId: string | null) {
  const result = { activeAnswers: new Set<number>(), suppressedUnitIndices: new Set<number>() };
  let latest = -1;
  let firstMatching = -1;
  units.forEach((unit, i) => {
    if (unit.type === "activity") {
      if (!unit.messages.length) result.suppressedUnitIndices.add(i);
    } else if (isStreaming && acceptedPrompt(unit.message)) {
      latest = i;
      if (firstMatching < 0 && activeTurnId && unit.message.turnId === activeTurnId) firstMatching = i;
    }
  });
  const currentTurnStartIndex = firstMatching < 0 ? latest : firstMatching;
  let lastCompactionIndex: number | undefined;
  let groupStart = 0;
  let groupActive = false;
  let groupTurnId: string | undefined;

  const flushGroup = (end: number) => {
    if (!groupActive) return;
    for (let i = groupStart; i < end; i++) {
      const unit = units[i];
      if (unit.type === "message" && unit.message.role === "assistant") result.activeAnswers.add(i);
    }
    groupActive = false;
  };

  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    if (unit.type === "message" && unit.message.kind === "compaction") {
      if (lastCompactionIndex !== undefined) result.suppressedUnitIndices.add(lastCompactionIndex);
      lastCompactionIndex = index;
    }
    if (!isStreaming) continue;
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
    groupActive ||= activeTurnId && turnId ? turnId === activeTurnId : index > currentTurnStartIndex;
  }
  flushGroup(units.length);
  return result;
}

function displayUnitTurnId(unit: DisplayUnit): string | undefined {
  return unit.type === "activity"
    ? unit.messages.find((message) => message.turnId)?.turnId
    : unit.message.turnId;
}

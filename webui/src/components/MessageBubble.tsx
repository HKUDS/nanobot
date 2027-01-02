import {
  memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode,
} from "react";
import { m } from "motion/react";
import {
  ChevronDown, ChevronRight, CircleAlert, EditIcon, ForkArrow, Quote, ScheduledAutomationIcon, TriggerIcon, Wrench,
} from "@/icons";
import { useTranslation } from "react-i18next";
import { DisclosureContent } from "@/components/ui/disclosure";
import { LoadingRing } from "@/components/ui/loading-ring";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import { BlurMorph, MorphCopyIcon, ShakeBox, useMotionAllowed } from "@/components/ui/motion-primitives";
import { AttachmentTile } from "@/components/AttachmentTile";
import { CodeBlock } from "@/components/CodeBlock";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { FallbackResponseSources, MessageDetailsButton } from "@/components/ResponseSourceBadge";
import { ImageGallery } from "@/components/ImageGallery";
import { InlineImageProvider, useInlineImages } from "@/components/InlineImageContext";
import { InlineReference } from "@/components/InlineTokenHighlight";
import { MarkdownText } from "@/components/MarkdownText";
import { PendingEdgeOverlay, usePendingEdgeState, type PendingEdgeState } from "@/components/PendingEdgeOverlay";
import { SlashCommandText } from "@/components/SlashCommandText";
import { DiffViewportContext } from "@/components/thread/activity/DiffViewportContext";
import { ReasoningRow } from "@/components/thread/activity/ReasoningRow";
import { StreamingLabelSheen } from "@/components/ui/streaming-label-sheen";
import { ThreadDivider } from "@/components/thread/ThreadDivider";
import { ContextCompactionNotice } from "@/components/thread/ContextCompactionNotice";
import { UserMessageText } from "@/components/UserMessageText";
import { isAnswerClosed } from "@/lib/activity-timeline";
import { linkMessageAttachments, type LinkedAttachment } from "@/lib/inline-attachments";
import { HoverHint } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { fmtDateTime, formatMessageEndTime, formatMessageHoverTime } from "@/lib/format-time";
import { toMediaAttachment } from "@/lib/media";
import { matchingSlashCommand } from "@/lib/slash-command";
import { parseQuotedUserMessage } from "@/lib/user-message-quote";
import type {
  CliAppInfo, McpPresetInfo, SlashCommand, UICliAppAttachment, UIMcpPresetAttachment,
  UIMediaAttachment, UIMessage, MessageDeliveryErrorKind,
} from "@/lib/types";

interface MessageBubbleProps {
  message: UIMessage;
  searchHitSequence?: number;
  temporary?: boolean;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  slashCommands?: SlashCommand[];
  onOpenFilePreview?: (path: string) => void;
  contextMenu?: ReactNode;
  editor?: { input: ReactNode; actions: ReactNode };
}

const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const ACTION = cn(
  "inline-flex h-[var(--message-block-control-size)] w-[var(--message-block-action-width)] items-center justify-center",
  "rounded-control text-muted-foreground hover:text-foreground", FOCUS_RING,
);

export function MessageCopyButton({ message, className }: { message: UIMessage; className?: string }) {
  const { t } = useTranslation();
  const { copied, copy } = useCopyFeedback(message.content);
  if (!message.content.trim()) return null;
  const label = copied ? t("message.copiedReply") : t("message.copyReply");
  return (
    <HoverHint content={label}>
      <button type="button" data-message-block-copy-action onClick={copy} aria-label={label} className={cn(
        ACTION, "icon-action relative transition-[color,transform] duration-150 motion-safe:active:scale-90 motion-reduce:transform-none",
        className,
      )}>
        <MorphCopyIcon copied={copied} className="h-3.5 w-3.5" />
      </button>
    </HoverHint>
  );
}

interface MessageBlockMenuActionsProps {
  message: UIMessage;
  isTurnStreaming?: boolean;
  onForkFromHere?: () => void;
  onEdit?: () => void;
  editDisabledReason?: string | null;
  sheet?: boolean;
}

export function MessageBlockMenuActions({
  message, isTurnStreaming, onForkFromHere, onEdit, editDisabledReason, sheet = false,
}: MessageBlockMenuActionsProps) {
  const { t } = useTranslation();
  const assistant = message.role === "assistant";
  const hasText = !!message.content.trim();
  const showFork = assistant && !message.isStreaming && !isTurnStreaming && hasText && onForkFromHere !== undefined;
  const editLabel = t("message.editMessage");
  const forkLabel = t("message.forkFromHere");
  const disabledHint = !sheet && editDisabledReason;
  const actionClass = cn(ACTION, sheet && "w-full justify-start gap-2 px-2 text-sm");
  const sources = assistant && (
    <FallbackResponseSources sources={message.responseSources} showLabel={sheet}
      className={sheet ? "min-h-[var(--message-block-control-size)] gap-1" : "shrink-0 flex-nowrap gap-0"}
      badgeClassName={cn(
        "h-[var(--message-block-control-size)] min-h-[var(--message-block-control-size)]",
        sheet ? "w-full" : "w-[var(--message-block-action-width)]",
      )} />
  );
  return (
    <div className={sheet ? "flex w-full flex-col gap-1" : "flex min-w-0 flex-col items-start"}>
      <div
        data-message-side-controls={!sheet || undefined}
        className={sheet ? "flex flex-col items-stretch gap-1" : "message-side-controls flex max-w-full items-center"}
      >
        {!sheet && hasText && <MessageCopyButton message={message} className="shrink-0" />}
        {!sheet && !isTurnStreaming && sources}
        {onEdit && (
          <HoverHint enabled={!sheet} content={editDisabledReason || editLabel}>
            <span className={cn(sheet ? "w-full" : "inline-flex rounded-control", disabledHint && FOCUS_RING)}
              tabIndex={disabledHint ? 0 : undefined} aria-label={disabledHint ? `${editLabel}: ${disabledHint}` : undefined}>
              <button type="button" data-message-block-edit-action onClick={onEdit}
                disabled={!!editDisabledReason} aria-label={editLabel} className={cn(
                  actionClass, "icon-action relative disabled:cursor-not-allowed disabled:opacity-50",
                  sheet && "hover:bg-muted/70 disabled:hover:bg-transparent",
                )}>
                <EditIcon className="h-3.5 w-3.5" aria-hidden />
                {sheet && editLabel}
              </button>
              {sheet && editDisabledReason && (
                <span className="block px-2 pb-2 text-start text-xs text-muted-foreground">{editDisabledReason}</span>
              )}
            </span>
          </HoverHint>
        )}
        {showFork && (
          <HoverHint content={forkLabel}>
            <button type="button" onClick={onForkFromHere} aria-label={forkLabel} className={actionClass}>
              <ForkArrow className="h-3.5 w-3.5" />
              {sheet && forkLabel}
            </button>
          </HoverHint>
        )}
      </div>
      {sheet && sources}
      {!isTurnStreaming && <MessageMetadata message={message} sheet={sheet} />}
    </div>
  );
}

export function MessageInlineTime({ message, className }: { message: UIMessage; className?: string }) {
  const { role, completedAt, createdAt } = message;
  const completed = role === "assistant" && completedAt !== undefined && Number.isFinite(completedAt);
  const timestamp = completed ? completedAt : createdAt;
  const label = Number.isFinite(timestamp) ? formatMessageHoverTime(timestamp) : "";
  if (!label) return null;
  return (
    <time
      data-message-timestamp
      data-message-mobile-time
      data-message-hover-time
      data-message-created-at={role === "user" || undefined}
      data-assistant-completed-at={completed || undefined}
      dateTime={new Date(timestamp).toISOString()}
      className={cn("select-none text-ui-label leading-4 tabular-nums text-muted-foreground/75", className)}
    >
      {label}
    </time>
  );
}

function MessageMetadata({ message, sheet }: { message: UIMessage; sheet: boolean }) {
  const { t } = useTranslation();
  const { role, source, completedAt, createdAt } = message;
  const assistant = role === "assistant";
  const completed = assistant && completedAt !== undefined && Number.isFinite(completedAt);
  const timestamp = completed ? completedAt : createdAt;
  const label = Number.isFinite(timestamp) && (sheet ? formatMessageEndTime(timestamp) : formatMessageHoverTime(timestamp));
  const kind = assistant && source?.kind;
  const automation = kind === "cron" || kind === "local_trigger" || kind === "trigger";
  if (!label && !automation) return null;

  const time = label && (
    <time data-message-timestamp data-message-hover-time={!sheet || undefined}
      data-message-created-at={role === "user" || undefined} data-assistant-completed-at={completed || undefined}
      dateTime={new Date(timestamp).toISOString()} tabIndex={sheet ? undefined : 0}
      className={cn("tabular-nums", sheet ? "flex min-h-[var(--message-block-control-size)] items-center" : ["shrink-0 rounded-mark", FOCUS_RING])}>
      {label}
    </time>
  );
  const Icon = kind === "cron" ? ScheduledAutomationIcon : TriggerIcon;
  const name = automation ? source?.label?.trim() || t("message.automationSourceFallback") : "";
  return (
    <div data-message-block-metadata className={cn("text-muted-foreground", sheet
      ? "mt-0.5 w-full border-t border-border/45 px-2 pt-1 text-xs leading-4"
      : "flex max-w-full items-center gap-0.5 ps-[calc((var(--message-block-action-width)-0.875rem)/2)] text-ui-label leading-4")}>
      {time && !sheet ? <HoverHint content={fmtDateTime(timestamp)}>{time}</HoverHint> : time}
      {automation && (sheet ? (
        <span data-automation-trigger className="flex min-h-[var(--message-block-control-size)] items-center gap-2 break-words">
          <Icon className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-words">{name}</span>
        </span>
      ) : (
        <HoverHint content={name}>
          <span data-automation-trigger tabIndex={0} role="img" aria-label={name} className={cn(
            "inline-flex h-3.5 w-3.5 shrink-0 -translate-y-[0.5px] items-center justify-center rounded-mark",
            "text-muted-foreground transition-colors hover:text-foreground", FOCUS_RING,
          )}>
            <Icon className="h-3 w-3" />
          </span>
        </HoverHint>
      ))}
    </div>
  );
}

const DELIVERY_ERROR_KEYS = {
  message_too_big: "messageTooBig",
  workspace_scope_rejected: "workspaceScopeRejected",
  turn_rejected: "turnRejected",
} as const satisfies Record<MessageDeliveryErrorKind, string>;

function UserDeliveryFailure({ message }: { message: UIMessage }) {
  const { t } = useTranslation();
  if (message.deliveryErrorDetail === "temporary_chat_command_rejected") {
    return <span role="alert" className="text-[12px] text-destructive">{t("errors.turnRejected.temporaryCommand")}</span>;
  }
  const label = t("message.delivery.failed");
  const kind = message.deliveryErrorKind ?? "turn_rejected";
  const key = DELIVERY_ERROR_KEYS[kind];
  const title = key ? t(`errors.${key}.title`) : kind;
  const body = key ? t(`errors.${key}.body`) : "";
  const details = <>
    <p className="font-medium text-popover-foreground">{title}</p>
    <p className="mt-1 leading-relaxed text-muted-foreground">{body}</p>
  </>;
  return <>
    <MessageDetailsButton label={`${label}: ${title}`} title={title} details={details} align="end"
      hintClassName="max-w-72 px-3 py-2.5 text-start" panelClassName="max-w-72 py-2.5 text-start"
      className={cn(
        "gap-1 rounded-sm text-[12px] leading-none text-destructive/80 transition-colors hover:text-destructive",
        "dark:text-red-400/80 dark:hover:text-red-400",
      )}>
      <CircleAlert className="h-3.5 w-3.5" aria-hidden />
      {label}
    </MessageDetailsButton>
    <span role="alert" aria-live="assertive" className="sr-only">{title}. {body}</span>
  </>;
}

export const MessageBubble = memo(function MessageBubble(props: MessageBubbleProps) {
  const { message } = props;
  const { t } = useTranslation();
  if (message.kind === "turn_stopped") {
    return <ThreadDivider role={message.announceStop ? "status" : undefined}>{t("thread.responseStopped")}</ThreadDivider>;
  }
  if (message.kind === "compaction" && message.compaction) return <ContextCompactionNotice compaction={message.compaction} />;
  if (message.kind === "trace") return <TraceGroup message={message} />;
  return message.role === "user" ? <UserMessage {...props} /> : <AssistantMessageBody {...props} />;
});

const EMPTY: never[] = [];

function UserMessage({
  message, temporary = false, cliApps = EMPTY, mcpPresets = EMPTY, slashCommands = EMPTY,
  onOpenFilePreview, contextMenu, editor, searchHitSequence,
}: MessageBubbleProps) {
  const { t } = useTranslation();
  const mediaId = useId();
  const { id, content, deliveryStatus, processingStatus } = message;
  const sending = deliveryStatus === "sending";
  const failed = deliveryStatus === "failed";
  const [launchedLive] = useState(sending);
  const animate = useMotionAllowed() && launchedLive;
  const { edgeState, completeSeal } = usePendingEdgeState(id, processingStatus, temporary, deliveryStatus);
  const edge = { edgeState, onSealEnd: completeSeal };
  const mentions = useMemo(() => ({
    cliApps: mergeMentions(cliApps, message.cliApps, cliMention),
    mcpPresets: mergeMentions(mcpPresets, message.mcpPresets, mcpMention),
  }), [cliApps, mcpPresets, message.cliApps, message.mcpPresets]);

  if (message.sessionMessage) {
    const { session } = message.sessionMessage;
    return (
      <div data-session-message className="group relative me-auto w-fit min-w-0 max-w-[min(85%,36rem)] text-reading">
        <div className="mb-1.5 flex items-center px-4 text-[12px] text-muted-foreground">
          <SessionHandleLabel id={session.id}>{`@${session.name}`}</SessionHandleLabel>
        </div>
        <UserTextBubble messageId={id} contentKey={content} searchHitSequence={searchHitSequence}
          controls={contextMenu} bodyClassName="bg-secondary/70">
          <div data-assistant-selectable="true" className="min-w-0">
            <MarkdownText preserveStreamingLayout onOpenFilePreview={onOpenFilePreview}>{content}</MarkdownText>
          </div>
        </UserTextBubble>
      </div>
    );
  }

  const { content: text, quotedContext } = parseQuotedUserMessage(content);
  const slash = matchingSlashCommand(text, slashCommands);
  const bang = /^(\s*)!/.exec(text);
  const body = slash ? text.slice(slash.command.length) : text;
  const { media, ranges } = linkMessageAttachments(body,
    message.media?.length ? message.media : (message.images ?? []).map(image => ({ ...image, kind: "image" })), mediaId);
  const showText = !!editor || !!text.trim();
  const status = sending ? t("message.delivery.sending")
    : !failed && !temporary && processingStatus === "pending" ? t("message.delivery.waiting") : null;
  const controls = <>
    {contextMenu}
    {sending && (
      <span aria-hidden="true" data-sending-indicator className="user-message-sending-indicator pointer-events-none text-muted-foreground/65">
        <LoadingRing className="size-3.5" strokeWidth="2.4" />
      </span>
    )}
  </>;
  const children = <>
    {!showText && controls}
    {message.images?.length
      ? <ImageGallery images={media} align="right" size="compact" {...edge} />
      : media.length > 0 && <MessageMedia media={media} align="right" pending={sending} {...edge} />}
    {quotedContext && (
      <blockquote data-theme-surface data-theme-ink aria-label={t("thread.composer.quotedContext")} className={cn(
        "ms-auto flex w-fit max-w-full min-w-0 items-start gap-2 rounded-floating",
        "border border-border/60 bg-muted/35 px-3 py-2 text-start text-muted-foreground",
      )}>
        <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <p className="min-w-0 line-clamp-3 whitespace-pre-wrap text-reading-small [overflow-wrap:anywhere]">{quotedContext}</p>
      </blockquote>
    )}
    {showText && (
      <UserTextBubble messageId={id} contentKey={text} searchHitSequence={searchHitSequence} textEditor={editor?.input} temporary={temporary}
        controls={controls} {...edge} bodyClassName={cn(
          "ms-auto w-fit text-start text-reading whitespace-pre-wrap [overflow-wrap:anywhere]",
          temporary ? "border border-dashed border-muted-foreground/40 bg-transparent" : "user-message-surface bg-secondary/70",
          edgeState === "pending" && "user-message-surface-dashed",
        )}>
        {bang ? <>
          {bang[1]}<InlineReference prefix="!" testId="message-shell-prefix" />{text.slice(bang[0].length)}
        </> : <>
          {slash && <SlashCommandText command={slash.command} />}
          <UserMessageText text={body} attachments={ranges} sessionMentions={message.sessionMentions} {...mentions} />
        </>}
      </UserTextBubble>
    )}
    {editor?.actions}
    {status && <span role="status" className="sr-only">{status}</span>}
    {failed && (
      <ShakeBox trigger={failed} className="flex min-h-6 items-center justify-end gap-1.5 text-muted-foreground">
        <UserDeliveryFailure message={message} />
      </ShakeBox>
    )}
  </>;
  const className = cn(
    "group relative ms-auto flex w-fit max-w-[min(85%,36rem)] flex-col items-end gap-1.5",
    animate && "origin-bottom-right rtl:origin-bottom-left",
  );
  if (!animate) return <div className={className}>{children}</div>;
  return (
    <m.div className={className} initial={{ y: 6, scale: 0.985 }} animate={{ y: 0, scale: 1 }}
      transition={{ duration: 0.14, ease: MOTION_EASE }}>
      {children}
    </m.div>
  );
}

function AssistantMessageBody({ message, contextMenu, onOpenFilePreview }: MessageBubbleProps) {
  const { t } = useTranslation();
  const { content, media, isStreaming: streaming = false } = message;
  const empty = !content.trim();
  const reasoning = message.role === "assistant" ? message.reasoning ?? "" : "";
  const reasoningStreaming = message.role === "assistant" && !!message.reasoningStreaming;
  const hasReasoning = !!reasoning || reasoningStreaming;
  const sawStream = useRef(streaming);
  const [announceReady, setAnnounceReady] = useState(false);
  useEffect(() => {
    if (!streaming && (empty || !sawStream.current)) return;
    sawStream.current = streaming;
    setAnnounceReady(!streaming);
  }, [empty, streaming]);

  return (
    <div data-assistant-message aria-busy={streaming || undefined} className="group/assistant relative w-full text-reading">
      {contextMenu}
      {hasReasoning && (
        <ReasoningRow text={reasoning} streaming={reasoningStreaming}
          className={cn("motion-safe:animate-in fade-in-0 slide-in-from-top-1 duration-200", !empty && "mb-2")} />
      )}
      {empty && streaming ? !hasReasoning && (
        <span aria-label={t("message.assistantTyping")}
          className="inline-flex min-h-7 items-center py-1 text-[13px] motion-safe:animate-in fade-in-0 duration-200">
          <StreamingLabelSheen active>
            {t("message.reasoningStreaming", { defaultValue: "Thinking…" })}
          </StreamingLabelSheen>
        </span>
      ) : (
        <InlineImageProvider>
          <div data-assistant-selectable={isAnswerClosed(message) ? "true" : undefined}>
            {message.renderAs === "text" ? (
              <CodeBlock language="text" code={content} highlight={false} ansi={false}
                streamingBlur={streaming} streamingPaced={streaming} />
            ) : (
              <MarkdownText streaming={streaming} preserveStreamingLayout onOpenFilePreview={onOpenFilePreview}>
                {content}
              </MarkdownText>
            )}
          </div>
          {!!media?.length && <MessageMedia media={media} align="left" />}
        </InlineImageProvider>
      )}
      {announceReady && (
        <span role="status" aria-live="polite" className="sr-only">{t("message.assistantAnswerReady")}</span>
      )}
    </div>
  );
}

interface EdgeProps {
  edgeState?: PendingEdgeState;
  onSealEnd?: () => void;
}

const MIN_COLLAPSE_THRESHOLD = 200;
const COLLAPSE_SCROLL_INSET = 48;

function UserTextBubble({
  messageId, contentKey, searchHitSequence, textEditor, temporary, controls, bodyClassName, edgeState = "solid", onSealEnd, children,
}: EdgeProps & {
  messageId: string;
  searchHitSequence?: number;
  contentKey: string;
  textEditor?: ReactNode;
  temporary?: boolean;
  controls?: ReactNode;
  bodyClassName: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const viewport = useContext(DiffViewportContext);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const contentId = useId();
  const [layout, setLayout] = useState<{ open: number; closed: number } | null>(null);
  const [expandedForId, setExpandedForId] = useState<string | null>(null);
  const expanded = expandedForId === messageId;
  const editing = textEditor != null;
  const collapsible = !editing && layout !== null;
  const collapsed = collapsible && !expanded;

  useLayoutEffect(() => {
    if (!bubbleRef.current || editing) return;
    if (searchHitSequence !== undefined) setExpandedForId(messageId);
    const scroller = viewport?.scroller.current;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    let watching = false;

    function measure() {
      const bubble = bubbleRef.current;
      if (!bubble) return;
      const viewportHeight = scroller?.clientHeight || window.innerHeight;
      if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return;
      const style = getComputedStyle(bubble);
      const top = parseFloat(style.paddingTop) || 0;
      const open = contentRef.current?.scrollHeight ?? bubble.scrollHeight - top - (parseFloat(style.paddingBottom) || 0);
      if (open <= 0) return;

      // A collapsed surface has extra bottom padding for the tab. Measure its natural height without it.
      const padding = top * 2;
      const height = open + padding;
      const watch = height > MIN_COLLAPSE_THRESHOLD;
      if (watch !== watching) {
        watching = watch;
        if (watch) {
          if (scroller) observer?.observe(scroller);
          window.addEventListener("resize", measure);
        } else {
          if (scroller) observer?.unobserve(scroller);
          window.removeEventListener("resize", measure);
        }
      }
      if (!watch || height <= Math.round(viewportHeight * 0.5)) return setLayout(null);
      const target = Math.max(160, Math.round(viewportHeight * 0.38));
      const closed = Math.min(open, Math.max(96, target - padding));
      setLayout(prev => prev?.open === open && prev.closed === closed ? prev : { open, closed });
    }

    measure();
    observer?.observe(contentRef.current ?? bubbleRef.current);
    return () => {
      observer?.disconnect();
      if (watching) window.removeEventListener("resize", measure);
    };
  }, [contentKey, editing, collapsible, messageId, searchHitSequence, viewport]);

  function toggle() {
    const bubble = bubbleRef.current;
    if (expanded && bubble) {
      const scroller = viewport?.scroller.current;
      const top = bubble.getBoundingClientRect().top;
      if (scroller) {
        const delta = top - scroller.getBoundingClientRect().top - COLLAPSE_SCROLL_INSET;
        if (delta < 0) scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta), behavior: "auto" });
      } else if (top < 16) {
        bubble.scrollIntoView({ block: "nearest" });
      }
    }
    setExpandedForId(expanded ? null : messageId);
  }

  const state = collapsed ? "closed" : "open";
  return (
    <div data-user-text-bubble data-user-message-collapsible={collapsible || undefined}
      data-user-message-collapsed={collapsed || undefined} className="relative max-w-full min-w-0 rounded-floating">
      {controls}
      <div ref={bubbleRef} id={collapsible ? contentId : undefined} data-user-message-body data-theme-surface
        data-editing={editing || undefined} data-temporary-message={temporary || undefined}
        data-pending-edge={edgeState !== "solid" ? edgeState : undefined}
        className={cn("relative z-[2] max-w-full min-w-0 rounded-floating px-4 py-2", bodyClassName,
          collapsible && "user-message-collapsible")}>
        <PendingEdgeOverlay state={edgeState} onSealEnd={onSealEnd} />
        {collapsible ? (
          <div data-user-message-clip data-state={state} style={{ height: layout[state] }}
            className={cn("block overflow-hidden", collapsed && "user-message-collapsible-masked")}>
            <div ref={contentRef}>{children}</div>
          </div>
        ) : textEditor ?? children}
      </div>
      {collapsible && (
        <button type="button" data-thread-disclosure="" data-user-message-toggle data-temporary={temporary || undefined}
          aria-expanded={expanded} aria-controls={contentId} onClick={toggle} className={cn(
            "user-message-toggle touch-target group/stack relative z-[1] flex w-full flex-col items-center",
            "cursor-pointer select-none focus-visible:outline-none",
          )}>
          <span data-user-message-stack data-state={collapsed ? "visible" : "hidden"} data-temporary={temporary || undefined}
            aria-hidden="true" className="user-message-stack flex w-full flex-col">
            <span className="user-message-stack-sheet user-message-stack-sheet-first" />
            <span className="user-message-stack-sheet user-message-stack-sheet-second" />
          </span>
          <span data-user-message-pull-tab className="user-message-pull-tab inline-flex items-center justify-center text-ui-label">
            <span className="user-message-pull-label-wrap">
              <span className="user-message-pull-label">
                <BlurMorph contentKey={collapsed ? "expand" : "collapse"}>
                  {collapsed ? t("message.expandUserMessage") : t("message.collapseUserMessage")}
                </BlurMorph>
              </span>
            </span>
            <ChevronDown strokeWidth={2} aria-hidden className={cn(
              "user-message-toggle-chevron h-3 w-3 shrink-0 transition-transform duration-200 motion-reduce:transition-none",
              expanded && "rotate-180",
            )} />
          </span>
        </button>
      )}
    </div>
  );
}

function mergeMentions<T extends CliAppInfo | McpPresetInfo, A extends UICliAppAttachment | UIMcpPresetAttachment>(
  catalog: T[], attachments: A[] | undefined, merge: (attachment: A, existing?: T) => T,
): T[] {
  if (!attachments?.length) return catalog;
  const byName = new Map(catalog.map(item => [item.name.toLowerCase(), item]));
  for (const attachment of attachments) {
    const name = attachment.name?.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    byName.set(key, merge({ ...attachment, name }, byName.get(key)));
  }
  return Array.from(byName.values());
}

function savedListing(item: UICliAppAttachment | UIMcpPresetAttachment, existing?: CliAppInfo | McpPresetInfo) {
  return {
    name: item.name,
    display_name: item.display_name || existing?.display_name || item.name,
    logo_url: item.logo_url ?? existing?.logo_url ?? null,
    brand_color: item.brand_color ?? existing?.brand_color ?? null,
    description: existing?.description || "",
    requires: existing?.requires || "",
    install_supported: existing?.install_supported ?? true,
    installed: true,
    available: existing?.available ?? true,
  };
}

function cliMention(item: UICliAppAttachment, existing?: CliAppInfo): CliAppInfo {
  return {
    ...savedListing(item, existing),
    category: item.category || existing?.category || "cli",
    source: existing?.source || "attached",
    entry_point: item.entry_point || existing?.entry_point || "",
    status: existing?.status || "installed",
    skill_installed: existing?.skill_installed ?? true,
  };
}

function mcpMention(item: UIMcpPresetAttachment, existing?: McpPresetInfo): McpPresetInfo {
  return {
    ...savedListing(item, existing),
    category: item.category || existing?.category || "mcp",
    docs_url: existing?.docs_url || "",
    transport: item.transport || existing?.transport || "mcp",
    note: existing?.note || "",
    configured: item.configured ?? existing?.configured ?? true,
    status: item.status || existing?.status || "configured",
    required_fields: existing?.required_fields || [],
    connection_summary: existing?.connection_summary || "",
  };
}

function MessageMedia({ media, align, pending = false, edgeState = "solid", onSealEnd }: EdgeProps & {
  media: LinkedAttachment[];
  align: "left" | "right";
  pending?: boolean;
}) {
  const inlineImages = useInlineImages();
  const seen = new Set<string>();
  const groups: Record<UIMediaAttachment["kind"], LinkedAttachment[]> = { image: [], video: [], file: [] };
  for (const item of media) {
    const normalized = { ...toMediaAttachment(item), referenceId: item.referenceId };
    if (normalized.kind === "image" && normalized.url) {
      if (!item.referenceId && (inlineImages.has(normalized.url) || seen.has(normalized.url))) continue;
      seen.add(normalized.url);
    }
    groups[normalized.kind].push(normalized);
  }
  const { image: images, video: videos, file: files } = groups;
  const first = images[0] ?? videos[0] ?? files[0];
  if (!first) return null;
  const tile = (item: LinkedAttachment, i: number) => (
    <AttachmentTile key={`${item.kind}-${i}`} attachment={item} pending={pending} edgeState={edgeState}
      onSealEnd={item === first ? onSealEnd : undefined} className={item.kind === "video" ? "my-0" : undefined} />
  );
  const right = align === "right";
  return (
    <div className={cn("mt-2 flex min-w-0 max-w-full flex-col gap-2", right ? "items-end" : "items-start")}>
      {images.length > 0 && (
        <ImageGallery images={images} align={align} size={right ? "compact" : "large"} edgeState={edgeState} onSealEnd={onSealEnd} />
      )}
      {videos.map(tile)}
      {files.length > 0 && (
        <div className={cn("flex w-full min-w-0 flex-wrap items-start gap-2", right && "justify-end")}>
          {files.map(tile)}
        </div>
      )}
    </div>
  );
}

function TraceGroup({ message }: { message: UIMessage }) {
  const { t } = useTranslation();
  const lines = message.traces ?? [message.content];
  const [state, setState] = useState<"closed" | "open" | "closing">("closed");
  const open = state === "open";
  const releaseContent = useCallback(() => setState(value => value === "closing" ? "closed" : value), []);
  const contentId = useId();
  return (
    <div className="w-full">
      <button type="button" aria-expanded={open} aria-controls={contentId}
        onClick={() => setState(value => value === "open" ? "closing" : "open")} className={cn(
          "group flex w-full items-center gap-2 rounded-md px-2 py-1.5",
          "text-xs text-muted-foreground transition-colors hover:bg-muted/45",
        )}>
        <Wrench className="h-3.5 w-3.5" aria-hidden />
        <span className="font-medium">
          {lines.length === 1 ? t("message.toolSingle") : t("message.toolMany", { count: lines.length })}
        </span>
        <ChevronRight aria-hidden className={cn(
          "ms-auto h-3.5 w-3.5 transition-transform duration-150 motion-reduce:transition-none",
          open ? "rotate-90" : "rtl:rotate-180",
        )} />
      </button>
      <DisclosureContent id={contentId} open={open} onExitComplete={releaseContent}>
        {state !== "closed" && (
          <ul className="mt-1 space-y-0.5 border-s border-muted-foreground/20 ps-3">
            {lines.map((line, i) => (
              <li key={i} className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-muted-foreground/90">
                {line}
              </li>
            ))}
          </ul>
        )}
      </DisclosureContent>
    </div>
  );
}

import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { m } from "motion/react";
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  EditIcon,
  ForkArrow,
  Quote,
  ScheduledAutomationIcon,
  TriggerIcon,
  Wrench,
} from "@/icons";
import { useTranslation } from "react-i18next";
import { DisclosureContent } from "@/components/ui/disclosure";
import { LoadingRing } from "@/components/ui/loading-ring";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import { BlurMorph, MorphCopyIcon, ShakeBox, useMotionAllowed } from "@/components/ui/motion-primitives";

import { AttachmentTile } from "@/components/AttachmentTile";
import { CodeBlock } from "@/components/CodeBlock";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { FallbackResponseSources } from "@/components/ResponseSourceBadge";
import { ImageGallery } from "@/components/ImageGallery";
import { InlineImageProvider, useInlineImages } from "@/components/InlineImageContext";
import { INLINE_REFERENCE_HIGHLIGHT_COLOR, InlineTokenHighlight } from "@/components/InlineTokenHighlight";
import { MarkdownText } from "@/components/MarkdownText";
import { PendingEdgeOverlay, usePendingEdgeState, type PendingEdgeState } from "@/components/PendingEdgeOverlay";
import { SlashCommandText } from "@/components/SlashCommandText";
import { DiffViewportContext } from "@/components/thread/activity/DiffViewportContext";
import { ReasoningRow } from "@/components/thread/activity/ReasoningRow";
import { StreamingLabelSheen } from "@/components/ui/streaming-label-sheen";
import { ThreadDivider } from "@/components/thread/ThreadDivider";
import { ContextCompactionNotice } from "@/components/thread/ContextCompactionNotice";
import { InlineSubagentStatusRow } from "@/components/thread/InlineSubagentStatus";
import { UserMessageText } from "@/components/UserMessageText";
import { isAnswerClosed } from "@/lib/activity-timeline";
import { linkMessageAttachments, type LinkedAttachment } from "@/lib/inline-attachments";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HoverHint } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import { fmtDateTime, formatMessageEndTime, formatMessageHoverTime } from "@/lib/format-time";
import { toMediaAttachment } from "@/lib/media";
import { matchingSlashCommand } from "@/lib/slash-command";
import { parseQuotedUserMessage } from "@/lib/user-message-quote";
import type {
  CliAppInfo,
  McpPresetInfo,
  SlashCommand,
  UICliAppAttachment,
  UIMcpPresetAttachment,
  UIMediaAttachment,
  UIMessage,
  MessageDeliveryErrorKind,
} from "@/lib/types";

interface MessageBubbleProps {
  message: UIMessage;
  temporary?: boolean;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  slashCommands?: SlashCommand[];
  onOpenFilePreview?: (path: string) => void;
  contextMenu?: ReactNode;
  editor?: { input: ReactNode; actions: ReactNode };
}

function ForkArrowIcon({ className }: { className?: string }) {
  return <ForkArrow className={className} />;
}

function resolveMessageDisplayContent(message: UIMessage, t: (key: string) => string): string {
  if (message.role === "assistant" && message.backgroundHandoffTaskId) {
    return t("thread.subagents.movedToBackground");
  }
  return message.content;
}

function useMessageCopy(content: string) {
  const { t } = useTranslation();
  const { copied, copy: onCopy } = useCopyFeedback(content);
  const label = copied ? t("message.copiedReply") : t("message.copyReply");
  return { copied, label, onCopy };
}

export function MessageCopyButton({ message, className }: { message: UIMessage; className?: string }) {
  const { t } = useTranslation();
  const content = resolveMessageDisplayContent(message, t);
  const { copied, label, onCopy } = useMessageCopy(content);
  if (!content.trim()) return null;
  return <HoverHint content={label} side="top" align="center"><button type="button" data-message-block-copy-action
    onClick={onCopy} aria-label={label}
    className={cn(
      "icon-action relative inline-flex h-[var(--message-block-control-size)] w-[var(--message-block-action-width)] items-center justify-center rounded-control",
      "text-muted-foreground transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-90",
      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transform-none",
      className,
    )}>
    <MorphCopyIcon copied={copied} className="h-3.5 w-3.5" />
  </button></HoverHint>;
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
  message,
  isTurnStreaming = false,
  onForkFromHere,
  onEdit,
  editDisabledReason,
  sheet = false,
}: MessageBlockMenuActionsProps) {
  const { t } = useTranslation();
  const content = resolveMessageDisplayContent(message, t);
  const hasText = content.trim().length > 0;
  const showFork = message.role === "assistant"
    && !message.isStreaming
    && !isTurnStreaming
    && hasText
    && onForkFromHere !== undefined;
  const timestamp = message.role === "assistant"
    && typeof message.completedAt === "number"
    && Number.isFinite(message.completedAt)
    ? message.completedAt
    : message.createdAt;
  const timestampLabel = typeof timestamp === "number" && Number.isFinite(timestamp)
    ? (sheet ? formatMessageEndTime(timestamp) : formatMessageHoverTime(timestamp))
    : "";
  const automationKind = message.role === "assistant"
    && (message.source?.kind === "cron" || message.source?.kind === "local_trigger" || message.source?.kind === "trigger")
    ? message.source.kind
    : null;
  const automationSourceLabel = automationKind
    ? message.source?.label?.trim() || t("message.automationSourceFallback")
    : "";
  const AutomationIcon = automationKind === "cron" ? ScheduledAutomationIcon : TriggerIcon;

  const fallbackSources = (
    <FallbackResponseSources
      sources={message.role === "assistant" ? message.responseSources : undefined}
      showLabel={sheet}
      className={cn(sheet ? "min-h-[var(--message-block-control-size)] gap-1" : "shrink-0 flex-nowrap gap-0")}
      badgeClassName={cn(
        "h-[var(--message-block-control-size)] min-h-[var(--message-block-control-size)]",
        sheet
          ? "w-full"
          : "w-[var(--message-block-action-width)]",
      )}
    />
  );
  const time = timestampLabel && (
    <time data-message-timestamp data-message-hover-time={!sheet || undefined}
      data-message-created-at={message.role === "user" || undefined}
      data-assistant-completed-at={message.role === "assistant" && timestamp === message.completedAt || undefined}
      dateTime={new Date(timestamp).toISOString()} tabIndex={sheet ? undefined : 0}
      className={cn("tabular-nums", sheet ? "flex min-h-[var(--message-block-control-size)] items-center"
        : "shrink-0 rounded-mark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")}>
      {timestampLabel}
    </time>
  );
  return (
    <div className={sheet ? "flex w-full flex-col gap-1" : "flex min-w-0 flex-col items-start"}>
      <div className={sheet ? "flex flex-col items-stretch gap-1" : "flex max-w-full items-center"}>
        {!sheet && hasText ? <MessageCopyButton message={message} className="shrink-0" /> : null}
        {!sheet && !isTurnStreaming && fallbackSources}
        {onEdit ? (
          <HoverHint enabled={!sheet} content={editDisabledReason || t("message.editMessage")}>
            <span
              className={cn(sheet ? "w-full" : "inline-flex rounded-control",
                !sheet && editDisabledReason && "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")}
              tabIndex={!sheet && editDisabledReason ? 0 : undefined}
              aria-label={!sheet && editDisabledReason ? `${t("message.editMessage")}: ${editDisabledReason}` : undefined}
            >
              <button type="button" data-message-block-edit-action onClick={onEdit}
                disabled={!!editDisabledReason} aria-label={t("message.editMessage")}
                className={cn("icon-action relative inline-flex h-[var(--message-block-control-size)] w-[var(--message-block-action-width)] items-center justify-center rounded-control text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                  sheet && "w-full justify-start gap-2 px-2 text-sm hover:bg-muted/70 disabled:hover:bg-transparent")}>
                <EditIcon className="h-3.5 w-3.5" aria-hidden />
                {sheet ? t("message.editMessage") : null}
              </button>
              {sheet && editDisabledReason ? <span className="block px-2 pb-2 text-left text-xs text-muted-foreground">{editDisabledReason}</span> : null}
            </span>
          </HoverHint>
        ) : null}
        {showFork ? (
          <HoverHint content={t("message.forkFromHere")}>
            <button type="button" onClick={onForkFromHere}
              aria-label={t("message.forkFromHere")}
              className={cn("inline-flex h-[var(--message-block-control-size)] w-[var(--message-block-action-width)] items-center justify-center rounded-control text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                sheet && "w-full justify-start gap-2 px-2 text-sm")}>
              <ForkArrowIcon className="h-3.5 w-3.5" />
              {sheet ? t("message.forkFromHere") : null}
            </button>
          </HoverHint>
        ) : null}
      </div>
      {sheet && fallbackSources}
      {!isTurnStreaming && (time || automationKind) && (
        <div data-message-block-metadata className={cn("text-muted-foreground", sheet
          ? "mt-0.5 w-full border-t border-border/45 px-2 pt-1 text-xs leading-4"
          : "flex max-w-full items-center gap-0.5 ps-[calc((var(--message-block-action-width)-0.875rem)/2)] text-ui-label leading-4")}>
          {time && !sheet ? <HoverHint content={fmtDateTime(timestamp)}>{time}</HoverHint> : time}
          {automationKind && (sheet
            ? (
              <span
                data-automation-trigger
                className="flex min-h-[var(--message-block-control-size)] items-center gap-2 break-words"
              >
                <AutomationIcon className="h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 break-words">{automationSourceLabel}</span>
              </span>
            )
            : (
              <HoverHint content={automationSourceLabel}>
                <span
                  data-automation-trigger
                  tabIndex={0}
                  role="img"
                  aria-label={automationSourceLabel}
                  className="inline-flex h-3.5 w-3.5 shrink-0 -translate-y-[0.5px] items-center justify-center rounded-mark text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <AutomationIcon className="h-3 w-3" />
                </span>
              </HoverHint>
            ))}
        </div>
      )}
    </div>
  );
}

function deliveryErrorCopy(
  kind: MessageDeliveryErrorKind | undefined,
  t: (key: string) => string,
): { title: string; body: string } {
  switch (kind) {
    case "message_too_big":
      return {
        title: t("errors.messageTooBig.title"),
        body: t("errors.messageTooBig.body"),
      };
    case "workspace_scope_rejected":
      return {
        title: t("errors.workspaceScopeRejected.title"),
        body: t("errors.workspaceScopeRejected.body"),
      };
    case "turn_rejected":
    case undefined:
      return {
        title: t("errors.turnRejected.title"),
        body: t("errors.turnRejected.body"),
      };
    default: {
      const _exhaustive: never = kind;
      return { title: String(_exhaustive), body: "" };
    }
  }
}

function UserDeliveryFailure({
  errorKind,
  errorDetail,
}: {
  errorKind: MessageDeliveryErrorKind | undefined;
  errorDetail?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const escapeFocus = useOverlayEscapeFocus();

  if (errorDetail === "temporary_chat_command_rejected") {
    return <span role="alert" className="text-[12px] text-destructive">{t("errors.turnRejected.temporaryCommand")}</span>;
  }

  const label = t("message.delivery.failed");
  const { title, body } = deliveryErrorCopy(errorKind, t);
  const details = (
    <>
      <p className="font-medium text-popover-foreground">{title}</p>
      <p className="mt-1 leading-relaxed text-muted-foreground">{body}</p>
    </>
  );
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <HoverHint
          enabled={!open}
          side="top"
          align="end"
          contentClassName="max-w-72 px-3 py-2.5 text-left"
          content={details}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              {...escapeFocus.triggerProps}
              aria-label={`${label}: ${title}`}
              className={cn(
                "touch-target inline-flex items-center gap-1 rounded-sm text-[12px] leading-none",
                "text-destructive/80 transition-colors hover:text-destructive",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                "dark:text-red-400/80 dark:hover:text-red-400",
              )}
            >
              <CircleAlert className="h-3.5 w-3.5" aria-hidden />
              {label}
            </button>
          </PopoverTrigger>
        </HoverHint>
        <PopoverContent
          side="top"
          align="end"
          aria-label={title}
          {...escapeFocus.contentProps}
          onOpenAutoFocus={(event) => event.preventDefault()}
          className="max-w-72 rounded-control px-3 py-2.5 text-left text-xs"
        >
          {details}
        </PopoverContent>
      </Popover>
      <span role="alert" aria-live="assertive" className="sr-only">
        {title}. {body}
      </span>
    </>
  );
}

const EMPTY_CLI_APPS: CliAppInfo[] = [];
const EMPTY_MCP_PRESETS: McpPresetInfo[] = [];
const EMPTY_SLASH_COMMANDS: SlashCommand[] = [];

export const MessageBubble = memo(function MessageBubble({
  message,
  temporary = false,
  cliApps = EMPTY_CLI_APPS,
  mcpPresets = EMPTY_MCP_PRESETS,
  slashCommands = EMPTY_SLASH_COMMANDS,
  onOpenFilePreview,
  contextMenu,
  editor,
}: MessageBubbleProps) {
  const { t } = useTranslation();
  const mediaId = useId();
  const mentionCliApps = useMemo(
    () => mergeCliMentionApps(cliApps, message.cliApps),
    [cliApps, message.cliApps],
  );
  const mentionMcpPresets = useMemo(
    () => mergeMcpMentionPresets(mcpPresets, message.mcpPresets),
    [mcpPresets, message.mcpPresets],
  );
  const motionAllowed = useMotionAllowed();
  const [launchedLive] = useState(
    () => message.role === "user" && message.deliveryStatus === "sending",
  );
  const { edgeState, completeSeal } = usePendingEdgeState(
    message.id,
    message.role === "user" ? message.processingStatus : undefined,
    temporary || message.role !== "user",
    message.role === "user" ? message.deliveryStatus : undefined,
  );

  if (message.kind === "turn_stopped") {
    return <ThreadDivider role={message.announceStop ? "status" : undefined}>{t("thread.responseStopped")}</ThreadDivider>;
  }

  if (message.kind === "compaction" && message.compaction) {
    return <ContextCompactionNotice compaction={message.compaction} />;
  }

  if (message.kind === "inline_subagent" && message.inlineSubagentTaskId) {
    return <InlineSubagentStatusRow taskId={message.inlineSubagentTaskId} />;
  }

  if (message.kind === "trace") {
    return <TraceGroup message={message} />;
  }

  if (message.role === "user" && message.sessionMessage) {
    const { session } = message.sessionMessage;
    return (
      <div data-session-message className="group relative mr-auto w-fit min-w-0 max-w-[min(85%,36rem)] text-reading">
        <div className="mb-1.5 flex items-center px-4 text-[12px] text-muted-foreground">
          <SessionHandleLabel id={session.id}>{`@${session.name}`}</SessionHandleLabel>
        </div>
        <UserTextBubble messageId={message.id} contentKey={message.content} contextMenu={contextMenu} bodyClassName="bg-secondary/70">
          <div data-assistant-selectable="true" className="min-w-0">
            <MarkdownText preserveStreamingLayout onOpenFilePreview={onOpenFilePreview}>{message.content}</MarkdownText>
          </div>
        </UserTextBubble>
      </div>
    );
  }

  if (message.role === "user") {
    const parsedMessage = parseQuotedUserMessage(message.content);
    const userContent = parsedMessage.content;
    const slashCommand = matchingSlashCommand(userContent, slashCommands);
    const body = slashCommand ? userContent.slice(slashCommand.command.length) : userContent;
    const { media, ranges } = linkMessageAttachments(body,
      message.media?.length ? message.media : (message.images ?? []).map(image => ({ ...image, kind: "image" })), mediaId);
    const showTextBubble = !!editor || userContent.trim().length > 0;
    const isSending = message.deliveryStatus === "sending";
    const isFailed = message.deliveryStatus === "failed";
    const processingStatus = message.processingStatus;
    const showProcessingStatus = !temporary && processingStatus === "pending";
    const showDashedSurface = showProcessingStatus || (!temporary && isSending);
    const mediaEdgeState: PendingEdgeState = edgeState;
    const mediaSealEnd = completeSeal;
    const userMedia = message.images?.length
      ? <ImageGallery images={media} align="right" size="compact" edgeState={mediaEdgeState} onSealEnd={mediaSealEnd} />
      : media.length ? <MessageMedia media={media} align="right" pending={isSending} edgeState={mediaEdgeState} onSealEnd={mediaSealEnd} /> : null;
    const sendingIndicator = isSending ? (
      <span
        aria-hidden="true"
        data-sending-indicator
        className="user-message-sending-indicator pointer-events-none text-muted-foreground/65"
      >
        <LoadingRing className="size-3.5" strokeWidth="2.4" />
      </span>
    ) : null;
    const quotedContext = parsedMessage.quotedContext;
    const bangPrefix = /^(\s*)!/.exec(userContent);
    const messageText = bangPrefix ? (
      <>
        {bangPrefix[1]}
        <InlineTokenHighlight testId="message-shell-prefix" className="font-normal" color={INLINE_REFERENCE_HIGHLIGHT_COLOR}>
          <span className="opacity-90">!</span>
        </InlineTokenHighlight>
        {userContent.slice(bangPrefix[0].length)}
      </>
    ) : (
      <>
        {slashCommand && <SlashCommandText command={slashCommand.command} />}
        <UserMessageText
          text={body}
          attachments={ranges}
          cliApps={mentionCliApps}
          mcpPresets={mentionMcpPresets}
          sessionMentions={message.sessionMentions}
        />
      </>
    );
    const userStackClassName = cn(
      "group relative ml-auto flex w-fit max-w-[min(85%,36rem)] flex-col items-end gap-1.5",
      launchedLive && motionAllowed && "origin-bottom-right",
    );
    const userStackChildren = (
      <>
        {!showTextBubble ? contextMenu : null}
        {!showTextBubble ? sendingIndicator : null}
        {userMedia}
        {quotedContext ? (
          <UserQuotedContext
            text={quotedContext}
            label={t("thread.composer.quotedContext")}
          />
        ) : null}
        {showTextBubble ? (
          <UserTextBubble
            messageId={message.id}
            textEditor={editor?.input}
            contentKey={userContent}
            temporary={temporary}
            sendingIndicator={sendingIndicator}
            bodyClassName={cn(
              "ml-auto w-fit text-left text-reading whitespace-pre-wrap [overflow-wrap:anywhere]",
              temporary ? "border border-dashed border-muted-foreground/40 bg-transparent" : "user-message-surface bg-secondary/70",
              showDashedSurface && "user-message-surface-dashed",
            )}
            edgeState={edgeState}
            onSealEnd={completeSeal}
            contextMenu={contextMenu}
          >
            {messageText}
          </UserTextBubble>
        ) : null}
        {editor?.actions}
        {isSending ? (
          <span role="status" className="sr-only">
            {t("message.delivery.sending")}
          </span>
        ) : !isFailed && showProcessingStatus ? (
          <span role="status" className="sr-only">
            {t("message.delivery.waiting")}
          </span>
        ) : null}
        {isFailed ? (
          <ShakeBox trigger={isFailed} className="flex min-h-6 items-center justify-end gap-1.5 text-muted-foreground">
            <UserDeliveryFailure
              errorKind={message.deliveryErrorKind}
              errorDetail={message.deliveryErrorDetail}
            />
          </ShakeBox>
        ) : null}
      </>
    );
    return launchedLive && motionAllowed ? (
      <m.div
        initial={{ y: 6, scale: 0.985 }}
        animate={{ y: 0, scale: 1 }}
        transition={{ duration: 0.14, ease: MOTION_EASE }}
        className={userStackClassName}
      >
        {userStackChildren}
      </m.div>
    ) : (
      <div className={userStackClassName}>
        {userStackChildren}
      </div>
    );
  }

  return (
    <AssistantMessageBody
      message={message}
      contextMenu={contextMenu}
      onOpenFilePreview={onOpenFilePreview}
    />
  );
});

function AssistantMessageBody({
  message,
  contextMenu,
  onOpenFilePreview,
}: {
  message: UIMessage;
  contextMenu?: ReactNode;
  onOpenFilePreview?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const assistantContent = resolveMessageDisplayContent(message, t);
  const empty = assistantContent.trim().length === 0;
  const media = message.media ?? [];
  const reasoning = message.role === "assistant" ? message.reasoning ?? "" : "";
  const reasoningStreaming = !!(message.role === "assistant" && message.reasoningStreaming);
  const hasReasoning = reasoning.length > 0 || reasoningStreaming;
  const [announceCompleted, setAnnounceCompleted] = useState(false);
  const sawStreamingRef = useRef(!!message.isStreaming);
  useEffect(() => {
    if (message.isStreaming) {
      sawStreamingRef.current = true;
      setAnnounceCompleted(false);
    } else if (sawStreamingRef.current && !empty) {
      sawStreamingRef.current = false;
      setAnnounceCompleted(true);
    }
  }, [empty, message.isStreaming]);

  return (
    <div
      data-assistant-message
      aria-busy={message.isStreaming || undefined}
      className="group/assistant relative w-full text-reading"
    >
      {contextMenu}
      {hasReasoning ? (
        <ReasoningBubble
          text={reasoning}
          streaming={reasoningStreaming}
          hasBodyBelow={!empty}
        />
      ) : null}
      {empty && message.isStreaming && !hasReasoning ? (
        <ThinkingState />
      ) : empty && message.isStreaming ? null : (
        <InlineImageProvider>
          <div data-assistant-selectable={isAnswerClosed(message) ? "true" : undefined}>
            {message.renderAs === "text" ? (
              <CodeBlock
                language="text"
                code={assistantContent}
                highlight={false}
                ansi={false}
                streamingBlur={!!message.isStreaming}
                streamingPaced={!!message.isStreaming}
              />
            ) : (
              <MarkdownText
                streaming={!!message.isStreaming}
                preserveStreamingLayout
                onOpenFilePreview={onOpenFilePreview}
              >
                {assistantContent}
              </MarkdownText>
            )}
          </div>
          {media.length > 0 ? <MessageMedia media={media} align="left" /> : null}
        </InlineImageProvider>
      )}
      {announceCompleted ? (
        <span role="status" aria-live="polite" className="sr-only">
          {t("message.assistantAnswerReady")}
        </span>
      ) : null}
    </div>
  );
}

const USER_MESSAGE_COLLAPSE_THRESHOLD_RATIO = 0.5;
const USER_MESSAGE_COLLAPSED_HEIGHT_RATIO = 0.38;
const MIN_USER_MESSAGE_COLLAPSE_THRESHOLD_PX = 200;
const MIN_USER_MESSAGE_COLLAPSED_BUBBLE_PX = 160;
const MIN_USER_MESSAGE_COLLAPSED_TEXT_PX = 96;
const COLLAPSE_SCROLL_TOP_INSET_PX = 48;

interface UserTextCollapseLayout {
  fullTextHeight: number;
  collapsedTextHeight: number;
}

interface UserTextBubbleProps {
  messageId: string;
  contentKey: string;
  textEditor?: ReactNode;
  bodyClassName: string;
  temporary?: boolean;
  sendingIndicator?: ReactNode;
  edgeState?: PendingEdgeState;
  onSealEnd?: () => void;
  contextMenu?: ReactNode;
  children: ReactNode;
}

function UserTextBubble({
  messageId,
  contentKey,
  textEditor,
  temporary,
  sendingIndicator,
  bodyClassName,
  edgeState = "solid",
  onSealEnd,
  contextMenu,
  children,
}: UserTextBubbleProps) {
  const { t } = useTranslation();
  const viewport = useContext(DiffViewportContext);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const contentId = useId();
  const [layout, setLayout] = useState<UserTextCollapseLayout | null>(null);
  const [expandedForId, setExpandedForId] = useState<string | null>(null);
  const expanded = expandedForId === messageId;
  const editing = textEditor != null;
  const isCollapsible = !editing && layout !== null;
  const isCollapsed = isCollapsible && !expanded;

  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    if (!bubble || editing) return;
    const scroller = viewport?.scroller.current ?? null;

    let watchingViewport = false;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure());

    const syncViewportWatch = (mayCollapse: boolean) => {
      if (mayCollapse === watchingViewport) return;
      watchingViewport = mayCollapse;
      if (mayCollapse) {
        if (scroller) observer?.observe(scroller);
        window.addEventListener("resize", measure);
      } else {
        if (scroller) observer?.unobserve(scroller);
        window.removeEventListener("resize", measure);
      }
    };

    const measure = () => {
      const currentBubble = bubbleRef.current;
      if (!currentBubble) return;
      const scrollerHeight = scroller?.clientHeight ?? 0;
      const referenceHeight = scrollerHeight > 0 ? scrollerHeight : window.innerHeight;
      if (!Number.isFinite(referenceHeight) || referenceHeight <= 0) return;

      const style = getComputedStyle(currentBubble);
      const paddingTop = Number.parseFloat(style.paddingTop) || 0;
      const paddingBottom = Number.parseFloat(style.paddingBottom) || 0;
      const normalPaddingY = paddingTop * 2;
      const content = contentRef.current;
      const fullTextHeight = content
        ? content.scrollHeight
        : Math.max(0, currentBubble.scrollHeight - paddingTop - paddingBottom);
      if (fullTextHeight <= 0) return;

      const naturalBubbleHeight = fullTextHeight + normalPaddingY;
      syncViewportWatch(naturalBubbleHeight > MIN_USER_MESSAGE_COLLAPSE_THRESHOLD_PX);
      const collapseThreshold = Math.max(
        MIN_USER_MESSAGE_COLLAPSE_THRESHOLD_PX,
        Math.round(referenceHeight * USER_MESSAGE_COLLAPSE_THRESHOLD_RATIO),
      );
      if (naturalBubbleHeight <= collapseThreshold) {
        setLayout(null);
        return;
      }
      const targetBubbleHeight = Math.max(
        MIN_USER_MESSAGE_COLLAPSED_BUBBLE_PX,
        Math.round(referenceHeight * USER_MESSAGE_COLLAPSED_HEIGHT_RATIO),
      );
      const collapsedTextHeight = Math.min(
        fullTextHeight,
        Math.max(MIN_USER_MESSAGE_COLLAPSED_TEXT_PX, targetBubbleHeight - normalPaddingY),
      );

      setLayout((current) => (
        current?.fullTextHeight === fullTextHeight
        && current.collapsedTextHeight === collapsedTextHeight
          ? current
          : { fullTextHeight, collapsedTextHeight }
      ));
    };

    measure();
    observer?.observe(contentRef.current ?? bubble);
    return () => {
      observer?.disconnect();
      if (watchingViewport) window.removeEventListener("resize", measure);
    };
  }, [contentKey, editing, isCollapsible, messageId, viewport]);

  const toggleCollapsed = useCallback(() => {
    if (expanded) {
      const bubble = bubbleRef.current;
      if (bubble) {
        const scroller = viewport?.scroller.current ?? null;
        if (scroller) {
          const scrollerRect = scroller.getBoundingClientRect();
          const bubbleRect = bubble.getBoundingClientRect();
          if (bubbleRect.top < scrollerRect.top + COLLAPSE_SCROLL_TOP_INSET_PX) {
            const targetTop = Math.max(
              0,
              scroller.scrollTop + (bubbleRect.top - scrollerRect.top) - COLLAPSE_SCROLL_TOP_INSET_PX,
            );
            scroller.scrollTo({ top: targetTop, behavior: "auto" });
          }
        } else if (bubble.getBoundingClientRect().top < 16) {
          bubble.scrollIntoView({ block: "nearest" });
        }
      }
      setExpandedForId(null);
      return;
    }
    setExpandedForId(messageId);
  }, [expanded, messageId, viewport]);

  const clipHeight = layout
    ? (isCollapsed ? layout.collapsedTextHeight : layout.fullTextHeight)
    : undefined;

  return (
    <div
      data-user-text-bubble
      data-user-message-collapsible={isCollapsible ? "true" : undefined}
      data-user-message-collapsed={isCollapsed ? "true" : undefined}
      className="relative max-w-full min-w-0"
    >
      {contextMenu}
      {sendingIndicator}
      <div
        data-user-message-body
        data-editing={editing ? "true" : undefined}
        ref={bubbleRef}
        id={isCollapsible ? contentId : undefined}
        data-theme-surface
        data-temporary-message={temporary ? "true" : undefined}
        data-pending-edge={edgeState !== "solid" ? edgeState : undefined}
        className={cn(
          "relative z-[2] max-w-full min-w-0 rounded-floating px-4 py-2",
          bodyClassName,
          isCollapsible && "user-message-collapsible",
        )}
      >
        <PendingEdgeOverlay state={edgeState} onSealEnd={onSealEnd} />
        {isCollapsible ? (
          <div
            data-user-message-clip
            data-state={isCollapsed ? "closed" : "open"}
            className={cn(
              "block overflow-hidden",
              isCollapsed && "user-message-collapsible-masked",
            )}
            style={clipHeight !== undefined ? { height: clipHeight } : undefined}
          >
            <div ref={contentRef}>{children}</div>
          </div>
        ) : (
          textEditor ?? children
        )}
      </div>
      {isCollapsible ? (
        <button
          type="button"
          data-thread-disclosure=""
          data-user-message-toggle
          data-temporary={temporary ? "true" : undefined}
          aria-expanded={!isCollapsed}
          aria-controls={contentId}
          onClick={toggleCollapsed}
          className={cn(
            "user-message-toggle touch-target group/stack relative z-[1] flex w-full flex-col items-center",
            "cursor-pointer select-none focus-visible:outline-none",
          )}
        >
          <span
            data-user-message-stack
            data-state={isCollapsed ? "visible" : "hidden"}
            data-temporary={temporary ? "true" : undefined}
            aria-hidden="true"
            className="user-message-stack flex w-full flex-col"
          >
            <span className="user-message-stack-sheet user-message-stack-sheet-first" />
            <span className="user-message-stack-sheet user-message-stack-sheet-second" />
          </span>
          <span
            data-user-message-pull-tab
            className="user-message-pull-tab inline-flex items-center justify-center text-ui-label"
          >
            <span className="user-message-pull-label-wrap">
              <span className="user-message-pull-label">
                <BlurMorph contentKey={isCollapsed ? "expand" : "collapse"}>
                  {isCollapsed ? t("message.expandUserMessage") : t("message.collapseUserMessage")}
                </BlurMorph>
              </span>
            </span>
            <ChevronDown
              className={cn(
                "user-message-toggle-chevron h-3 w-3 shrink-0 transition-transform duration-200 motion-reduce:transition-none",
                !isCollapsed && "rotate-180",
              )}
              strokeWidth={2}
              aria-hidden
            />
          </span>
        </button>
      ) : null}
    </div>
  );
}

function UserQuotedContext({ text, label }: { text: string; label: string }) {
  return (
    <blockquote
      data-theme-surface
      data-theme-ink
      className={cn(
        "ml-auto flex w-fit max-w-full min-w-0 items-start gap-2 rounded-floating",
        "border border-border/60 bg-muted/35 px-3 py-2 text-left text-muted-foreground",
      )}
      aria-label={label}
    >
      <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
      <p className="min-w-0 line-clamp-3 whitespace-pre-wrap text-reading-small [overflow-wrap:anywhere]">
        {text}
      </p>
    </blockquote>
  );
}

function mergeMcpMentionPresets(
  presets: McpPresetInfo[],
  attachments: UIMcpPresetAttachment[] | undefined,
): McpPresetInfo[] {
  if (!attachments?.length) return presets;
  const byName = new Map(presets.map((preset) => [preset.name.toLowerCase(), preset]));
  for (const attachment of attachments) {
    const name = attachment.name?.trim();
    if (!name) continue;
    const existing = byName.get(name.toLowerCase());
    byName.set(name.toLowerCase(), {
      name,
      display_name: attachment.display_name || existing?.display_name || name,
      category: attachment.category || existing?.category || "mcp",
      description: existing?.description || "",
      docs_url: existing?.docs_url || "",
      transport: attachment.transport || existing?.transport || "mcp",
      requires: existing?.requires || "",
      note: existing?.note || "",
      install_supported: existing?.install_supported ?? true,
      installed: true,
      configured: attachment.configured ?? existing?.configured ?? true,
      available: existing?.available ?? true,
      status: attachment.status || existing?.status || "configured",
      logo_url: attachment.logo_url ?? existing?.logo_url ?? null,
      brand_color: attachment.brand_color ?? existing?.brand_color ?? null,
      required_fields: existing?.required_fields || [],
      connection_summary: existing?.connection_summary || "",
    });
  }
  return Array.from(byName.values());
}

function mergeCliMentionApps(
  cliApps: CliAppInfo[],
  attachments: UICliAppAttachment[] | undefined,
): CliAppInfo[] {
  if (!attachments?.length) return cliApps;
  const byName = new Map(cliApps.map((app) => [app.name.toLowerCase(), app]));
  for (const attachment of attachments) {
    const name = attachment.name?.trim();
    if (!name) continue;
    const existing = byName.get(name.toLowerCase());
    byName.set(name.toLowerCase(), {
      name,
      display_name: attachment.display_name || existing?.display_name || name,
      category: attachment.category || existing?.category || "cli",
      description: existing?.description || "",
      requires: existing?.requires || "",
      source: existing?.source || "attached",
      entry_point: attachment.entry_point || existing?.entry_point || "",
      install_supported: existing?.install_supported ?? true,
      installed: true,
      available: existing?.available ?? true,
      status: existing?.status || "installed",
      logo_url: attachment.logo_url ?? existing?.logo_url ?? null,
      brand_color: attachment.brand_color ?? existing?.brand_color ?? null,
      skill_installed: existing?.skill_installed ?? true,
    });
  }
  return Array.from(byName.values());
}

function MessageMedia({
  media,
  align,
  pending = false,
  edgeState = "solid",
  onSealEnd,
}: {
  media: LinkedAttachment[];
  align: "left" | "right";
  pending?: boolean;
  edgeState?: PendingEdgeState;
  onSealEnd?: () => void;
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

  return (
    <div
      className={cn(
        "mt-2 flex min-w-0 max-w-full flex-col gap-2",
        align === "right" ? "items-end" : "items-start",
      )}
    >
      {images.length > 0 ? (
        <ImageGallery
          images={images}
          align={align}
          size={align === "left" ? "large" : "compact"}
          edgeState={edgeState}
          onSealEnd={onSealEnd}
        />
      ) : null}
      {videos.map(tile)}
      {files.length > 0 ? (
        <div className={cn("flex w-full min-w-0 flex-wrap items-start gap-2", align === "right" && "justify-end")}>
          {files.map(tile)}
        </div>
      ) : null}
    </div>
  );
}

function ThinkingState() {
  const { t } = useTranslation();
  return (
    <span
      aria-label={t("message.assistantTyping")}
      className="inline-flex min-h-7 items-center py-1 text-[13px] motion-safe:animate-in fade-in-0 duration-200"
    >
      <StreamingLabelSheen active>
        {t("message.reasoningStreaming", { defaultValue: "Thinking…" })}
      </StreamingLabelSheen>
    </span>
  );
}

interface ReasoningBubbleProps {
  text: string;
  streaming: boolean;
  hasBodyBelow: boolean;
}

function ReasoningBubble({
  text,
  streaming,
  hasBodyBelow,
}: ReasoningBubbleProps) {
  return (
    <ReasoningRow
      text={text}
      streaming={streaming}
      className={cn(
        "motion-safe:animate-in fade-in-0 slide-in-from-top-1 duration-200",
        hasBodyBelow && "mb-2",
      )}
    />
  );
}

interface TraceGroupProps {
  message: UIMessage;
}

function TraceGroup({ message }: TraceGroupProps) {
  const { t } = useTranslation();
  const lines = message.traces ?? [message.content];
  const count = lines.length;
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const releaseContent = useCallback(() => setHasOpened(false), []);
  const contentId = useId();
  return (
    <div className="w-full">
      <button
        type="button"
        onClick={() => {
          if (!open) setHasOpened(true);
          setOpen((value) => !value);
        }}
        className={cn(
          "group flex w-full items-center gap-2 rounded-md px-2 py-1.5",
          "text-xs text-muted-foreground transition-colors hover:bg-muted/45",
        )}
        aria-expanded={open}
        aria-controls={contentId}
      >
        <Wrench className="h-3.5 w-3.5" aria-hidden />
        <span className="font-medium">
          {count === 1
            ? t("message.toolSingle")
            : t("message.toolMany", { count })}
        </span>
        <ChevronRight
          aria-hidden
          className={cn(
            "ml-auto h-3.5 w-3.5 transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </button>
      <DisclosureContent id={contentId} open={open} onExitComplete={releaseContent}>
        {hasOpened && <ul
          className="mt-1 space-y-0.5 border-l border-muted-foreground/20 pl-3"
        >
          {lines.map((line, i) => (
            <li
              key={i}
              className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-muted-foreground/90"
            >
              {line}
            </li>
          ))}
        </ul>}
      </DisclosureContent>
    </div>
  );
}

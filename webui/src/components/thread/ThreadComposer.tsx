import { AnimatedPresencePanel, BlurMorph, RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { pastedFilePath, PastedPathRange, type LocalAttachment } from "../../../../packages/client-events/attachments";
import { AttachIcon, ChevronDown, CornerDownRight, EditIcon, Maximize2, Minimize2, Quote, ToolRunIcon, Trash2, X } from "@/icons";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ComponentProps, type CSSProperties, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref } from "react";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import { ComposerActionIcon, type ComposerActionState } from "@/components/thread/ComposerActionIcon";
import type { MentionCandidate, SkillPaletteItem, SlashPaletteCommand } from "./ComposerPalette";
import { useComposerCommands, useComposerSearch, type CommandContext, type DismissedPalette } from "./useComposerCommands";
import { useComposerPalette } from "./useComposerPalette";
import { onNextFrame, useComposerSizing } from "./useComposerSizing";
import { formatBytes, useComposerValidation, type ComposerValidationProps } from "./useComposerValidation";
import { planSubmission, sendDraft } from "@/application/composer/submission";
import { saveDraft } from "@/application/composer/draft";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { WorkspaceAccessMenu, WorkspaceProjectPicker } from "@/components/thread/WorkspaceControls";
import { ModelPresetBadge } from "@/components/thread/ModelPresetBadge";
import type { ComposerUsageControl } from "@/components/thread/ComposerUsagePopover";
import { ACCEPT_ATTR, acceptedAttachmentKind, useAttachedImages, type AttachedImage } from "@/hooks/useAttachedImages";
import { useComposerMentionInput, type ComposerInputEdit } from "@/hooks/useComposerMentionInput";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { SendMessage } from "@/application/composer/message";
import { useComposerVoiceInput } from "@/hooks/useComposerVoiceInput";
import { useWorkspaceCommand, useWorkspaceGuard } from "@/hooks/useWorkspaceCommand";
import { shortcutAria } from "@/lib/shortcuts";
import { useVoiceRecordingMeter, type VoiceRecording } from "@/hooks/useVoiceRecorder";
import type { ChatSummary, CliAppInfo, McpPresetInfo, ProjectDirectory, SessionMention, WorkspaceDirectoriesPayload, WorkspaceScopePayload, WorkspacesPayload } from "@/lib/types";
import { isRegisteredSlashCommand, matchingSlashCommand } from "@/lib/slash-command";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import { quoteItems, quoteText, type ComposerDraft, type ComposerDraftStore, type DraftQuote, type DraftQuotes } from "@/lib/composer-draft";
import { boundAnchors, matchesAttachment, replaceRange, splitRanges, type AnchoredDraft } from "@/lib/inline-attachments";
import { readyImagesToQueuedImages, useQueuedPrompt, type QueuedPromptContent } from "@/components/thread/useQueuedPrompt";
import type { TFunction } from "i18next";
import { AnimatePresence, m } from "motion/react";
import { AttachmentCard, attachmentCardActionClassName, AttachmentTypeFace } from "@/components/AttachmentCard";
import { ATTACHMENT_DRAG_TYPE, useClipboardAndDrop } from "@/hooks/useClipboardAndDrop";
import { capabilityInitials, CapabilityMentionToken, splitCapabilityMentionSegments } from "@/components/CliAppMentionText";
import { INLINE_REFERENCE_HIGHLIGHT_COLOR, InlineTokenHighlight } from "@/components/InlineTokenHighlight";
import { SkillReferenceToken, withSkillReferences, type InlineReferenceSegment } from "@/components/SkillReferenceText";
import { SlashCommandText } from "@/components/SlashCommandText";
import type { QueuedPrompt } from "@/application/composer/queue";
import { isCapabilityMentionStart, type CapabilityMentionSegment } from "@/lib/composer-mention-text";
import { hasDraggedSession, readDraggedSession } from "@/lib/session-drag";
type TextRange = { start: number; end: number };
type Capability = CliAppInfo | McpPresetInfo;
const EMPTY_LIST: never[] = [];
const actionClass = "thread-composer-action thread-composer-round-action touch-target";
const toolButton = {
  type: "button", size: "icon", variant: "icon",
  className: `${actionClass} shrink-0 rounded-xl text-muted-foreground hover:text-foreground h-[var(--composer-action-size)] w-[var(--composer-action-size)]`,
} as const;
function mentionInsertion(draft: AnchoredDraft, name: string, { start, end }: TextRange) {
  const { value } = draft;
  const from = Math.min(Math.max(start, 0), value.length);
  const to = Math.min(Math.max(end, from), value.length);
  const leading = isCapabilityMentionStart(value, from) ? "" : " ";
  const trailing = /\s/.test(value.charAt(to)) ? "" : " ";
  const tokenStart = from + leading.length;
  return {
    ...replaceRange(draft, { start: from, end: to }, `${leading}@${name}${trailing}`),
    ghostRange: { start: tokenStart, end: tokenStart + name.length + 1 },
  };
}
function capabilityPayload({ name, display_name, category, logo_url, brand_color }: Capability) {
  return { name, display_name, category, logo_url: logo_url ?? null, brand_color: brand_color ?? null };
}
function activeMentions(segments: CapabilityMentionSegment[]) {
  const sessions = new Map<string, SessionMention>();
  const apps = new Map<string, CliAppInfo>();
  const presets = new Map<string, McpPresetInfo>();
  for (const segment of segments) {
    if (segment.kind === "session" && !sessions.has(segment.mention.session_key)) sessions.set(segment.mention.session_key, segment.mention);
    else if (segment.kind === "cli" && !apps.has(segment.app.name)) apps.set(segment.app.name, segment.app);
    else if (segment.kind === "mcp" && !presets.has(segment.preset.name)) presets.set(segment.preset.name, segment.preset);
  }
  return {
    sessionMentions: [...sessions.values()],
    ...(apps.size ? { cliApps: Array.from(apps.values(), app => ({ ...capabilityPayload(app), entry_point: app.entry_point })) } : {}),
    ...(presets.size ? { mcpPresets: Array.from(presets.values(), preset => ({
      ...capabilityPayload(preset), transport: preset.transport, status: preset.status, configured: preset.configured,
    })) } : {}),
  };
}
function mentionCandidates(query: string, sessions: SessionMention[], catalog: SessionMention[], apps: CliAppInfo[], presets: McpPresetInfo[]) {
  const reserved = new Set(catalog.map(mention => mention.name.toLowerCase()));
  const capability = (item: Capability, kind: "cli" | "mcp", detail: string): MentionCandidate[] => {
    if (!item.installed || reserved.has(item.name.toLowerCase())) return [];
    const haystack = [item.name, item.display_name, item.category, item.description, detail].join(" ").toLowerCase();
    return haystack.includes(query) ? [{
      kind, name: item.name, displayName: item.display_name,
      brandColor: item.brand_color ?? null, logoUrl: item.logo_url ?? null, initials: capabilityInitials(item),
    }] : [];
  };
  const groups: MentionCandidate[][] = [
    sessions.filter(item => [item.name, item.title].join(" ").toLowerCase().includes(query))
      .map(mention => ({ kind: "session", name: mention.name, displayName: mention.title || mention.name, mention })),
    apps.flatMap(app => capability(app, "cli", app.entry_point)),
    presets.flatMap(preset => preset.configured ? capability(preset, "mcp", preset.transport) : []),
  ];
  // Reserve slots per source, then redistribute unused slots in display order.
  const counts = groups.map((group, i) => Math.min(group.length, i === 0 ? 4 : 2));
  let spare = 8 - counts.reduce((sum, count) => sum + count, 0);
  return groups.flatMap((group, i) => {
    const extra = Math.min(spare, group.length - counts[i]);
    spare -= extra;
    return group.slice(0, counts[i] + extra);
  });
}
function ComposerQuotes({ value, onChange, onReveal }: {
  value: DraftQuotes; onChange: (value: DraftQuotes) => void; onReveal?: (item: DraftQuote) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const items = quoteItems(value);
  const multiple = items.length > 1;
  const remove = t("thread.composer.removeQuotedContext");
  return <div className="mx-3 mt-3 min-w-0 border-s-2 border-muted-foreground/25 ps-3 text-reading-small text-muted-foreground"
    aria-label={t("thread.composer.quotedContext")}>
    {items.length > 3 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="flex h-7 items-center gap-2 hover:text-foreground">
      <Quote className="size-3.5" aria-hidden />
      {t("message.quoteCount", { count: items.length })}
      <ChevronDown className={cn("size-3.5", expanded && "rotate-180")} aria-hidden />
    </button>}
    {(items.length <= 3 || expanded) && <div className="max-h-[min(25dvh,10rem)] overflow-y-auto overscroll-contain">
      <Scrollbar compact />
      {items.map((item, index) => <div className="flex items-center gap-2" key={item.source ? `${item.source.unit}:${item.source.start}:${item.source.end}` : index}>
          {multiple ? <span className="tabular-nums">[{index + 1}]</span> : <Quote className="size-3.5 shrink-0" aria-hidden />}
          <button type="button" disabled={!item.source || !onReveal} onClick={() => onReveal?.(item)}
            className={cn("min-h-7 min-w-0 flex-1 text-start enabled:hover:text-foreground", multiple ? "truncate" : "line-clamp-2")}>
            {item.text}
          </button>
          <button type="button" aria-label={multiple ? `${remove} ${index + 1}` : remove}
            className="touch-target grid size-7 shrink-0 place-items-center rounded-full hover:text-foreground"
            onClick={() => onChange(multiple ? items.filter(other => other !== item) : null)}>
            <X className="size-3.5" aria-hidden />
          </button>
        </div>)}
    </div>}
  </div>;
}
function QueuedPromptPreview({ prompt, disabled, editDisabled, onGuide, onDelete, onEdit }: {
  prompt: QueuedPrompt; disabled: boolean; editDisabled: boolean;
  onGuide: () => void; onDelete: () => void; onEdit: () => void;
}) {
  const { t } = useTranslation();
  const label = t("thread.composer.queued.label");
  const editLabel = t("thread.composer.queued.edit");
  const quotes = quoteItems(prompt.quotedContext ?? null).map(item => item.text.trim()).filter(Boolean);
  const filenames = prompt.images?.map(image => image.name).filter(Boolean).join(", ");
  const autoPaused = prompt.autoPaused === true;
  const button = { type: "button", variant: "ghost", size: "icon", disabled } as const;
  const iconClass = "h-7 w-7 shrink-0 rounded-full text-muted-foreground";
  return <div role="group" data-state="enter" data-auto-paused={autoPaused ? "true" : undefined}
    className={cn(
      "composer-status-strip relative z-20 mx-3 mt-3 overflow-hidden rounded-floating border bg-popover/90 p-1.5",
      autoPaused ? "border-dashed border-foreground/20 dark:border-white/20" : "border-black/[0.05] dark:border-white/[0.08]",
      "shadow-[0_10px_28px_rgba(15,23,42,0.07)] backdrop-blur-md dark:bg-popover/90 dark:shadow-[0_14px_34px_rgba(0,0,0,0.30)]",
    )}
    style={{ "--composer-strip-max-height": "224px" } as CSSProperties} aria-label={label}>
    <div className="flex min-w-0 items-center gap-1 px-1 pb-1">
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="truncate text-[11.5px] font-semibold text-foreground/75">{label}</span>
        {autoPaused && <span data-testid="queued-prompt-paused-badge"
          className="inline-flex shrink-0 items-center rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">
          {t("thread.sessionInfo.next.disabled")}
        </span>}
      </span>
      <Button {...button} size="sm" onClick={onGuide}
        className="h-7 shrink-0 rounded-full ps-2.5 pe-3 text-[11.5px] font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground dark:hover:bg-white/[0.07]">
        <CornerDownRight className="me-1 h-3 w-3" aria-hidden />
        {t("thread.composer.queued.guide")}
      </Button>
      <Button {...button} disabled={disabled || editDisabled} aria-label={editLabel} title={editLabel}
        className={cn(iconClass, "hover:text-foreground")} onClick={onEdit}>
        <EditIcon className="h-3.5 w-3.5" aria-hidden />
      </Button>
      <Button {...button} aria-label={t("thread.composer.queued.delete")} className={cn(iconClass, "hover:text-destructive")} onClick={onDelete}>
        <Trash2 className="h-3 w-3" aria-hidden />
      </Button>
    </div>
    <div className="max-h-40 overflow-y-auto px-2 pb-1 text-[13px]">
      <Scrollbar compact />
      {quotes.length > 0 && <div data-testid="queued-prompt-quote" aria-label={t("thread.composer.quotedContext")}
        className="mb-1.5 flex items-start gap-1.5 border-s-2 border-muted-foreground/30 ps-2 text-xs text-muted-foreground">
        <Quote className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 line-clamp-2 whitespace-pre-wrap break-words">
          {quotes.length === 1 ? quotes[0] : `${t("message.quoteCount", { count: quotes.length })}: ${quotes[0]}`}
        </span>
      </div>}
      <p className="whitespace-pre-wrap break-words font-medium leading-relaxed text-foreground/88">
        {prompt.text.trim() || filenames || "File attachment"}
      </p>
      {prompt.text && prompt.images?.length ? <p className="mt-1 break-words text-xs text-muted-foreground">{filenames}</p> : null}
    </div>
  </div>;
}
function ComposerInlineReferenceOverlay({ overlayRef, segments, slashCommand, isHero, isComposing, className, ghostRange }: {
  overlayRef: Ref<HTMLDivElement>; segments: InlineReferenceSegment[]; slashCommand: string | null;
  isHero: boolean; isComposing: boolean; className: string; ghostRange?: TextRange | null;
}) {
  let offset = 0;
  const occurrences = new Map<string, number>();
  return <div ref={overlayRef} aria-hidden className={cn(
    className,
    "composer-inline-overlay pointer-events-none absolute inset-0 z-0 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words text-foreground",
    // Native IME selection backgrounds can be opaque and cover the mirrored glyphs.
    isComposing && "z-20",
  )}>
    {segments.map((segment, index) => {
      const start = offset;
      offset += segment.text.length;
      if (segment.kind === "text") {
        const bang = index === 0 ? /^(\s*)!/.exec(segment.text) : null;
        const slash = start === 0 && slashCommand ? /^(\s*)(\/\S+)/.exec(segment.text) : null;
        return <span key={`text-${index}`}>{bang ? <>
          {bang[1]}
          <InlineTokenHighlight testId="composer-shell-prefix" className="font-normal" color={INLINE_REFERENCE_HIGHLIGHT_COLOR}>
            <span className="opacity-90">!</span>
          </InlineTokenHighlight>
          {segment.text.slice(bang[0].length)}
        </> : slash ? <>
          {slash[1]}
          <SlashCommandText command={slash[2]} testId="composer-slash-command" />
          {segment.text.slice(slash[0].length)}
        </> : segment.text}</span>;
      }
      if (segment.kind === "skill") {
        return <SkillReferenceToken key={`skill-${segment.name}-${index}`} name={segment.name}
          testId={`composer-skill-reference-${segment.name.toLowerCase()}`} />;
      }
      const isGhost = ghostRange?.start === start && ghostRange.end === offset;
      const identity = `${segment.kind}-${segment.kind === "attachment" ? segment.text : segment.kind === "cli"
        ? segment.app.name : segment.kind === "mcp" ? segment.preset.name : segment.mention.session_key}`;
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      return <span key={`${identity}-${occurrence}`} data-testid={isGhost ? "composer-session-drag-preview" : undefined}
        className={cn(isGhost && "opacity-45 transition-opacity duration-100")}>
        <CapabilityMentionToken segment={segment} variant="composer" isHero={isHero} />
      </span>;
    })}
    {segments.at(-1)?.text.endsWith("\n") ? "\u200b" : null}
  </div>;
}
function ComposerAttachmentTray({ images, chipRefs, anchored, draggable, removeChip, upload, motionAllowed, t }: {
  images: AttachedImage[]; chipRefs: React.MutableRefObject<Map<string, HTMLButtonElement>>;
  anchored: ReturnType<typeof boundAnchors>; draggable: boolean; removeChip: (image: AttachedImage) => void;
  upload: ReturnType<typeof useComposerValidation>["upload"]; motionAllowed: boolean; t: TFunction;
}) {
  const label = t("thread.composer.remove");
  return <div className="flex flex-wrap items-start gap-2 px-3 pt-3" aria-label={t("thread.composer.attachImage")}>
    <AnimatePresence mode="popLayout" initial={false}>
      {images.map(image => {
        const { id, file, kind, status, previewUrl } = image;
        const ref = anchored.find(item => matchesAttachment(item, image));
        const sizeLabel = status === "ready" && image.normalized && image.encodedBytes
          ? t("thread.composer.normalizedSizeHint", { orig: formatBytes(file.size), current: formatBytes(image.encodedBytes) })
          : formatBytes(file.size);
        const error = status === "error" && image.error ? upload(image.error, file.size, kind) : null;
        const layout = kind === "file" ? "compact" : "square";
        const action = <button type="button" onClick={() => removeChip(image)}
          ref={el => { if (el) chipRefs.current.set(id, el); else chipRefs.current.delete(id); }}
          onKeyDown={event => {
            if (!["Delete", "Backspace", "Enter", " "].includes(event.key)) return;
            event.preventDefault();
            removeChip(image);
          }}
          aria-label={label} aria-description={file.name} title={label}
          className={cn(attachmentCardActionClassName, "group/remove focus-visible:bg-black/50 focus-visible:ring-white")}>
          <span className="grid h-5 w-5 place-items-center rounded-full bg-black/65 text-white group-hover/remove:bg-black/80">
            <X className="h-3 w-3" aria-hidden />
          </span>
        </button>;
        return <m.div key={id} layout={motionAllowed ? "position" : false}
          initial={motionAllowed ? { opacity: 0, scale: 0.94 } : false} animate={{ opacity: 1, scale: 1 }}
          exit={motionAllowed ? { opacity: 0, scale: 0.9 } : undefined}
          transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}>
          <div className={cn("flex max-w-full shrink-0 flex-col gap-1", kind === "file" ? "w-44" : "w-24")} data-testid="composer-chip"
            draggable={draggable && !error}
            onDragStart={event => { event.dataTransfer.effectAllowed = "copy"; event.dataTransfer.setData(ATTACHMENT_DRAG_TYPE, id); }}>
            <AttachmentCard buttonId={`attachment-info-${id}`} name={file.name} description={sizeLabel} invalid={!!error} layout={layout} action={action}>
              {kind === "image" && status !== "error" && previewUrl
                ? <img src={previewUrl} alt={file.name} loading="eager" draggable={false} className="h-full w-full object-cover" />
                : <AttachmentTypeFace name={file.name} kind={kind} layout={layout} displayName={file.name} subtitle={sizeLabel} />}
              {ref && !image.local && <span className="absolute bottom-1 start-1 rounded-md bg-black/70 px-1.5 py-0.5 text-[11px] font-medium leading-tight text-white">#{ref.number}</span>}
              {status === "encoding" && <span className="absolute inset-0 flex items-center justify-center bg-background/60" aria-label={t("thread.composer.encoding")}>
                <LoadingRing className="h-4 w-4" />
              </span>}
            </AttachmentCard>
            {error && <span className="break-words text-center text-[11px] leading-4 text-destructive">{error}</span>}
          </div>
        </m.div>;
      })}
    </AnimatePresence>
  </div>;
}
function ActionHint({ children, content }: { children: React.ReactElement; content: ReactNode }) {
  return <TooltipProvider>
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      {typeof content === "string" ? <TooltipContent>{content}</TooltipContent> : content}
    </Tooltip>
  </TooltipProvider>;
}
function VoiceRecordingMeter({ isHero, recording }: { isHero: boolean; recording: VoiceRecording }) {
  const { t } = useTranslation();
  const { levels, elapsedLabel } = useVoiceRecordingMeter(recording);
  return <div className={cn("mx-1 flex min-w-0 flex-1 items-center gap-2 text-neutral-700 dark:text-white", isHero ? "h-8" : "h-9")}
    aria-live="polite" aria-label={t("thread.composer.voice.recordingStatus", { time: elapsedLabel, defaultValue: `Recording ${elapsedLabel}` })}>
    <span className="flex h-5 min-w-0 flex-1 items-center justify-between overflow-hidden" aria-hidden>
      {levels.map((height, index) => <span key={index} style={{ height }}
        className="w-[2px] rounded-full bg-current opacity-85 transition-[height] duration-100 ease-out motion-reduce:transition-none" />)}
    </span>
    <span className="min-w-[2.1rem] text-right text-[12px] font-medium tabular-nums text-muted-foreground">
      <RollingNumber value={elapsedLabel} />
    </span>
  </div>;
}
type ModelControls = Pick<ComponentProps<typeof ModelPresetBadge>,
  "modelDetail" | "modelPreset" | "modelPresets" | "modelOptionsControl" | "onManageModels">;
type CommandSources = Partial<Omit<CommandContext, "locale" | "t">>;
interface ThreadComposerProps extends ComposerValidationProps, CommandSources, ModelControls {
  cliApps?: CliAppInfo[]; mcpPresets?: McpPresetInfo[]; sessions?: readonly ChatSummary[];
  onSend: SendMessage; disabled?: boolean; autoFocus?: boolean; onNavigationFocus?: () => void;
  placeholder?: string; inputAriaLabel?: string; targetPaneControl?: ReactNode; expandable?: boolean;
  narrow?: boolean; activeTurnId?: string | null; completedTurnIds?: readonly string[];
  onModelMenuOpenChange?: (open: boolean) => void; onModelPresetChange?: (name: string) => void | Promise<void>;
  modelProvider?: string | null; modelProviderLabel?: string | null; renderContextUsage?: ComposerUsageControl;
  footerGoal?: ReactNode; selectionToolbarRef?: (node: HTMLDivElement | null) => void; variant?: "thread" | "hero";
  withOverview?: boolean; onMentionSearch?: () => void; onCancelSend?: () => void; stopPending?: boolean;
  stopHint?: string; surfaceRef?: Ref<HTMLDivElement>;
  onTranscribeAudio?: (dataUrl: string, options?: { durationMs?: number }) => Promise<string>;
  onInspectAttachment?: (path: string) => Promise<LocalAttachment>; workspaceScope?: WorkspaceScopePayload | null;
  workspaceControlsHidden?: boolean; workspacePickerLayoutAnchor?: HTMLElement | null; hostOnline?: boolean;
  workspaceDefaultScope?: WorkspaceScopePayload | null; workspaceControls?: WorkspacesPayload["controls"] | null;
  workspaceScopeDisabled?: boolean; workspaceProjectLocked?: boolean; workspaceError?: string | null;
  onFavoriteWorkspaceProject?: (path: string, pinned: boolean) => Promise<ProjectDirectory[]>;
  onResolveWorkspaceProject?: (path: string) => Promise<ProjectDirectory>;
  onLoadWorkspaceProjects?: () => Promise<WorkspacesPayload>;
  onBrowseWorkspaceDirectories?: (path: string, query: string, showHidden: boolean) => Promise<WorkspaceDirectoriesPayload>;
  onWorkspaceScopeChange?: (scope: WorkspaceScopePayload) => void; pendingQueueKey?: string | null;
  temporaryQueueChatId?: string; draftStore?: ComposerDraftStore; persistDraft?: boolean;
  transcriptionProvider?: string | null; quotedContext?: DraftQuotes; onRevealQuote?: (quote: DraftQuote) => void;
  focusRequest?: number; onQuotedContextChange?: (value: DraftQuotes) => void;
}
export const ThreadComposer = memo(function ThreadComposer(props: ThreadComposerProps) {
  const {
    draftKey, draftStore, persistDraft = false, quotedContext = null, onQuotedContextChange, onSend, disabled,
    isStreaming = false, activeTurnId = null, completedTurnIds, pendingQueueKey = null, temporaryQueueChatId,
    onCancelSend, onStop, stopHint, stopPending = false, connectionOffline = false, ingressLimits = null,
    onInspectAttachment, onTranscribeAudio, modelLabel, modelNeedsSetup = false, onModelBadgeClick,
    onModelPresetChange, workspaceScope = null, workspaceDefaultScope = null, workspaceControls = null,
    workspaceControlsHidden, workspaceError, onWorkspaceScopeChange, onLoadWorkspaceProjects,
    onResolveWorkspaceProject, onFavoriteWorkspaceProject, onBrowseWorkspaceDirectories, autoFocus = true,
    onNavigationFocus, focusRequest, surfaceRef, expandable = true, placeholder, withOverview, footerGoal,
    slashCommands = [], skills = [], cliApps = EMPTY_LIST, mcpPresets = EMPTY_LIST, sessions = EMPTY_LIST,
  } = props;
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const composerSurfaceRef = useRef<HTMLDivElement | null>(null);
  const assignComposerSurfaceRef = useCallback((node: HTMLDivElement | null) => {
    composerSurfaceRef.current = node;
    if (typeof surfaceRef === "function") surfaceRef(node);
    else if (surfaceRef && "current" in surfaceRef) (surfaceRef as { current: HTMLDivElement | null }).current = node;
  }, [surfaceRef]);
  useLiquidGlass(composerSurfaceRef, { rim: "diagonal", refract: false });
  const [initialDraft] = useState(() => draftKey ? draftStore?.get(draftKey, persistDraft) : undefined);
  const [draft, setDraft] = useState<AnchoredDraft>(() => ({ value: initialDraft?.text ?? "", anchors: initialDraft?.anchors ?? [] }));
  const { value, anchors } = draft;
  const [sendPending, setSendPending] = useState(false);
  const [modelSwitchPending, setModelSwitchPending] = useState(false);
  const scopeIdentity = `${workspaceScope?.project_path ?? ""}:${workspaceScope?.access_mode ?? ""}`;
  const [pathInspection, setPathInspection] = useState<{ scope: string; range: PastedPathRange; attachment?: LocalAttachment } | null>(null);
  const pendingPath = useRef<PastedPathRange | null>(null);
  const cancelPathInspection = useCallback(() => {
    if (!pendingPath.current) return;
    pendingPath.current = null;
    setPathInspection(null);
  }, []);
  useEffect(() => () => { pendingPath.current = null; }, []);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  const [workspaceErrorAttempt, setWorkspaceErrorAttempt] = useState(0);
  const connectionOfflineRef = useRef(connectionOffline);
  connectionOfflineRef.current = connectionOffline;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaId = useId();
  const focusTextarea = useCallback(() => { requestAnimationFrame(() => textareaRef.current?.focus()); }, []);
  const showToast = useToast();
  const {
    reportError, validatePrompt, maxTextBytes, textTooLargeMessage, upload,
    isUserShell, requiresModelSetup, offlineBlocked, modelSetupAttempt, blockedAction,
  } = useComposerValidation(t, focusTextarea, scopeIdentity, value, props);
  const editorLocked = !!disabled || sendPending;
  const deliveryLocked = editorLocked || modelSwitchPending || stopPending;
  const queue = useQueuedPrompt(pendingQueueKey, { isStreaming, activeTurnId, completedTurnIds }, {
    disabled: deliveryLocked, onSend, validate: validatePrompt, onSendAttempt: focusTextarea,
  }, temporaryQueueChatId);
  const { prompt: queuedPrompt, sending, error: queueError } = queue.snapshot;
  const interactionDisabled = editorLocked || sending;
  const sendDisabled = deliveryLocked || sending;
  useEffect(() => { if (queueError) reportError(queueError); }, [queueError, reportError]);
  const [dismissed, setDismissed] = useState<DismissedPalette>(null);
  const [cursorPosition, setCursorPosition] = useState(0);
  const hasTouchPrimaryPointer = useMediaQuery("(hover: none) and (pointer: coarse)");
  const hasCoarsePointer = useMediaQuery("(pointer: coarse)");
  const viewportMobileControls = useMediaQuery("(max-width: 639px)");
  const mobileWorkspaceControls = props.narrow || viewportMobileControls;
  const isHero = props.variant === "hero";
  const mobileInlineThread = mobileWorkspaceControls && !isHero;
  const {
    formRef, mentionOverlayRef, compactControls, narrowUsageControls, placeholderMeasureRef, resolvedPlaceholder,
    displayedPlaceholder, nativeDraftSizing, draftExpanded, draftOverflows, draftResizeLabel, toggleDraftSize, syncDraft,
  } = useComposerSizing(textareaRef, expandable, placeholder, t);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const queueScope = pendingQueueKey ?? temporaryQueueChatId;
  const previousQueueScope = useRef(queueScope);
  const showProjectPicker = !workspaceControlsHidden && !props.workspaceProjectLocked && !!workspaceDefaultScope
    && !!onWorkspaceScopeChange && !!onLoadWorkspaceProjects && !!onBrowseWorkspaceDirectories
    && !!onResolveWorkspaceProject && !!onFavoriteWorkspaceProject && workspaceControls?.can_change_project !== false;
  useEffect(() => { if (!showProjectPicker) setWorkspacePickerOpen(false); }, [showProjectPicker]);
  const beginWorkspaceError = useToastAttempt(
    workspaceError && !workspacePickerOpen ? `${draftKey}:${workspaceError}:${workspaceErrorAttempt}` : "workspace-ok",
  );
  useEffect(() => {
    if (workspaceError && !workspacePickerOpen) beginWorkspaceError().show?.({ message: workspaceError, tone: "error", dedupeKey: "composer-workspace-error" });
  }, [beginWorkspaceError, workspaceError, workspacePickerOpen]);
  // Attachments & draft restoration
  const motionAllowed = useMotionAllowed();
  const attachments = useAttachedImages({ ingressLimits });
  const { images, enqueue, addLocal, remove: removeAttachment, clear, restoreReadyImages, encoding: encodingFiles, full } = attachments;
  const restoredDraftAttachments = useRef(false);
  const [draftAttachmentsReady, setDraftAttachmentsReady] = useState(!initialDraft?.attachments.length);
  useLayoutEffect(() => {
    if (restoredDraftAttachments.current) return;
    restoredDraftAttachments.current = true;
    for (const attachment of initialDraft?.attachments ?? []) {
      if ("file" in attachment) enqueue([attachment.file], { restoringDraft: true, id: attachment.id });
      else addLocal(attachment, { restoringDraft: true });
    }
    setDraftAttachmentsReady(true);
  }, [enqueue, addLocal, initialDraft]);
  const addFiles = useCallback((files: File[]) => {
    if (interactionDisabled || !files.length) return [];
    const { accepted, rejected } = enqueue(files);
    if (!rejected.length) return accepted;
    const { reason, file } = rejected[0];
    const extra = rejected.length > 1 ? `(${t("message.agentActivity.moreFiles", { count: rejected.length - 1 })})` : "";
    reportError(upload(reason, file.size, acceptedAttachmentKind(file)), [file.name.trim(), extra].filter(Boolean).join(" ") || undefined);
    return accepted;
  }, [enqueue, upload, interactionDisabled, reportError, t]);
  const onFilePick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    addFiles(files);
  };
  const inspectingPath = pathInspection !== null;
  useEffect(() => {
    if ((!autoFocus && !onNavigationFocus) || interactionDisabled || hasTouchPrimaryPointer || (workspaceError && showProjectPicker)) return;
    const el = textareaRef.current;
    if (!el) return;
    return onNextFrame(() => {
      if (onNavigationFocus || el.ownerDocument.activeElement === el.ownerDocument.body) {
        el.focus({ preventScroll: true });
        onNavigationFocus?.();
      }
    });
  }, [autoFocus, hasTouchPrimaryPointer, interactionDisabled, onNavigationFocus, showProjectPicker, workspaceError]);
  useEffect(() => {
    if (focusRequest && !interactionDisabled) return onNextFrame(() => textareaRef.current?.focus());
  }, [focusRequest, interactionDisabled]);
  const normalizedQuotedContext = useMemo(() => quoteText(quotedContext), [quotedContext]);
  const readyImages = useMemo(() => readyImagesToQueuedImages(images.filter(img =>
    img.status === "ready" && (typeof img.dataUrl === "string" || !!img.local),
  )), [images]);
  const attachmentsBlocked = encodingFiles || images.some(img => img.status === "error");
  // Search, commands, mentions & anchored attachments
  const search = useComposerSearch(value, cursorPosition, interactionDisabled, isUserShell, dismissed, props.onMentionSearch);
  const commands = useComposerCommands(search, { slashCommands, skills, isStreaming, onStop, modelLabel, goalState: props.goalState, locale, t });
  const [boundSessionMentions, setBoundSessionMentions] = useState<SessionMention[]>(initialDraft?.sessionMentions ?? []);
  const availableMentions = useMemo(() => sessions.flatMap(session => session.handle ? [{
    id: session.handle.id, name: session.handle.name, session_key: session.key,
    title: session.title?.trim() || session.preview.trim(),
  }] : []), [sessions]);
  const mentionCatalog = useMemo(() => [...availableMentions, ...boundSessionMentions], [availableMentions, boundSessionMentions]);
  const anchored = useMemo(() => anchors.length ? boundAnchors(value, anchors, readyImagesToQueuedImages(images)) : [], [value, anchors, images]);
  const mentionSegments = useMemo<CapabilityMentionSegment[]>(() => isUserShell ? [{ kind: "text", text: value }]
    : splitRanges(value, anchored).flatMap<CapabilityMentionSegment>(({ text, ref }) => ref
      ? [{ kind: "attachment", text, badge: "uploadId" in ref ? { kind: images[ref.index].kind, number: ref.number } : undefined }]
      : splitCapabilityMentionSegments(text, cliApps, mcpPresets, mentionCatalog)),
  [anchored, cliApps, images, isUserShell, mcpPresets, mentionCatalog, value]);
  const payload = useMemo(() => activeMentions(mentionSegments), [mentionSegments]);
  const activeSessionMentions = payload.sessionMentions;
  useLayoutEffect(() => {
    if (activeSessionMentions.length !== boundSessionMentions.length
      || activeSessionMentions.some((item, index) => item !== boundSessionMentions[index])) setBoundSessionMentions(activeSessionMentions);
  }, [activeSessionMentions, boundSessionMentions]);
  const insertableMentions = useMemo(() => availableMentions.filter(mention => {
    const match = activeSessionMentions.find(item => item.name.toLowerCase() === mention.name.toLowerCase());
    return !match || match.session_key === mention.session_key;
  }), [activeSessionMentions, availableMentions]);
  const mentionOptions = useMemo(
    () => search.mention?.query === undefined ? [] : mentionCandidates(search.mention.query, insertableMentions, mentionCatalog, cliApps, mcpPresets),
    [search.mention?.query, insertableMentions, mentionCatalog, cliApps, mcpPresets],
  );
  const editMentionInput = useCallback((edit: ComposerInputEdit, fromHistory = false) => {
    setDraft({ value: edit.value, anchors: fromHistory ? edit.anchors.filter(r => images.some(i => matchesAttachment(r, i))) : edit.anchors });
    setDismissed(null);
    setCursorPosition(edit.cursor);
  }, [images]);
  const mentionInput = useComposerMentionInput({
    segments: mentionSegments, anchors, inputRef: textareaRef, onEdit: editMentionInput, resetKey: queueScope,
  });
  const hasComposerContent = mentionInput.value.trim().length > 0 || readyImages.length > 0;
  const ready = hasComposerContent && !sendDisabled && !requiresModelSetup && !attachmentsBlocked;
  const canSend = ready && !offlineBlocked;
  const canQueueGuidance = ready && isStreaming && !isUserShell
    && (slashCommands.length > 0 ? !isRegisteredSlashCommand(value, slashCommands) : !value.trimStart().startsWith("/"));
  const { rawSelection, rawOffset, replace: replaceMentionInput } = mentionInput;
  // Attachment tray, clipboard drop & pasted local paths
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());
  const inlineAttachments = !mentionInput.isComposing && !isUserShell;
  const clipboard = useClipboardAndDrop(interactionDisabled, inlineAttachments, (files, position, existing) => {
    const added = existing ? images.filter(image => image.id === existing) : addFiles(files);
    if (position === undefined || !added.length) return;
    const offset = position === "paste" ? rawSelection() : rawOffset(position);
    let range = typeof offset === "number" ? { start: offset, end: offset } : offset;
    let next = draft;
    for (const image of added) {
      const edit = replaceRange(next, range, image.local ?? { uploadId: image.id, name: image.file.name });
      next = edit;
      range = { start: edit.cursor, end: edit.cursor };
    }
    replaceMentionInput({ ...next, cursor: range.end });
  });
  function removeChip(image: AttachedImage) {
    const removed = anchored.filter(ref => matchesAttachment(ref, image));
    if (removed.length) {
      const next = removed.reduceRight((current, ref) => replaceRange(current, ref, ""), draft);
      replaceMentionInput({ ...next, cursor: removed[0].start }, { preserveFocus: true });
    }
    const { nextFocusId } = removeAttachment(image.id);
    requestAnimationFrame(() => ((nextFocusId ? chipRefs.current.get(nextFocusId) : null) ?? textareaRef.current)?.focus());
  }
  const { isDragging, onPaste: onAttachmentPaste, caret } = clipboard;
  function onPaste(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    onAttachmentPaste(event);
    if (event.defaultPrevented || interactionDisabled || isUserShell || !onInspectAttachment) return;
    const raw = event.clipboardData.getData("text/plain");
    const path = pastedFilePath(raw);
    if (!path) return;
    event.preventDefault();
    const selection = rawSelection();
    const pasted = replaceRange(draft, selection, raw);
    const range = new PastedPathRange(pasted.value, { start: selection.start, end: pasted.cursor });
    pendingPath.current = range;
    replaceMentionInput(pasted);
    setPathInspection({ scope: scopeIdentity, range });
    void onInspectAttachment(path).then(
      attachment => { if (pendingPath.current === range) setPathInspection({ scope: scopeIdentity, range, attachment }); },
      (error: unknown) => {
        if (pendingPath.current !== range) return;
        cancelPathInspection();
        if (error && typeof error === "object" && (error as { status?: unknown }).status === 403) {
          showToast?.({ message: t("thread.composer.pasteOutsideWorkspace"), tone: "info", dedupeKey: "composer-paste-outside-workspace" });
        }
      },
    );
  }
  useLayoutEffect(() => {
    if (!pathInspection) return;
    const cursor = rawSelection().start;
    const bounds = !isUserShell && pathInspection.scope === scopeIdentity && pathInspection.range.update(draft.value, cursor);
    if (!bounds) return cancelPathInspection();
    if (!pathInspection.attachment || mentionInput.isComposing) return;
    const file = pathInspection.attachment;
    if (images.some(img => img.local?.path === file.path) || !addLocal(file)) {
      replaceMentionInput(replaceRange(draft, bounds, file, cursor), { preserveFocus: true });
    }
    cancelPathInspection();
  }, [addLocal, cancelPathInspection, draft, images, isUserShell, mentionInput.isComposing, pathInspection, rawSelection, replaceMentionInput, scopeIdentity]);
  // Only IME composition can have uncommitted text. The normal draft is already raw.
  const draftText = mentionInput.isComposing ? mentionInput.segments.map(segment => segment.text).join("") : value;
  useLayoutEffect(() => {
    // The hero keeps its editor while a chat ID is assigned. Reset instead of
    // persisting the old editor's contents under the new key.
    if (previousQueueScope.current !== queueScope) {
      previousQueueScope.current = queueScope;
      cancelPathInspection();
      editMentionInput({ value: "", anchors: [], cursor: 0 });
      setBoundSessionMentions([]);
      clear();
      return;
    }
    if (!draftKey || !draftStore || !draftAttachmentsReady) return;
    saveDraft(draftStore, draftKey, {
      text: draftText, ...(anchors.length ? { anchors } : {}),
      attachments: images.flatMap((image): ComposerDraft["attachments"] => (
        image.local ? [image.local] : image.file instanceof File ? [{ file: image.file, id: image.id }] : []
      )),
      sessionMentions: activeSessionMentions, quotedContext,
    }, persistDraft);
  }, [activeSessionMentions, anchors, draftAttachmentsReady, draftKey, draftStore, images, persistDraft, quotedContext,
    draftText, queueScope, cancelPathInspection, clear, editMentionInput]);
  useEffect(() => { if (draftKey && draftStore && persistDraft) return () => draftStore.flush(draftKey); }, [draftKey, draftStore, persistDraft]);
  function handleStop() { queue.pause(); onStop?.(); }
  function chooseCommand(item: SkillPaletteItem | SlashPaletteCommand, intent: "complete" | "confirm" = "confirm") {
    const { command } = item;
    const activeStop = command === "/stop" && isStreaming && !!onStop;
    if (!activeStop) commands.recordSlashRecent(command);
    if (activeStop && intent === "confirm") {
      handleStop();
      setDraft({ value: "", anchors: [] });
    } else if ("name" in item && search.skillQuery) {
      const range = search.skillQuery;
      replaceMentionInput(replaceRange(draft, range, command + (value[range.end] === " " ? "" : " ")));
    } else {
      setDraft({ value: "argHint" in item && item.argHint ? `${command} ` : command, anchors: [] });
    }
    setDismissed("command");
    if (intent === "confirm") focusTextarea();
  }
  function insertMention(name: string, range: TextRange) {
    replaceMentionInput(mentionInsertion(draft, name, range));
    setDismissed("mention");
    focusTextarea();
  }
  const { menu, onPaletteKeyDown, paletteBeside, maxHeight, aria } = useComposerPalette(
    formRef, isHero, commands, search.mention, mentionOptions, setDismissed, chooseCommand, insertMention,
  );
  useLayoutEffect(() => syncDraft(mentionInput.value, mentionInput.isComposing), [syncDraft, mentionInput.value, mentionInput.isComposing]);
  // Voice input
  const appendTranscription = useCallback((text: string) => {
    const transcript = text.trim();
    if (!transcript) return;
    setDraft(current => {
      if (!current.value.trim()) return { value: transcript, anchors: [] };
      const end = current.value.length;
      return replaceRange(current, { start: end, end }, /\s$/.test(current.value) ? transcript : " " + transcript);
    });
    setDismissed(null);
    focusTextarea();
  }, [focusTextarea]);
  const transcribeAudio = useMemo<ThreadComposerProps["onTranscribeAudio"]>(() => onTranscribeAudio && (
    (dataUrl, options) => connectionOfflineRef.current ? Promise.reject(new Error("offline")) : onTranscribeAudio(dataUrl, options)
  ), [onTranscribeAudio]);
  const {
    recorder: voiceRecorder, shortcutLabel: voiceShortcutLabel, shortcutAria: voiceShortcutAria, canSendQueuedPrompt,
  } = useComposerVoiceInput({
    disabled: interactionDisabled || connectionOffline, hostRef: formRef, scopeKey: pendingQueueKey ?? draftKey,
    onTranscribeAudio: transcribeAudio, onTranscript: appendTranscription, wantsWav: props.transcriptionProvider === "xiaomi_mimo",
  });
  // Session drag-drop preview & inline reference segments
  const [dragPreview, setDragPreview] = useState<(TextRange & { mention: SessionMention }) | null>(null);
  useEffect(() => {
    if (!dragPreview) return;
    const clearPreview = () => setDragPreview(null);
    document.addEventListener("dragend", clearPreview);
    return () => document.removeEventListener("dragend", clearPreview);
  }, [dragPreview]);
  function handleSessionDrag(event: DragEvent, fallback: (event: DragEvent) => void, drop = false) {
    const transfer = event.dataTransfer;
    if (!hasDraggedSession(transfer)) return fallback(event);
    const key = readDraggedSession(transfer) ?? (drop ? dragPreview?.mention.session_key : undefined);
    const mention = !interactionDisabled && insertableMentions.find(item => item.session_key === key);
    if (drop) {
      event.preventDefault();
      setDragPreview(null);
      if (mention) insertMention(mention.name, dragPreview ?? rawSelection());
    } else if (!mention) {
      transfer.dropEffect = "none";
      setDragPreview(null);
    } else {
      event.preventDefault();
      transfer.dropEffect = "copy";
      const { start, end } = rawSelection();
      setDragPreview(current => current?.mention.session_key === mention.session_key && current.start === start && current.end === end
        ? current : { mention, start, end });
    }
  }
  const sessionDragPreview = dragPreview && mentionInsertion(draft, dragPreview.mention.name, dragPreview);
  const inlineSegments = useMemo(() => {
    const source = sessionDragPreview ? splitCapabilityMentionSegments(sessionDragPreview.value, cliApps, mcpPresets, mentionCatalog) : mentionInput.segments;
    return isUserShell ? source : withSkillReferences(source);
  }, [sessionDragPreview?.value, cliApps, mcpPresets, mentionCatalog, mentionInput.segments, isUserShell]);
  const slashCommand = matchingSlashCommand(sessionDragPreview?.value ?? draftText, slashCommands);
  const hasInlineDecorations = isUserShell || slashCommand !== null || inlineSegments.some(segment => segment.kind !== "text");
  // Submission & keyboard handling
  const prompt: QueuedPromptContent = {
    text: value, ...(anchors.length ? { anchors } : {}), images: readyImages,
    ...(quotedContext ? { quotedContext } : {}), ...payload,
  };
  function resetEditor(restoreFocus: boolean, preserveContext = false) {
    if (!preserveContext) clear();
    editMentionInput({ value: "", anchors: [], cursor: 0 });
    if (restoreFocus) focusTextarea();
    if (!preserveContext) onQuotedContextChange?.(null);
  }
  function editQueuedPrompt(pending: QueuedPromptContent) {
    cancelPathInspection();
    const next = hasComposerContent || normalizedQuotedContext ? queue.collect(prompt) : pending;
    if (!queue.clear()) return;
    replaceMentionInput({ value: next.text, cursor: next.text.length, anchors: next.anchors ?? [] });
    setBoundSessionMentions(next.sessionMentions ?? []);
    onQuotedContextChange?.(next.quotedContext ?? null);
    restoreReadyImages(next.images ?? []);
    focusTextarea();
  }
  function trackPending(kind: "model" | "send", task: Promise<void> | void) {
    if (!task) return;
    const setPending = kind === "model" ? setModelSwitchPending : setSendPending;
    setPending(true);
    void task.catch((error: unknown) => {
      if (kind === "model") queue.pause();
      reportError(error instanceof Error ? error.message
        : kind === "model" ? t("message.agentActivity.commandFailed") : "Failed to send message");
    }).finally(() => setPending(false));
  }
  const submit = () => {
    if (!hasComposerContent) return;
    if (blockedAction) return blockedAction();
    if (!canSend) return;
    cancelPathInspection();
    const plan = planSubmission(prompt, { isUserShell, isStreaming, canStop: !!onStop, slashCommands, maxTextBytes });
    if (plan.kind === "shellContext") return reportError(t("thread.composer.shell.removeContext"));
    if (plan.kind === "tooLarge") return reportError(textTooLargeMessage());
    if (plan.kind === "stop") { handleStop(); return resetEditor(true, true); }
    const merge = plan.guidance && !!queuedPrompt;
    if (plan.guidance && !merge && !validatePrompt(prompt, true)) return;
    // On a merged send the queue accepts ownership synchronously and retains failures.
    const send = merge ? () => queue.send(queue.collect(prompt), plan.options) : onSend;
    trackPending("send", sendDraft(plan, send, draftStore, draftKey, () => {
      if (!merge && hasTouchPrimaryPointer) textareaRef.current?.blur();
      if (!merge && plan.clearQueue) queue.clear();
      resetEditor(!hasTouchPrimaryPointer, plan.preserveContext);
    }));
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // WebKit can fire compositionend before the IME's Enter, leaving only keyCode 229.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || mentionInput.isComposing) return;
    mentionInput.onKeyDown(e);
    if (e.defaultPrevented || onPaletteKeyDown(e) || e.key !== "Enter" || e.shiftKey) return;
    const plain = !e.altKey && !e.ctrlKey && !e.metaKey;
    if (plain && hasCoarsePointer) return;
    e.preventDefault();
    if (canQueueGuidance) {
      if (e.repeat) return;
      cancelPathInspection();
      if (queue.enqueue(queue.collect(prompt))) resetEditor(true);
    } else if (plain && queuedPrompt && !value && !images.length) {
      if (!e.repeat && canSendQueuedPrompt()) queue.send(queuedPrompt);
    } else if (!requiresModelSetup || !e.repeat) submit();
  };
  // Primary action button, voice & workspace controls
  const { cancelPress: cancelVoicePress, recording, state: voiceState } = voiceRecorder;
  const isRecording = recording !== null;
  const showVoiceButton = !onCancelSend && Boolean(onTranscribeAudio)
    && (voiceState !== "idle" || (!hasComposerContent && images.length === 0 && !isStreaming && !modelNeedsSetup));
  useEffect(() => { if (!showVoiceButton) cancelVoicePress(); }, [cancelVoicePress, showVoiceButton]);
  const showStopButton = !!onCancelSend || (isStreaming && !!onStop && !canSend);
  const actionSize = isHero ? "h-8 w-8" : "h-9 w-9";
  const canStop = showStopButton && !onCancelSend && !interactionDisabled && !stopPending;
  useWorkspaceGuard("draft", !!(mentionInput.isComposing || value || images.length || quotedContext || queuedPrompt || voiceState !== "idle"));
  useWorkspaceCommand("stop", canStop ? handleStop : undefined);
  useWorkspaceCommand("focus", !interactionDisabled ? () => textareaRef.current?.focus() : undefined);
  const blocked = !showVoiceButton && !showStopButton && !!blockedAction;
  const actionState: ComposerActionState = showVoiceButton
    ? voiceState === "transcribing" ? "busy" : isRecording ? "recording" : "voice"
    : showStopButton ? stopPending ? "busy" : "stop" : canSend || !isStreaming ? "send" : "busy";
  const actionLabel = showVoiceButton
    ? t(isRecording ? "thread.composer.voice.stop" : voiceState === "transcribing" ? "thread.composer.voice.transcribing" : "thread.composer.tools.voice")
    : showStopButton ? t(onCancelSend ? "common.cancel" : "thread.composer.stop")
    : t(isUserShell ? "thread.composer.shell.run" : "thread.composer.send");
  const endPress = onTranscribeAudio && !blocked ? voiceRecorder.endPress : undefined;
  const primary = <Button type={showVoiceButton || showStopButton ? "button" : "submit"} size="icon"
    aria-busy={(!blocked && stopPending) || undefined}
    disabled={showVoiceButton ? voiceRecorder.buttonDisabled : showStopButton ? !onCancelSend && (interactionDisabled || stopPending) : !canSend}
    aria-label={actionLabel} aria-keyshortcuts={showVoiceButton ? voiceShortcutAria : canStop ? shortcutAria("stop") : undefined}
    onPointerDown={showVoiceButton ? voiceRecorder.beginPress : undefined} onPointerUp={endPress} onPointerCancel={endPress}
    onClickCapture={blocked ? undefined : event => {
      if (!voiceRecorder.consumeSuppressedClick()) return;
      event.preventDefault();
      event.stopPropagation();
    }}
    onClick={onCancelSend ? event => { event.preventDefault(); onCancelSend(); }
      : showVoiceButton ? voiceRecorder.handleClick : showStopButton ? handleStop : undefined}
    data-accent={!blocked && (actionState === "voice" || (actionState === "send" && !connectionOffline)) || undefined}
    data-offline-degraded={!blocked && connectionOffline && actionState === "send" ? "true" : undefined}
    className={cn(
      "composer-primary-action rounded-full bg-clip-padding border", actionClass, actionSize, blocked && "pointer-events-none",
      actionState === "stop"
        ? "border-transparent bg-foreground/[0.045] text-foreground/85 hover:bg-foreground/[0.08] hover:text-foreground disabled:text-muted-foreground/50"
        : actionState === "voice"
          ? "border-transparent bg-foreground/75 text-background hover:bg-foreground/[0.85] hover:text-background disabled:bg-foreground/[0.12] disabled:text-muted-foreground"
          : connectionOffline && !blocked
            ? "border-amber-500/40 bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
            : "border-transparent bg-foreground text-background hover:bg-foreground/90 hover:text-background disabled:border-foreground disabled:bg-foreground disabled:text-background",
      (blocked || actionState === "send") && "disabled:border-transparent disabled:bg-foreground/[0.12] disabled:text-muted-foreground",
      showVoiceButton && isRecording && "border-transparent bg-red-500 text-white hover:bg-red-500 hover:text-white",
    )}>
    {isUserShell && actionState === "send" ? <ToolRunIcon className="h-4 w-4" /> : <ComposerActionIcon state={actionState} />}
  </Button>;
  const primaryHint = () => {
    if (showVoiceButton) {
      const shortcut = voiceState === "idle" && !connectionOffline;
      const hint = t(connectionOffline ? "thread.composer.offlineBeforeSending" : "thread.composer.voice.hint");
      return <TooltipContent side="top" align="center" className={cn(
        "flex items-center gap-2 rounded-full border border-border/70 bg-popover py-1.5 text-[13px] font-medium text-popover-foreground shadow-[0_8px_24px_rgba(15,23,42,0.13)] dark:border-white/10",
        shortcut ? "ps-3.5 pe-2" : "px-3.5",
      )}>
        <span>{voiceState === "idle" ? hint : actionLabel}</span>
        {shortcut && <kbd className="rounded-full bg-muted px-2 py-0.5 font-sans text-[12px] font-semibold leading-none text-muted-foreground dark:bg-white/10">{voiceShortcutLabel}</kbd>}
      </TooltipContent>;
    }
    if (showStopButton && stopHint) return stopHint;
    if (isUserShell) return t("thread.composer.shell.run");
    if (showStopButton) return null;
    if (requiresModelSetup) return t("thread.composer.setupBeforeSending");
    if (connectionOffline) return t("thread.composer.offlineBeforeSending");
    return inspectingPath ? t("fileActions.loading") : null;
  };
  const relaxedHeroInput = isHero && images.length === 0 && !isStreaming;
  const handleWorkspaceScopeChange = useMemo(() => onWorkspaceScopeChange && ((next: WorkspaceScopePayload) => {
    if (connectionOffline && workspaceError) setWorkspaceErrorAttempt(attempt => attempt + 1);
    onWorkspaceScopeChange(next);
  }), [connectionOffline, onWorkspaceScopeChange, workspaceError]);
  const mobileOverview = withOverview && viewportMobileControls;
  const workspaceBinding = { disabled: interactionDisabled || !!props.workspaceScopeDisabled, onChange: handleWorkspaceScopeChange };
  const accessControl = workspaceScope && !workspaceControlsHidden ? <WorkspaceAccessMenu {...workspaceBinding} scope={workspaceScope} hintBoundaryRef={formRef} /> : null;
  const workspaceControl = showProjectPicker ? <WorkspaceProjectPicker {...workspaceBinding} layoutAnchor={props.workspacePickerLayoutAnchor}
    hostOnline={props.hostOnline} scope={workspaceScope} defaultScope={workspaceDefaultScope} controls={workspaceControls}
    error={workspaceError} onOpenChange={setWorkspacePickerOpen} onFavoriteProject={onFavoriteWorkspaceProject}
    onResolveProject={onResolveWorkspaceProject} onLoadProjects={onLoadWorkspaceProjects} onBrowseDirectories={onBrowseWorkspaceDirectories} /> : null;
  const modelControl = modelLabel && !isRecording ? <ModelPresetBadge label={modelLabel} modelDetail={props.modelDetail}
    modelPreset={props.modelPreset} modelPresets={props.modelPresets} modelOptionsControl={props.modelOptionsControl}
    onMenuOpenChange={props.onModelMenuOpenChange} disabled={sendDisabled}
    onPresetChange={onModelPresetChange && (name => trackPending("model", onModelPresetChange(name)))}
    onManageModels={props.onManageModels} onRequestComposerFocus={() => textareaRef.current?.focus()}
    provider={props.modelProvider} providerLabel={props.modelProviderLabel} needsSetup={modelNeedsSetup}
    setupAttempt={modelSetupAttempt} isHero={isHero && !compactControls} compactMeta={mobileInlineThread}
    iconOnly={mobileInlineThread && Boolean(footerGoal)} onClick={modelNeedsSetup ? onModelBadgeClick : undefined} /> : null;
  const metaWorkspace = mobileOverview ? null : workspaceControl;
  const metaAccess = mobileWorkspaceControls && !mobileOverview ? accessControl : null;
  const usageInMeta = mobileWorkspaceControls || narrowUsageControls;
  const usageControl = !isRecording ? props.renderContextUsage?.({ showLabel: usageInMeta, compactLabel: mobileWorkspaceControls }) : null;
  const syncCursor = () => setCursorPosition(rawSelection().start);
  const inputTextClasses = cn(
    "w-full resize-none bg-transparent text-composer [text-autospace:no-autospace]",
    mobileInlineThread ? "min-h-[36px] py-[7px] pl-[2.5rem] pr-[2.5rem] leading-[1.375]"
      : compactControls ? "min-h-[52px] px-4 pb-2 pt-3"
      : isHero ? cn("min-h-[78px] px-4 sm:px-5", relaxedHeroInput ? "pb-2 pt-[27px]" : "pb-1.5 pt-4")
      : "min-h-[50px] px-3.5 pb-1.5 pt-3 sm:px-4",
  );
  return <form ref={formRef} data-hero-draft={withOverview && value.trim() ? "" : undefined}
    data-compact-controls={compactControls ? "true" : undefined}
    data-mobile-inline-thread={mobileInlineThread ? "true" : undefined}
    data-palette-beside={paletteBeside || undefined} onSubmit={e => { e.preventDefault(); submit(); }}
    onDragEnter={event => handleSessionDrag(event, clipboard.onDragEnter)}
    onDragOver={event => handleSessionDrag(event, clipboard.onDragOver)}
    onDrop={event => handleSessionDrag(event, clipboard.onDrop, true)}
    onDragLeave={event => {
      if (!hasDraggedSession(event.dataTransfer)) return clipboard.onDragLeave(event);
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragPreview(null);
    }}
    className={cn(
      "thread-composer-form relative w-full [--composer-action-margin:0px]",
      isHero ? "px-0 [--composer-action-size:2rem] [--composer-footer-inset:0.75rem] sm:[--composer-footer-inset:1rem]"
        : "px-1 pb-0 pt-1 [--composer-action-size:2.25rem] [--composer-footer-inset:0.625rem] sm:px-0 sm:pb-1.5 sm:[--composer-footer-inset:0.75rem]",
      paletteBeside && "grid grid-cols-2 items-start gap-2 p-0",
    )}>
    {menu}
    <div ref={assignComposerSurfaceRef} style={paletteBeside ? { maxHeight, overflowY: "auto" } : undefined}
      className={cn(
        "thread-composer-surface liquid-glass-surface group/composer relative mx-auto flex w-full flex-col overflow-visible",
        paletteBeside && "col-start-1 row-start-1",
        isHero ? "max-w-[var(--composer-content-width,58rem)] rounded-prominent"
          : mobileInlineThread ? "max-w-[var(--composer-content-width,49.5rem)] rounded-[22px]"
          : "max-w-[var(--composer-content-width,49.5rem)] rounded-panel",
        interactionDisabled && "opacity-60",
        sessionDragPreview && "ring-1 ring-primary/25",
        isDragging && "ring-2 ring-primary/40 motion-reduce:ring-0 motion-reduce:border-primary",
      )}>
      {queuedPrompt && <QueuedPromptPreview prompt={queuedPrompt} disabled={sendDisabled} editDisabled={attachmentsBlocked}
        onGuide={() => queue.send(queuedPrompt)} onDelete={() => { if (queue.clear()) focusTextarea(); }}
        onEdit={() => editQueuedPrompt(queuedPrompt)} />}
      {!onCancelSend && images.length > 0 && <ComposerAttachmentTray images={images} chipRefs={chipRefs} anchored={anchored}
        draggable={inlineAttachments && !interactionDisabled} removeChip={removeChip} upload={upload} motionAllowed={motionAllowed} t={t} />}
      <AnimatedPresencePanel open={!onCancelSend && Boolean(normalizedQuotedContext)}>
        {normalizedQuotedContext ? <ComposerQuotes value={quotedContext} onReveal={props.onRevealQuote} onChange={next => {
          onQuotedContextChange?.(next);
          if (!next) focusTextarea();
        }} /> : null}
      </AnimatedPresencePanel>
      <div className="thread-composer-input relative min-w-0" data-expandable={expandable || undefined}
        data-expanded={draftExpanded || undefined} data-overflowing={draftOverflows || undefined}
        data-recording={isRecording ? "true" : undefined}>
        {placeholder === undefined && <span className="pointer-events-none invisible absolute h-0 w-0 overflow-hidden">
          <span ref={placeholderMeasureRef} aria-hidden className="inline-block whitespace-pre text-composer [text-autospace:no-autospace]">{resolvedPlaceholder}</span>
        </span>}
        {!onCancelSend && hasInlineDecorations && <ComposerInlineReferenceOverlay overlayRef={mentionOverlayRef} segments={inlineSegments}
          slashCommand={slashCommand?.command ?? null} isHero={isHero} isComposing={mentionInput.isComposing}
          className={inputTextClasses} ghostRange={sessionDragPreview?.ghostRange} />}
        <textarea id={textareaId} ref={textareaRef} value={onCancelSend ? "" : mentionInput.value}
          onChange={mentionInput.onChange}
          onCompositionStart={event => {
            if (nativeDraftSizing) event.currentTarget.style.height = `${event.currentTarget.offsetHeight}px`;
            mentionInput.onCompositionStart();
          }}
          onCompositionEnd={event => {
            if (nativeDraftSizing) event.currentTarget.style.removeProperty("height");
            mentionInput.onCompositionEnd();
          }}
          onKeyDown={onKeyDown} onKeyUp={syncCursor} onSelect={syncCursor}
          onClick={({ currentTarget: input }) => {
            syncCursor();
            const pos = input.selectionStart;
            const ref = pos === input.selectionEnd && anchored.find(r =>
              mentionInput.displayOffset(r.start) < pos && pos < mentionInput.displayOffset(r.end));
            if (ref) document.getElementById(`attachment-info-${images[ref.index].id}`)?.focus();
          }}
          onCopy={mentionInput.onCopy} onCut={mentionInput.onCut} onPaste={onPaste}
          onScroll={e => { if (mentionOverlayRef.current) mentionOverlayRef.current.scrollTop = e.currentTarget.scrollTop; }}
          rows={1} enterKeyHint={hasCoarsePointer ? "enter" : undefined}
          placeholder={sessionDragPreview ? "" : displayedPlaceholder} disabled={interactionDisabled}
          aria-label={props.inputAriaLabel ?? t("thread.composer.inputAria")} aria-keyshortcuts={shortcutAria("focus")}
          aria-description={sessionDragPreview ? undefined : resolvedPlaceholder} {...aria}
          className={cn(
            inputTextClasses,
            "relative z-10 block caret-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:outline-none disabled:cursor-not-allowed",
            hasInlineDecorations && "text-transparent selection:bg-primary/20",
          )} />
        {caret && <span aria-hidden data-testid="attachment-drop-caret"
          className="pointer-events-none absolute z-20 w-0.5 rounded-full bg-primary before:absolute before:-left-0.5 before:-top-0.5 before:size-1.5 before:rounded-full before:bg-primary"
          style={{ left: caret.left, top: caret.top, height: caret.height }} />}
        <Scrollbar viewport={textareaRef} compact />
      </div>
      {requiresModelSetup && <p role="status" className="sr-only">{modelSetupAttempt ? t("thread.composer.setupBeforeSending") : null}</p>}
      <div className={cn(
        "thread-composer-footer flex flex-nowrap items-center px-[var(--composer-footer-inset)]",
        isHero ? cn("gap-x-1.5", showProjectPicker && compactControls ? "pb-1.5" : "pb-3.5") : "gap-x-2 pb-2",
      )}>
        <div className="thread-composer-footer-primary flex min-w-0 flex-1 basis-0 items-center gap-1">
          <input ref={fileInputRef} type="file" accept={ACCEPT_ATTR} multiple hidden onChange={onFilePick} />
          <Button {...toolButton} disabled={interactionDisabled || full} aria-label={t("thread.composer.attachImage")}
            onClick={() => fileInputRef.current?.click()}>
            <AttachIcon className="h-3.5 w-3.5" />
          </Button>
          {mobileOverview ? workspaceControl : null}
          {mobileOverview || !mobileWorkspaceControls ? accessControl : null}
          {!mobileWorkspaceControls ? props.targetPaneControl : null}
          {recording ? <VoiceRecordingMeter isHero={isHero} recording={recording} /> : inspectingPath && !mobileWorkspaceControls ? <span data-testid="composer-path-inspecting" className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[11.5px] text-muted-foreground">
              <LoadingRing className="h-3 w-3 shrink-0" />
              <span className="truncate">{t("fileActions.loading")}</span>
            </span> : null}
        </div>
        <div className={cn("thread-composer-footer-actions ml-auto flex min-w-0 items-center justify-end", isHero ? "gap-1.5" : "gap-2")}>
          {showVoiceButton && (isRecording || voiceState === "transcribing") && <Button {...toolButton}
            aria-label={t("common.cancel")} title={t("common.cancel")} onClick={voiceRecorder.cancelRecording}
            className={cn(actionClass, actionSize, "shrink-0 rounded-full text-muted-foreground hover:text-foreground")}>
            <X className="h-3.5 w-3.5" aria-hidden />
          </Button>}
          {expandable && (draftExpanded || draftOverflows) && <ActionHint content={draftResizeLabel}>
            <Button {...toolButton} disabled={interactionDisabled} aria-label={draftResizeLabel}
              aria-expanded={draftExpanded} aria-controls={textareaId}
              onMouseDown={event => event.preventDefault()} onClick={toggleDraftSize}>
              <BlurMorph contentKey={draftExpanded ? "min" : "max"} variant="icon">
                {draftExpanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              </BlurMorph>
            </Button>
          </ActionHint>}
          {!mobileInlineThread ? modelControl : null}
          {!usageInMeta ? usageControl : null}
          <ActionHint content={primaryHint()}>
            {blocked ? <span data-testid={requiresModelSetup ? "composer-send-disabled-trigger" : "composer-send-offline-trigger"}
              className="inline-flex cursor-not-allowed rounded-full" onClick={blockedAction}>{primary}</span> : primary}
          </ActionHint>
        </div>
      </div>
    </div>
    {Boolean(metaWorkspace || metaAccess || footerGoal || (mobileInlineThread && modelControl) || (usageInMeta && usageControl)) && <div ref={mobileInlineThread ? props.selectionToolbarRef : undefined} className={cn(
        "thread-composer-meta mx-auto flex w-full min-w-0 items-center gap-x-2 pr-2 sm:pr-3",
        mobileWorkspaceControls ? "mt-0.5 flex-nowrap gap-x-1 pr-0" : "mt-1 flex-wrap gap-y-1",
        isHero ? "max-w-[58rem]" : "max-w-[49.5rem]",
        paletteBeside && "col-start-1 row-start-2",
      )}>
        <div className={cn("thread-composer-workspace-group flex min-w-0 items-center gap-1",
          mobileWorkspaceControls ? "flex-1" : "flex-auto max-[359px]:flex-wrap")}>
          {metaWorkspace}
          {!workspaceControl && !footerGoal && mobileInlineThread ? modelControl : null}
          {footerGoal}
        </div>
        {Boolean(metaAccess || (usageInMeta && usageControl) || ((metaWorkspace || footerGoal) && mobileInlineThread && modelControl)) && <div className={cn("ml-auto flex shrink-0 items-center gap-1", mobileWorkspaceControls && "h-7 max-w-[calc(100%-3rem)]")}>
            {(workspaceControl || footerGoal) && mobileInlineThread ? modelControl : null}
            {usageInMeta ? usageControl : null}
            {metaAccess}
          </div>}
      </div>}
  </form>;
});

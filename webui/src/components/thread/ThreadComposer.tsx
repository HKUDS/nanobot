import { AnimatedPresencePanel, BlurMorph, RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { pastedFilePath, PastedPathRange, type LocalAttachment } from "../../../../packages/client-events/attachments";
import { AttachIcon, CornerDownRight, Maximize2, Minimize2, ToolRunIcon, X } from "@/icons";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";

import { useLiquidGlass } from "@/lib/liquid-glass";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import { ComposerActionIcon, type ComposerActionState } from "@/components/thread/ComposerActionIcon";
import type { SkillPaletteItem, SlashPaletteCommand } from "./ComposerPalette";
import { ComposerAttachmentTray, useComposerAttachmentInput, useComposerAttachmentTray } from "./ComposerAttachments";
import { ComposerInlineReferenceOverlay } from "./ComposerInlineReferenceOverlay";
import { QueuedPromptPreview } from "./ComposerQueuedPromptPreview";
import { useComposerCommands, useComposerSearch, type CommandContext, type DismissedPalette } from "./useComposerCommands";
import { mentionInsertion, useComposerMentions, useComposerSessionDrop, type MentionSources } from "./useComposerMentions";
import { useComposerPalette } from "./useComposerPalette";
import { onNextFrame, useComposerSizing } from "./useComposerSizing";
import { useComposerValidation, type ComposerValidationProps } from "./useComposerValidation";
import { planSubmission, sendDraft } from "@/application/composer/submission";
import { saveDraft } from "@/application/composer/draft";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  WorkspaceAccessMenu,
  WorkspaceProjectPicker,
} from "@/components/thread/WorkspaceControls";
import { ModelPresetBadge } from "@/components/thread/ModelPresetBadge";
import type { ComposerUsageControl } from "@/components/thread/ComposerUsagePopover";
import { ACCEPT_ATTR } from "@/hooks/useAttachedImages";
import { useComposerMentionInput, type ComposerInputEdit } from "@/hooks/useComposerMentionInput";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { SendMessage } from "@/application/composer/message";
import { useComposerVoiceInput } from "@/hooks/useComposerVoiceInput";
import { useWorkspaceCommand, useWorkspaceGuard } from "@/hooks/useWorkspaceCommand";
import { shortcutAria } from "@/lib/shortcuts";
import { type VoiceRecording, useVoiceRecordingMeter } from "@/hooks/useVoiceRecorder";
import type {
  WorkspaceScopePayload,
  WorkspacesPayload,
  ProjectDirectory,
  WorkspaceDirectoriesPayload,
} from "@/lib/types";
import { isRegisteredSlashCommand, matchingSlashCommand } from "@/lib/slash-command";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import { quoteText, type ComposerDraft, type ComposerDraftStore, type DraftQuote, type DraftQuotes } from "@/lib/composer-draft";
import { ComposerQuotes } from "./ComposerQuotes";
import { matchesAttachment, replaceRange, type AnchoredDraft } from "@/lib/inline-attachments";
import {
  readyImagesToQueuedImages,
  useQueuedPrompt,
  type QueuedPrompt,
  type QueuedPromptContent,
} from "@/components/thread/useQueuedPrompt";

type ModelControls = Pick<ComponentProps<typeof ModelPresetBadge>,
  "modelDetail" | "modelPreset" | "modelPresets" | "modelOptionsControl" | "onManageModels">;
type CommandSources = Partial<Omit<CommandContext, "locale" | "t">>;

interface ThreadComposerProps extends ComposerValidationProps, MentionSources, CommandSources, ModelControls {
  onSend: SendMessage;
  disabled?: boolean;
  autoFocus?: boolean;
  onNavigationFocus?: () => void;
  placeholder?: string;
  inputAriaLabel?: string;
  targetPaneControl?: ReactNode;
  expandable?: boolean;
  narrow?: boolean;
  activeTurnId?: string | null;
  completedTurnIds?: readonly string[];
  onModelMenuOpenChange?: (open: boolean) => void;
  onModelPresetChange?: (name: string) => void | Promise<void>;
  modelProvider?: string | null;
  modelProviderLabel?: string | null;
  renderContextUsage?: ComposerUsageControl;
  footerGoal?: ReactNode;
  selectionToolbarRef?: (node: HTMLDivElement | null) => void;
  variant?: "thread" | "hero";
  withOverview?: boolean;
  onMentionSearch?: () => void;
  onCancelSend?: () => void;
  stopPending?: boolean;
  stopHint?: string;
  surfaceRef?: Ref<HTMLDivElement>;
  onTranscribeAudio?: (dataUrl: string, options?: { durationMs?: number }) => Promise<string>;
  onInspectAttachment?: (path: string) => Promise<LocalAttachment>;
  workspaceScope?: WorkspaceScopePayload | null;
  workspaceControlsHidden?: boolean;
  workspacePickerLayoutAnchor?: HTMLElement | null;
  hostOnline?: boolean;
  workspaceDefaultScope?: WorkspaceScopePayload | null;
  workspaceControls?: WorkspacesPayload["controls"] | null;
  workspaceScopeDisabled?: boolean;
  workspaceProjectLocked?: boolean;
  workspaceError?: string | null;
  onFavoriteWorkspaceProject?: (path: string, pinned: boolean) => Promise<ProjectDirectory[]>;
  onResolveWorkspaceProject?: (path: string) => Promise<ProjectDirectory>;
  onLoadWorkspaceProjects?: () => Promise<WorkspacesPayload>;
  onBrowseWorkspaceDirectories?: (path: string, query: string, showHidden: boolean) => Promise<WorkspaceDirectoriesPayload>;
  onWorkspaceScopeChange?: (scope: WorkspaceScopePayload) => void;
  pendingQueueKey?: string | null;
  temporaryQueueChatId?: string;
  draftStore?: ComposerDraftStore;
  persistDraft?: boolean;
  transcriptionProvider?: string | null;
  quotedContext?: DraftQuotes;
  onRevealQuote?: (quote: DraftQuote) => void;
  focusRequest?: number;
  onQuotedContextChange?: (value: DraftQuotes) => void;
}

const actionClass = "thread-composer-action thread-composer-round-action touch-target";
const toolButton = {
  type: "button", size: "icon", variant: "icon",
  className: `${actionClass} shrink-0 rounded-xl text-muted-foreground hover:text-foreground h-[var(--composer-action-size)] w-[var(--composer-action-size)]`,
} as const;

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
  return (
    <div
      className={cn(
        "mx-1 flex min-w-0 flex-1 items-center gap-2 text-neutral-700 dark:text-white",
        isHero ? "h-8" : "h-9",
      )}
      aria-live="polite"
      aria-label={t("thread.composer.voice.recordingStatus", { time: elapsedLabel, defaultValue: `Recording ${elapsedLabel}` })}
    >
      <span className="flex h-5 min-w-0 flex-1 items-center justify-between overflow-hidden" aria-hidden>
        {levels.map((height, index) => (
          <span
            key={index}
            className="w-[2px] rounded-full bg-current opacity-85 transition-[height] duration-100 ease-out motion-reduce:transition-none"
            style={{ height }}
          />
        ))}
      </span>
      <span className="min-w-[2.1rem] text-right text-[12px] font-medium tabular-nums text-muted-foreground">
        <RollingNumber value={elapsedLabel} />
      </span>
    </div>
  );
}

export const ThreadComposer = memo(function ThreadComposer(props: ThreadComposerProps) {
  const {
    draftKey, draftStore, persistDraft = false, quotedContext = null, onQuotedContextChange,
    onSend, disabled, isStreaming = false, activeTurnId = null, completedTurnIds,
    pendingQueueKey = null, temporaryQueueChatId, onCancelSend, onStop, stopHint, stopPending = false,
    connectionOffline = false, ingressLimits = null, onInspectAttachment, onTranscribeAudio,
    modelLabel, modelNeedsSetup = false, onModelBadgeClick, onModelPresetChange,
    workspaceScope = null, workspaceDefaultScope = null, workspaceControls = null, workspaceControlsHidden,
    workspaceError, onWorkspaceScopeChange, onLoadWorkspaceProjects, onResolveWorkspaceProject,
    onFavoriteWorkspaceProject, onBrowseWorkspaceDirectories,
    autoFocus = true, onNavigationFocus, focusRequest, surfaceRef, expandable = true, placeholder, withOverview, footerGoal,
    slashCommands = [], skills = [],
  } = props;
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const composerSurfaceRef = useRef<HTMLDivElement | null>(null);
  const assignComposerSurfaceRef = useCallback((node: HTMLDivElement | null) => {
    composerSurfaceRef.current = node;
    if (typeof surfaceRef === "function") surfaceRef(node);
    else if (surfaceRef && "current" in surfaceRef) {
      (surfaceRef as { current: HTMLDivElement | null }).current = node;
    }
  }, [surfaceRef]);
  useLiquidGlass(composerSurfaceRef, { rim: "diagonal", refract: false });
  const [initialDraft] = useState(() => draftKey ? draftStore?.get(draftKey, persistDraft) : undefined);
  const [draft, setDraft] = useState<AnchoredDraft>(() => ({ value: initialDraft?.text ?? "", anchors: initialDraft?.anchors ?? [] }));
  const { value, anchors } = draft;
  const [sendPending, setSendPending] = useState(false);
  const [modelSwitchPending, setModelSwitchPending] = useState(false);
  const scopeIdentity = `${workspaceScope?.project_path ?? ""}:${workspaceScope?.access_mode ?? ""}`;
  const [pathInspection, setPathInspection] = useState<{
    scope: string; range: PastedPathRange; attachment?: LocalAttachment;
  } | null>(null);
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
  const focusTextarea = useCallback(() => {
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);
  const showToast = useToast();
  const {
    reportError, validatePrompt, maxTextBytes, textTooLargeMessage, upload,
    isUserShell, requiresModelSetup, offlineBlocked, modelSetupAttempt, blockedAction,
  } = useComposerValidation(t, focusTextarea, scopeIdentity, value, props);

  const [editingQueuedId, setEditingQueuedId] = useState<string | null>(null);
  const editorLocked = !!disabled || sendPending;
  const deliveryLocked = editorLocked || modelSwitchPending || stopPending;
  const queue = useQueuedPrompt(pendingQueueKey, { isStreaming, activeTurnId, completedTurnIds }, {
    disabled: deliveryLocked || editingQueuedId !== null,
    onSend,
    validate: validatePrompt,
    onSendAttempt: focusTextarea,
  }, temporaryQueueChatId);
  const { items: queuedItems, sendingId: sendingQueuedId, sending, error: queueError } = queue.snapshot;
  const hasQueuedItems = queuedItems.length > 0;
  const activeEditingQueuedId = editingQueuedId && queuedItems.some(item => item.id === editingQueuedId)
    ? editingQueuedId
    : null;
  useEffect(() => {
    if (editingQueuedId && !queuedItems.some(item => item.id === editingQueuedId)) {
      setEditingQueuedId(null);
    }
  }, [editingQueuedId, queuedItems]);
  const interactionDisabled = editorLocked || sending;
  const sendDisabled = deliveryLocked || sending;
  useEffect(() => {
    if (queueError) reportError(queueError);
  }, [queueError, reportError]);
  const [dismissed, setDismissed] = useState<DismissedPalette>(null);
  const [cursorPosition, setCursorPosition] = useState(0);
  const hasTouchPrimaryPointer = useMediaQuery("(hover: none) and (pointer: coarse)");
  const hasCoarsePointer = useMediaQuery("(pointer: coarse)");
  const viewportMobileControls = useMediaQuery("(max-width: 639px)");
  const mobileWorkspaceControls = props.narrow || viewportMobileControls;
  const isHero = props.variant === "hero";
  const mobileInlineThread = mobileWorkspaceControls && !isHero;
  const {
    formRef, mentionOverlayRef, compactControls, narrowUsageControls,
    placeholderMeasureRef, resolvedPlaceholder, displayedPlaceholder, nativeDraftSizing,
    draftExpanded, draftOverflows, draftResizeLabel, toggleDraftSize, syncDraft,
  } = useComposerSizing(textareaRef, expandable, placeholder, t);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const queueScope = pendingQueueKey ?? temporaryQueueChatId;
  const previousQueueScope = useRef(queueScope);
  const showProjectPicker = !workspaceControlsHidden
    && !props.workspaceProjectLocked
    && !!workspaceDefaultScope
    && !!onWorkspaceScopeChange
    && !!onLoadWorkspaceProjects
    && !!onBrowseWorkspaceDirectories
    && !!onResolveWorkspaceProject
    && !!onFavoriteWorkspaceProject
    && workspaceControls?.can_change_project !== false;
  useEffect(() => {
    if (!showProjectPicker) setWorkspacePickerOpen(false);
  }, [showProjectPicker]);
  const beginWorkspaceError = useToastAttempt(
    workspaceError && !workspacePickerOpen
      ? `${draftKey}:${workspaceError}:${workspaceErrorAttempt}`
      : "workspace-ok",
  );
  useEffect(() => {
    if (!workspaceError || workspacePickerOpen) return;
    beginWorkspaceError().show?.({
      message: workspaceError,
      tone: "error",
      dedupeKey: "composer-workspace-error",
    });
  }, [beginWorkspaceError, workspaceError, workspacePickerOpen]);

  const motionAllowed = useMotionAllowed();
  const { attachments, draftAttachmentsReady, addFiles, onFilePick } = useComposerAttachmentInput(
    initialDraft, ingressLimits, interactionDisabled, upload, reportError, t,
  );
  const { images, addLocal, clear, restoreReadyImages, encoding: encodingFiles, full } = attachments;
  const inspectingPath = pathInspection !== null;

  useEffect(() => {
    if ((!autoFocus && !onNavigationFocus) || interactionDisabled || hasTouchPrimaryPointer || (workspaceError && showProjectPicker)) {
      return;
    }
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
    if (!focusRequest || interactionDisabled) return;
    return onNextFrame(() => textareaRef.current?.focus());
  }, [focusRequest, interactionDisabled]);

  const normalizedQuotedContext = useMemo(() => quoteText(quotedContext), [quotedContext]);

  const readyImages = useMemo(() => readyImagesToQueuedImages(images.filter(img =>
    img.status === "ready" && (typeof img.dataUrl === "string" || !!img.local),
  )), [images]);
  const attachmentsBlocked = encodingFiles || images.some(img => img.status === "error");

  const search = useComposerSearch(value, cursorPosition, interactionDisabled, isUserShell, dismissed, props.onMentionSearch);
  const commands = useComposerCommands(search, { slashCommands, skills, isStreaming, onStop, modelLabel, goalState: props.goalState, locale, t });
  const mentions = useComposerMentions(draft, images, isUserShell, props, initialDraft?.sessionMentions, search.mention?.query);
  const { anchored, setBound: setBoundSessionMentions, payload } = mentions;
  const activeSessionMentions = payload.sessionMentions;
  const editMentionInput = useCallback((edit: ComposerInputEdit, fromHistory = false) => {
    setDraft({ value: edit.value, anchors: fromHistory ? edit.anchors.filter(r => images.some(i => matchesAttachment(r, i))) : edit.anchors });
    setDismissed(null);
    setCursorPosition(edit.cursor);
  }, [images]);
  const mentionInput = useComposerMentionInput({
    segments: mentions.segments,
    anchors,
    inputRef: textareaRef,
    onEdit: editMentionInput,
    resetKey: queueScope,
  });
  const hasComposerContent = mentionInput.value.trim().length > 0 || readyImages.length > 0;
  const hasComposerDraft = hasComposerContent || images.length > 0 || Boolean(normalizedQuotedContext);
  const ready = hasComposerContent && !sendDisabled && !requiresModelSetup && !attachmentsBlocked;
  const canSend = ready && !offlineBlocked;
  const isQueueableContent = !isUserShell
    && (slashCommands.length > 0
      ? !isRegisteredSlashCommand(value, slashCommands)
      : !value.trimStart().startsWith("/"));
  const showStreamingQueueControls = isStreaming && !onCancelSend && hasComposerContent && isQueueableContent;
  const canQueueGuidance = canSend && showStreamingQueueControls;
  const { rawSelection, replace: replaceMentionInput } = mentionInput;
  const tray = useComposerAttachmentTray(textareaRef, attachments, draft, anchored, mentionInput, addFiles, interactionDisabled, isUserShell);
  const { clipboard } = tray;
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
    void onInspectAttachment(path).then((attachment) => {
      if (pendingPath.current === range) setPathInspection({ scope: scopeIdentity, range, attachment });
    }).catch((error: unknown) => {
      if (pendingPath.current !== range) return;
      cancelPathInspection();
      if (error && typeof error === "object" && (error as { status?: unknown }).status === 403) {
        showToast?.({
          message: t("thread.composer.pasteOutsideWorkspace"),
          tone: "info",
          dedupeKey: "composer-paste-outside-workspace",
        });
      }
    });
  }

  useLayoutEffect(() => {
    if (!pathInspection) return;
    const caret = rawSelection().start;
    const bounds = !isUserShell && pathInspection.scope === scopeIdentity && pathInspection.range.update(draft.value, caret);
    if (!bounds) return cancelPathInspection();
    if (!pathInspection.attachment || mentionInput.isComposing) return;
    const file = pathInspection.attachment;
    if (images.some(img => img.local?.path === file.path) || !addLocal(file)) {
      replaceMentionInput(replaceRange(draft, bounds, file, caret), { preserveFocus: true });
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
      setEditingQueuedId(null);
      cancelPathInspection();
      editMentionInput({ value: "", anchors: [], cursor: 0 });
      setBoundSessionMentions([]);
      clear();
      return;
    }
    if (!draftKey || !draftStore || !draftAttachmentsReady) return;
    saveDraft(draftStore, draftKey, {
      text: draftText,
      ...(anchors.length ? { anchors } : {}),
      attachments: images.flatMap((image): ComposerDraft["attachments"] => (
        image.local ? [image.local] : image.file instanceof File ? [{ file: image.file, id: image.id }] : []
      )),
      sessionMentions: activeSessionMentions,
      quotedContext,
    }, persistDraft);
  }, [activeSessionMentions, anchors, draftAttachmentsReady, draftKey, draftStore, images, persistDraft, quotedContext,
    draftText, queueScope, cancelPathInspection, clear, editMentionInput, setBoundSessionMentions]);
  useEffect(() => {
    if (draftKey && draftStore && persistDraft) return () => draftStore.flush(draftKey);
  }, [draftKey, draftStore, persistDraft]);
  function handleStop() {
    queue.pause();
    onStop?.();
  }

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

  function insertMention(name: string, range: ReturnType<typeof rawSelection>) {
    replaceMentionInput(mentionInsertion(draft, name, range));
    setDismissed("mention");
    focusTextarea();
  }
  const { menu, onPaletteKeyDown, paletteBeside, maxHeight, aria } = useComposerPalette(
    formRef, isHero, commands, search.mention, mentions.options, setDismissed, chooseCommand, insertMention,
  );

  useLayoutEffect(() => syncDraft(mentionInput.value, mentionInput.isComposing),
    [syncDraft, mentionInput.value, mentionInput.isComposing]);

  const appendTranscription = useCallback((text: string) => {
    const transcript = text.trim();
    if (!transcript) return;
    setDraft((current) => {
      if (!current.value.trim()) return { value: transcript, anchors: [] };
      const end = current.value.length;
      return replaceRange(current, { start: end, end }, /\s$/.test(current.value) ? transcript : " " + transcript);
    });
    setDismissed(null);
    focusTextarea();
  }, [focusTextarea]);

  const transcribeAudio = useMemo<ThreadComposerProps["onTranscribeAudio"]>(() => onTranscribeAudio && (
    (dataUrl, options) => connectionOfflineRef.current
      ? Promise.reject(new Error("offline")) : onTranscribeAudio(dataUrl, options)
  ), [onTranscribeAudio]);

  const {
    recorder: voiceRecorder,
    shortcutLabel: voiceShortcutLabel, shortcutAria: voiceShortcutAria,
  } = useComposerVoiceInput({
    disabled: interactionDisabled || connectionOffline,
    hostRef: formRef,
    scopeKey: pendingQueueKey ?? draftKey,
    onTranscribeAudio: transcribeAudio,
    onTranscript: appendTranscription,
    wantsWav: props.transcriptionProvider === "xiaomi_mimo",
  });

  const { insertion: sessionDragPreview, segments: inlineSegments, handlers } = useComposerSessionDrop(
    draft, mentions, mentionInput, interactionDisabled, clipboard, insertMention,
  );
  const slashCommand = matchingSlashCommand(sessionDragPreview?.value ?? draftText, slashCommands);
  const hasInlineDecorations = isUserShell || slashCommand !== null || inlineSegments.some(segment => segment.kind !== "text");

  const prompt: QueuedPromptContent = {
    text: value,
    ...(anchors.length ? { anchors } : {}),
    images: readyImages,
    ...(quotedContext ? { quotedContext } : {}),
    ...payload,
  };
  function resetEditor(restoreFocus: boolean, preserveContext = false) {
    if (!preserveContext) clear();
    editMentionInput({ value: "", anchors: [], cursor: 0 });
    if (restoreFocus) focusTextarea();
    if (!preserveContext) onQuotedContextChange?.(null);
  }
  function editQueuedPrompt(pending: QueuedPrompt) {
    cancelPathInspection();
    if (!queue.remove(pending.id)) return;
    setEditingQueuedId(null);
    replaceMentionInput({ value: pending.text, cursor: pending.text.length, anchors: pending.anchors ?? [] });
    setBoundSessionMentions(pending.sessionMentions ?? []);
    onQuotedContextChange?.(pending.quotedContext ?? null);
    restoreReadyImages(pending.images ?? []);
    focusTextarea();
  }

  function saveInlineQueuedEdit(id: string, nextText: string): boolean {
    if (!queue.update(id, nextText)) return false;
    setEditingQueuedId(null);
    focusTextarea();
    return true;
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

  const enqueueCurrentDraft = () => {
    if (!hasComposerContent) return;
    if (blockedAction) return blockedAction();
    if (!canQueueGuidance) return;
    cancelPathInspection();
    if (queue.enqueue(queue.collect(prompt))) {
      if (hasTouchPrimaryPointer) textareaRef.current?.blur();
      resetEditor(!hasTouchPrimaryPointer);
    }
  };

  const submitImmediate = () => {
    if (!hasComposerContent) return;
    if (blockedAction) return blockedAction();
    if (!canSend) return;
    cancelPathInspection();
    const plan = planSubmission(prompt, { isUserShell, isStreaming, canStop: !!onStop, slashCommands, maxTextBytes });
    if (plan.kind === "shellContext") return reportError(t("thread.composer.shell.removeContext"));
    if (plan.kind === "tooLarge") return reportError(textTooLargeMessage());
    if (plan.kind === "stop") {
      handleStop();
      return resetEditor(true, true);
    }
    if (plan.guidance && !validatePrompt(prompt, true)) return;
    const result = sendDraft(plan, onSend, draftStore, draftKey, () => {
      if (hasTouchPrimaryPointer) textareaRef.current?.blur();
      if (plan.clearQueue) queue.clear();
      resetEditor(!hasTouchPrimaryPointer, plan.preserveContext);
    });
    trackPending("send", result);
  };

  const submit = () => {
    if (showStreamingQueueControls) {
      enqueueCurrentDraft();
      return;
    }
    submitImmediate();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // WebKit can fire compositionend before the IME's Enter, leaving only keyCode 229.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || mentionInput.isComposing) return;
    mentionInput.onKeyDown(e);
    if (e.defaultPrevented || onPaletteKeyDown(e) || e.key !== "Enter" || e.shiftKey) return;
    const plain = !e.altKey && !e.ctrlKey && !e.metaKey;
    if (plain && hasCoarsePointer) return;
    e.preventDefault();
    if (!hasComposerContent) return;
    if (showStreamingQueueControls) {
      if (!e.repeat) enqueueCurrentDraft();
    } else if (!requiresModelSetup || !e.repeat) {
      submitImmediate();
    }
  };

  const { cancelPress: cancelVoicePress, recording, state: voiceState } = voiceRecorder;
  const isRecording = recording !== null;
  const showVoiceButton = !onCancelSend && Boolean(onTranscribeAudio) && (
    voiceState !== "idle"
    || (!hasComposerContent && images.length === 0 && !isStreaming && !modelNeedsSetup)
  );
  useEffect(() => {
    if (!showVoiceButton) cancelVoicePress();
  }, [cancelVoicePress, showVoiceButton]);
  const hasStopAction = !!onCancelSend || (isStreaming && !!onStop);
  const showStreamingDraftActions = isStreaming && !onCancelSend && !showVoiceButton && hasComposerContent;
  const showPrimaryAsStop = hasStopAction && !showVoiceButton && !showStreamingDraftActions;
  const showIndependentStop = hasStopAction && (showVoiceButton || showStreamingDraftActions);
  const showSteerButton = showStreamingDraftActions && isQueueableContent;
  const hasMultiAction = showIndependentStop || showSteerButton;
  const actionSize = isHero ? "h-8 w-8" : "h-9 w-9";
  const canStop = hasStopAction && !onCancelSend && !interactionDisabled && !stopPending;
  useWorkspaceGuard("draft", !!(mentionInput.isComposing || value || images.length || quotedContext || hasQueuedItems || voiceState !== "idle"));
  useWorkspaceCommand("stop", canStop ? handleStop : undefined);
  useWorkspaceCommand("focus", !interactionDisabled ? () => textareaRef.current?.focus() : undefined);
  const blocked = !showVoiceButton && !showPrimaryAsStop && !!blockedAction;
  const actionState: ComposerActionState = showVoiceButton
    ? voiceState === "transcribing" ? "busy" : isRecording ? "recording" : "voice"
    : showPrimaryAsStop ? stopPending ? "busy" : "stop"
    : showSteerButton ? "queue"
    : canSend || !isStreaming ? "send" : "busy";
  const actionLabel = showVoiceButton
    ? t(isRecording ? "thread.composer.voice.stop" : voiceState === "transcribing" ? "thread.composer.voice.transcribing" : "thread.composer.tools.voice")
    : showPrimaryAsStop ? t(onCancelSend ? "common.cancel" : "thread.composer.stop")
    : showSteerButton ? t("thread.composer.queue")
    : t(isUserShell ? "thread.composer.shell.run" : "thread.composer.send");
  const stopLabel = t(onCancelSend ? "common.cancel" : "thread.composer.stop");
  const steerLabel = t("thread.composer.sendNow");
  const stopButtonClass = "border-destructive/30 bg-destructive/[0.12] text-destructive hover:border-destructive/50 hover:bg-destructive/20 hover:text-destructive disabled:border-transparent disabled:bg-foreground/[0.06] disabled:text-muted-foreground/50";
  const endPress = onTranscribeAudio && !blocked ? voiceRecorder.endPress : undefined;
  const primary = (
    <Button
      type={showVoiceButton || showPrimaryAsStop ? "button" : "submit"}
      size="icon"
      aria-busy={(!blocked && stopPending && showPrimaryAsStop) || undefined}
      disabled={showVoiceButton ? voiceRecorder.buttonDisabled : showPrimaryAsStop ? !onCancelSend && (interactionDisabled || stopPending) : !canSend}
      aria-label={actionLabel}
      aria-keyshortcuts={showVoiceButton ? voiceShortcutAria : showPrimaryAsStop && canStop ? shortcutAria("stop") : undefined}
      onPointerDown={showVoiceButton ? voiceRecorder.beginPress : undefined}
      onPointerUp={endPress}
      onPointerCancel={endPress}
      onClickCapture={blocked ? undefined : event => {
        if (!voiceRecorder.consumeSuppressedClick()) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={onCancelSend ? event => {
        event.preventDefault();
        onCancelSend();
      } : showVoiceButton ? voiceRecorder.handleClick : showPrimaryAsStop ? handleStop : undefined}
      data-accent={!blocked && (actionState === "voice" || ((actionState === "send" || actionState === "queue") && !connectionOffline)) || undefined}
      data-offline-degraded={!blocked && connectionOffline && (actionState === "send" || actionState === "queue") ? "true" : undefined}
      className={cn(
        "composer-primary-action rounded-full bg-clip-padding border", actionClass, actionSize,
        blocked && "pointer-events-none",
        showPrimaryAsStop
          ? stopButtonClass
          : actionState === "voice"
            ? "border-transparent bg-foreground/75 text-background hover:bg-foreground/[0.85] hover:text-background disabled:bg-foreground/[0.12] disabled:text-muted-foreground"
            : connectionOffline && !blocked
              ? "border-amber-500/40 bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
              : "border-transparent bg-foreground text-background hover:bg-foreground/90 hover:text-background disabled:border-foreground disabled:bg-foreground disabled:text-background",
        (blocked || actionState === "send" || actionState === "queue") && "disabled:border-transparent disabled:bg-foreground/[0.12] disabled:text-muted-foreground",
        showVoiceButton && isRecording && "border-transparent bg-red-500 text-white hover:bg-red-500 hover:text-white",
      )}
    >
      {isUserShell && actionState === "send" ? <ToolRunIcon className="h-4 w-4" /> : <ComposerActionIcon state={actionState} />}
    </Button>
  );

  const steerButton = showSteerButton ? (
    <Button
      type="button"
      size="icon"
      disabled={!canSend}
      aria-label={steerLabel}
      onClick={submitImmediate}
      className={cn(
        "composer-secondary-action rounded-full bg-clip-padding border", actionClass, actionSize,
        blocked && "pointer-events-none",
        connectionOffline && !blocked
          ? "border-amber-500/40 bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
          : "border-border bg-background/80 text-foreground hover:border-foreground/30 hover:bg-foreground/[0.08] hover:text-foreground dark:border-white/15 dark:bg-white/[0.06] dark:hover:border-white/30 dark:hover:bg-white/[0.12]",
        "disabled:border-transparent disabled:bg-foreground/[0.06] disabled:text-muted-foreground/50",
      )}
    >
      <CornerDownRight className="h-3.5 w-3.5" aria-hidden />
    </Button>
  ) : null;

  const independentStopButton = showIndependentStop ? (
    <ActionHint content={stopHint ?? stopLabel}>
      <Button
        type="button"
        size="icon"
        aria-busy={stopPending || undefined}
        disabled={!onCancelSend && (interactionDisabled || stopPending)}
        aria-label={stopLabel}
        aria-keyshortcuts={canStop ? shortcutAria("stop") : undefined}
        onClick={onCancelSend ? event => {
          event.preventDefault();
          onCancelSend();
        } : handleStop}
        className={cn(
          "composer-stop-action rounded-full bg-clip-padding border", actionClass, actionSize,
          stopButtonClass,
        )}
      >
        <ComposerActionIcon state={stopPending ? "busy" : "stop"} />
      </Button>
    </ActionHint>
  ) : null;

  function primaryHint() {
    if (showVoiceButton) {
      const shortcut = voiceState === "idle" && !connectionOffline;
      const hint = t(connectionOffline ? "thread.composer.offlineBeforeSending" : "thread.composer.voice.hint");
      return <TooltipContent side="top" align="center" className={cn(
        "flex items-center gap-2 rounded-full border border-border/70 bg-popover py-1.5 text-[13px] font-medium text-popover-foreground shadow-[0_8px_24px_rgba(15,23,42,0.13)] dark:border-white/10",
        shortcut ? "ps-3.5 pe-2" : "px-3.5",
      )}>
        <span>{voiceState === "idle" ? hint : actionLabel}</span>
        {shortcut && <kbd className="rounded-full bg-muted px-2 py-0.5 font-sans text-[12px] font-semibold leading-none text-muted-foreground dark:bg-white/10">
          {voiceShortcutLabel}
        </kbd>}
      </TooltipContent>;
    }
    if (showPrimaryAsStop && stopHint) return stopHint;
    if (showPrimaryAsStop) return null;
    if (isUserShell) return t("thread.composer.shell.run");
    if (requiresModelSetup) return t("thread.composer.setupBeforeSending");
    if (connectionOffline) return t("thread.composer.offlineBeforeSending");
    if (showSteerButton) return t("thread.composer.queue");
    return inspectingPath ? t("fileActions.loading") : null;
  }

  function steerHint() {
    if (requiresModelSetup) return t("thread.composer.setupBeforeSending");
    if (connectionOffline) return t("thread.composer.offlineBeforeSending");
    return steerLabel;
  }
  const relaxedHeroInput = isHero && images.length === 0 && !isStreaming;
  const handleWorkspaceScopeChange = useMemo(() => onWorkspaceScopeChange && ((next: WorkspaceScopePayload) => {
    if (connectionOffline && workspaceError) setWorkspaceErrorAttempt(attempt => attempt + 1);
    onWorkspaceScopeChange(next);
  }), [connectionOffline, onWorkspaceScopeChange, workspaceError]);
  const mobileOverview = withOverview && viewportMobileControls;
  const workspaceBinding = { disabled: interactionDisabled || !!props.workspaceScopeDisabled, onChange: handleWorkspaceScopeChange };
  const accessControl = workspaceScope && !workspaceControlsHidden ? (
    <WorkspaceAccessMenu {...workspaceBinding} scope={workspaceScope} hintBoundaryRef={formRef} />
  ) : null;
  const workspaceControl = showProjectPicker ? (
    <WorkspaceProjectPicker
      {...workspaceBinding}
      layoutAnchor={props.workspacePickerLayoutAnchor}
      hostOnline={props.hostOnline}
      scope={workspaceScope}
      defaultScope={workspaceDefaultScope}
      controls={workspaceControls}
      error={workspaceError}
      onOpenChange={setWorkspacePickerOpen}
      onFavoriteProject={onFavoriteWorkspaceProject}
      onResolveProject={onResolveWorkspaceProject}
      onLoadProjects={onLoadWorkspaceProjects}
      onBrowseDirectories={onBrowseWorkspaceDirectories}
    />
  ) : null;
  const modelControl = modelLabel && !isRecording ? (
    <ModelPresetBadge
      label={modelLabel}
      modelDetail={props.modelDetail}
      modelPreset={props.modelPreset}
      modelPresets={props.modelPresets}
      modelOptionsControl={props.modelOptionsControl}
      onMenuOpenChange={props.onModelMenuOpenChange}
      disabled={sendDisabled}
      onPresetChange={onModelPresetChange && (name => trackPending("model", onModelPresetChange(name)))}
      onManageModels={props.onManageModels}
      onRequestComposerFocus={() => textareaRef.current?.focus()}
      provider={props.modelProvider}
      providerLabel={props.modelProviderLabel}
      needsSetup={modelNeedsSetup}
      setupAttempt={modelSetupAttempt}
      isHero={isHero && !compactControls}
      compactMeta={mobileInlineThread}
      iconOnly={mobileInlineThread && Boolean(footerGoal)}
      onClick={modelNeedsSetup ? onModelBadgeClick : undefined}
    />
  ) : null;
  const metaWorkspace = mobileOverview ? null : workspaceControl;
  const metaAccess = mobileWorkspaceControls && !mobileOverview ? accessControl : null;
  const usageInMeta = mobileWorkspaceControls || narrowUsageControls;
  const usageControl = !isRecording
    ? props.renderContextUsage?.({ showLabel: usageInMeta, compactLabel: mobileWorkspaceControls }) : null;
  const inputTextClasses = cn(
    "w-full resize-none bg-transparent text-composer [text-autospace:no-autospace]",
    mobileInlineThread
      ? hasMultiAction
        ? "min-h-[40px] px-3.5 py-2 leading-[1.375]"
        : "min-h-[36px] py-[7px] pl-[2.5rem] pr-[2.5rem] leading-[1.375]"
      : compactControls
        ? "min-h-[52px] px-4 pb-2 pt-3"
        : isHero
          ? cn("min-h-[78px] px-4 sm:px-5", relaxedHeroInput ? "pb-2 pt-[27px]" : "pb-1.5 pt-4")
          : "min-h-[50px] px-3.5 pb-1.5 pt-3 sm:px-4",
  );

  return (
    <form
      ref={formRef}
      data-hero-draft={withOverview && value.trim() ? "" : undefined}
      data-compact-controls={compactControls ? "true" : undefined}
      data-mobile-inline-thread={mobileInlineThread ? "true" : undefined}
      data-multi-action={hasMultiAction ? "true" : undefined}
      data-palette-beside={paletteBeside || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      {...handlers}
      className={cn(
        "thread-composer-form relative w-full [--composer-action-margin:0px]",
        isHero
          ? "px-0 [--composer-action-size:2rem] [--composer-footer-inset:0.75rem] sm:[--composer-footer-inset:1rem]"
          : "px-1 pb-0 pt-1 [--composer-action-size:2.25rem] [--composer-footer-inset:0.625rem] sm:px-0 sm:pb-1.5 sm:[--composer-footer-inset:0.75rem]",
        paletteBeside && "grid grid-cols-2 items-start gap-2 p-0",
      )}
    >
      {menu}
      <div
        ref={assignComposerSurfaceRef}
        style={paletteBeside ? { maxHeight, overflowY: "auto" } : undefined}
        className={cn(
          "thread-composer-surface liquid-glass-surface group/composer relative mx-auto flex w-full flex-col overflow-visible",
          paletteBeside && "col-start-1 row-start-1",
          isHero
            ? "max-w-[var(--composer-content-width,58rem)] rounded-prominent"
            : mobileInlineThread
              ? "max-w-[var(--composer-content-width,49.5rem)] rounded-[22px]"
              : "max-w-[var(--composer-content-width,49.5rem)] rounded-panel",
          interactionDisabled && "opacity-60",
          sessionDragPreview && "ring-1 ring-primary/25",
          isDragging && "ring-2 ring-primary/40 motion-reduce:ring-0 motion-reduce:border-primary",
        )}
      >
        {hasQueuedItems ? (
          <QueuedPromptPreview
            items={queuedItems}
            sendingId={sendingQueuedId}
            disabled={sendDisabled}
            editDisabled={attachmentsBlocked}
            hasComposerDraft={hasComposerDraft}
            editingId={activeEditingQueuedId}
            onGuide={id => { queue.send(id); }}
            onDelete={id => {
              if (queue.remove(id)) {
                if (!activeEditingQueuedId || activeEditingQueuedId === id) {
                  setEditingQueuedId(null);
                  focusTextarea();
                }
              }
            }}
            onEdit={editQueuedPrompt}
            onInlineEditStart={id => setEditingQueuedId(id)}
            onInlineEditSave={saveInlineQueuedEdit}
            onInlineEditCancel={() => {
              setEditingQueuedId(null);
              focusTextarea();
            }}
          />
        ) : null}
        {!onCancelSend && images.length > 0 ? (
          <ComposerAttachmentTray tray={tray} upload={upload} motionAllowed={motionAllowed} t={t} />
        ) : null}
        <AnimatedPresencePanel open={!onCancelSend && Boolean(normalizedQuotedContext)}>
          {normalizedQuotedContext ? (
            <ComposerQuotes value={quotedContext} onReveal={props.onRevealQuote} onChange={value => {
              onQuotedContextChange?.(value);
              if (!value) focusTextarea();
            }} />
          ) : null}
        </AnimatedPresencePanel>
        <div
          className="thread-composer-input relative min-w-0"
          data-expandable={expandable || undefined}
          data-expanded={draftExpanded || undefined}
          data-overflowing={draftOverflows || undefined}
          data-recording={isRecording ? "true" : undefined}
        >
          {placeholder === undefined ? (
            <span className="pointer-events-none invisible absolute h-0 w-0 overflow-hidden">
              <span ref={placeholderMeasureRef} aria-hidden className="inline-block whitespace-pre text-composer [text-autospace:no-autospace]">{resolvedPlaceholder}</span>
            </span>
          ) : null}
          {!onCancelSend && hasInlineDecorations ? (
            <ComposerInlineReferenceOverlay
              overlayRef={mentionOverlayRef}
              segments={inlineSegments}
              slashCommand={slashCommand?.command ?? null}
              isHero={isHero}
              isComposing={mentionInput.isComposing}
              className={inputTextClasses}
              ghostRange={sessionDragPreview?.ghostRange}
            />
          ) : null}
          <textarea
            id={textareaId}
            ref={textareaRef}
            value={onCancelSend ? "" : mentionInput.value}
            onChange={mentionInput.onChange}
            onCompositionStart={event => {
              const input = event.currentTarget;
              if (nativeDraftSizing) input.style.height = `${input.offsetHeight}px`;
              mentionInput.onCompositionStart();
            }}
            onCompositionEnd={event => {
              if (nativeDraftSizing) event.currentTarget.style.removeProperty("height");
              mentionInput.onCompositionEnd();
            }}
            onKeyDown={onKeyDown}
            onKeyUp={() => setCursorPosition(rawSelection().start)}
            onSelect={() => setCursorPosition(rawSelection().start)}
            onClick={({ currentTarget: input }) => {
              setCursorPosition(rawSelection().start);
              const pos = input.selectionStart;
              const ref = pos === input.selectionEnd && anchored.find(r =>
                mentionInput.displayOffset(r.start) < pos && pos < mentionInput.displayOffset(r.end));
              if (ref) document.getElementById(`attachment-info-${images[ref.index].id}`)?.focus();
            }}
            onCopy={mentionInput.onCopy}
            onCut={mentionInput.onCut}
            onScroll={(e) => {
              if (mentionOverlayRef.current) mentionOverlayRef.current.scrollTop = e.currentTarget.scrollTop;
            }}
            onPaste={onPaste}
            rows={1}
            enterKeyHint={hasCoarsePointer ? "enter" : undefined}
            placeholder={sessionDragPreview ? "" : displayedPlaceholder}
            disabled={interactionDisabled}
            aria-label={props.inputAriaLabel ?? t("thread.composer.inputAria")}
            aria-keyshortcuts={shortcutAria("focus")}
            aria-description={sessionDragPreview ? undefined : resolvedPlaceholder}
            {...aria}
            className={cn(
              inputTextClasses,
              "relative z-10 block caret-foreground placeholder:text-muted-foreground",
              "focus:outline-none focus-visible:outline-none",
              "disabled:cursor-not-allowed",
              hasInlineDecorations && "text-transparent selection:bg-primary/20",
            )}
          />
          {caret && <span aria-hidden data-testid="attachment-drop-caret"
            className="pointer-events-none absolute z-20 w-0.5 rounded-full bg-primary before:absolute before:-left-0.5 before:-top-0.5 before:size-1.5 before:rounded-full before:bg-primary"
            style={{ left: caret.left, top: caret.top, height: caret.height }} />}
          <Scrollbar viewport={textareaRef} compact />
        </div>
        {requiresModelSetup && (
          <p role="status" className="sr-only">
            {modelSetupAttempt ? t("thread.composer.setupBeforeSending") : null}
          </p>
        )}
        <div
          className={cn(
            "thread-composer-footer flex flex-nowrap items-center px-[var(--composer-footer-inset)]",
            isHero
              ? cn(
                  "gap-x-1.5",
                  showProjectPicker && compactControls ? "pb-1.5" : "pb-3.5",
                )
              : "gap-x-2 pb-2",
          )}
        >
          <div className="thread-composer-footer-primary flex min-w-0 flex-1 basis-0 items-center gap-1">
            <input ref={fileInputRef} type="file" accept={ACCEPT_ATTR} multiple hidden onChange={onFilePick} />
            <Button {...toolButton} disabled={interactionDisabled || full}
              aria-label={t("thread.composer.attachImage")} onClick={() => fileInputRef.current?.click()}>
              <AttachIcon className="h-3.5 w-3.5" />
            </Button>
            {mobileOverview ? workspaceControl : null}
            {mobileOverview || !mobileWorkspaceControls ? accessControl : null}
            {!mobileWorkspaceControls ? props.targetPaneControl : null}
            {recording ? (
              <VoiceRecordingMeter isHero={isHero} recording={recording} />
            ) : inspectingPath && !mobileWorkspaceControls ? (
              <span
                data-testid="composer-path-inspecting"
                className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[11.5px] text-muted-foreground"
              >
                <LoadingRing className="h-3 w-3 shrink-0" />
                <span className="truncate">{t("fileActions.loading")}</span>
              </span>
            ) : null}
          </div>
          <div
            className={cn(
              "thread-composer-footer-actions ml-auto flex min-w-0 items-center justify-end",
              isHero ? "gap-1.5" : "gap-2",
            )}
          >
            {showVoiceButton && (isRecording || voiceState === "transcribing") && (
              <Button {...toolButton} aria-label={t("common.cancel")} title={t("common.cancel")}
                onClick={voiceRecorder.cancelRecording}
                className={cn(actionClass, actionSize, "shrink-0 rounded-full text-muted-foreground hover:text-foreground")}>
                <X className="h-3.5 w-3.5" aria-hidden />
              </Button>
            )}
            {expandable && (draftExpanded || draftOverflows) && (
              <ActionHint content={draftResizeLabel}>
                <Button {...toolButton} disabled={interactionDisabled} aria-label={draftResizeLabel}
                  aria-expanded={draftExpanded} aria-controls={textareaId}
                  onMouseDown={event => event.preventDefault()} onClick={toggleDraftSize}>
                  <BlurMorph contentKey={draftExpanded ? "min" : "max"} variant="icon">
                    {draftExpanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
                  </BlurMorph>
                </Button>
              </ActionHint>
            )}
            {!mobileInlineThread ? modelControl : null}
            {!usageInMeta ? usageControl : null}
            {steerButton ? (
              <ActionHint content={steerHint()}>
                {blocked ? (
                  <span
                    className="inline-flex cursor-not-allowed rounded-full"
                    onClick={blockedAction}
                  >
                    {steerButton}
                  </span>
                ) : steerButton}
              </ActionHint>
            ) : null}
            <ActionHint content={primaryHint()}>
              {blocked ? (
                <span
                  data-testid={requiresModelSetup ? "composer-send-disabled-trigger" : "composer-send-offline-trigger"}
                  className="inline-flex cursor-not-allowed rounded-full"
                  onClick={blockedAction}
                >
                  {primary}
                </span>
              ) : primary}
            </ActionHint>
            {independentStopButton}
          </div>
        </div>
      </div>
      {metaWorkspace || metaAccess || footerGoal || (mobileInlineThread && modelControl) || (usageInMeta && usageControl) ? (
        <div ref={mobileInlineThread ? props.selectionToolbarRef : undefined} className={cn(
          "thread-composer-meta mx-auto flex w-full min-w-0 items-center gap-x-2 pr-2 sm:pr-3",
          mobileWorkspaceControls ? "mt-0.5 flex-nowrap gap-x-1 pr-0" : "mt-1 flex-wrap gap-y-1",
          isHero ? "max-w-[58rem]" : "max-w-[49.5rem]",
          paletteBeside && "col-start-1 row-start-2",
        )}>
          <div className={cn("thread-composer-workspace-group flex min-w-0 items-center gap-1", mobileWorkspaceControls ? "flex-1" : "flex-auto max-[359px]:flex-wrap")}>
            {metaWorkspace}
            {!workspaceControl && !footerGoal && mobileInlineThread ? modelControl : null}
            {footerGoal}
          </div>
          {metaAccess || (usageInMeta && usageControl) || ((metaWorkspace || footerGoal) && mobileInlineThread && modelControl) ? (
            <div className={cn("ml-auto flex shrink-0 items-center gap-1", mobileWorkspaceControls && "h-7 max-w-[calc(100%-3rem)]")}>
              {(workspaceControl || footerGoal) && mobileInlineThread ? modelControl : null}
              {usageInMeta ? usageControl : null}
              {metaAccess}
            </div>
          ) : null}
        </div>
      ) : null}
    </form>
  );
});

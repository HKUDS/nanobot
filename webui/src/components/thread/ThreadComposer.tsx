import type { ModelOptionsControlProps } from "@/components/thread/ModelOptionsControl";
import { AnimatedPresencePanel, BlurMorph, RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { pastedFilePath, PastedPathRange, type LocalAttachment } from "../../../../packages/client-events/attachments";
import { AttachIcon, DelegationIcon, Maximize2, Minimize2, ToolRunIcon, X } from "@/icons";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";

import { splitCapabilityMentionSegments } from "@/components/CliAppMentionText";
import { withSkillReferences } from "@/components/SkillReferenceText";
import { composerMentionText } from "@/lib/composer-mention-text";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import { ComposerActionIcon, type ComposerActionState } from "@/components/thread/ComposerActionIcon";
import type { MentionCandidate, SkillPaletteItem, SlashPaletteCommand } from "./ComposerPalette";
import { ComposerAttachmentTray, useComposerAttachmentInput, useComposerAttachmentTray } from "./ComposerAttachments";
import { ComposerInlineReferenceOverlay } from "./ComposerInlineReferenceOverlay";
import { QueuedPromptPreview } from "./ComposerQueuedPromptPreview";
import { useComposerCommands } from "./useComposerCommands";
import {
  cliAppMentionPayload,
  mcpPresetMentionPayload,
  mentionInsertion,
  useActiveCapabilityMentions,
  useBoundSessionMentions,
  useComposerMentionCandidates,
  useComposerMentionQuery,
  useComposerMentionSegments,
  useComposerSessionDrop,
  type SessionDragPreview,
} from "./useComposerMentions";
import { useComposerPalette } from "./useComposerPalette";
import { useComposerDraftMeasurement, useComposerSizing } from "./useComposerSizing";
import { useComposerValidation, utf8Bytes } from "./useComposerValidation";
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
import {
  ModelPresetBadge,
  type ModelPresetOption,
} from "@/components/thread/ModelPresetBadge";
import type { ComposerUsageControl } from "@/components/thread/ComposerUsagePopover";
import { ACCEPT_ATTR, type RestoredReadyImage } from "@/hooks/useAttachedImages";
import { useComposerMentionInput, type ComposerInputEdit } from "@/hooks/useComposerMentionInput";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import { useComposerVoiceInput } from "@/hooks/useComposerVoiceInput";
import { type VoiceRecording, useVoiceRecordingMeter } from "@/hooks/useVoiceRecorder";
import type {
  CliAppInfo,
  ChatSummary,
  GoalStateWsPayload,
  McpPresetInfo,
  SessionMention,
  SlashCommand,
  SkillSummary,
  WebUIIngressLimits,
  WorkspaceScopePayload,
  WorkspacesPayload,
  ProjectDirectory,
  WorkspaceDirectoriesPayload,
} from "@/lib/types";
import {
  isRegisteredSlashCommand,
  isNamedLocalTriggerCommand,
  isSideChannelLifecycle,
  matchingSlashCommand,
  slashCommandLifecycle,
} from "@/lib/slash-command";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import { hasDraggedSession } from "@/lib/session-drag";
import { formatQuotedUserMessage } from "@/lib/user-message-quote";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import { quoteText, type ComposerDraft, type ComposerDraftStore, type DraftQuote, type DraftQuotes } from "@/lib/composer-draft";
import { ComposerQuotes } from "./ComposerQuotes";
import { attachmentCaption, replaceRange, type AnchoredDraft } from "@/lib/inline-attachments";
import {
  queuedImagesToSendImages,
  readyImagesToQueuedImages,
  useQueuedPrompt,
  type QueuedPromptContent,
} from "@/components/thread/useQueuedPrompt";

interface ThreadComposerProps {
  onSend: (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
  ) => boolean | void | Promise<boolean | void>;
  disabled?: boolean;
  autoFocus?: boolean;
  onNavigationFocus?: () => void;
  placeholder?: string;
  inputAriaLabel?: string;
  targetPaneControl?: ReactNode;
  expandable?: boolean;
  narrow?: boolean;
  isStreaming?: boolean;
  nonBlockingSend?: boolean;
  activeTurnId?: string | null;
  completedTurnIds?: readonly string[];
  modelLabel?: string | null;
  modelDetail?: string | null;
  modelPreset?: string | null;
  modelPresets?: ModelPresetOption[];
  modelOptionsControl?: ModelOptionsControlProps;
  onModelMenuOpenChange?: (open: boolean) => void;
  onModelPresetChange?: (name: string) => void | Promise<void>;
  imageInputBlocked?: boolean;
  onInspectImagePreset?: () => void;
  modelProvider?: string | null;
  modelProviderLabel?: string | null;
  modelNeedsSetup?: boolean;
  onModelBadgeClick?: () => void;
  onManageModels?: () => void;
  renderContextUsage?: ComposerUsageControl;
  footerGoal?: ReactNode;
  selectionToolbarRef?: (node: HTMLDivElement | null) => void;
  variant?: "thread" | "hero";
  withOverview?: boolean;
  slashCommands?: SlashCommand[];
  onMentionSearch?: () => void;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  sessions?: readonly ChatSummary[];
  skills?: SkillSummary[];
  onStop?: () => void;
  onCancelSend?: () => void;
  onBackgroundTurn?: () => boolean | void | Promise<boolean | void>;
  backgroundTurnPending?: boolean;
  onSpawnBackground?: (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
  ) => boolean | void | Promise<boolean | void>;
  onActiveTypingChange?: (typing: boolean) => void;
  stopPending?: boolean;
  stopHint?: string;
  userShellEnabled?: boolean;
  surfaceRef?: Ref<HTMLDivElement>;
  onTranscribeAudio?: (dataUrl: string, options?: { durationMs?: number }) => Promise<string>;
  onInspectAttachment?: (path: string) => Promise<LocalAttachment>;
  goalState?: GoalStateWsPayload;
  workspaceScope?: WorkspaceScopePayload | null;
  workspaceControlsHidden?: boolean;
  workspacePickerLayoutAnchor?: HTMLElement | null;
  hostOnline?: boolean;
  connectionOffline?: boolean;
  blockSendWhileOffline?: boolean;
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
  draftKey?: string;
  draftStore?: ComposerDraftStore;
  persistDraft?: boolean;
  transcriptionProvider?: string | null;
  ingressLimits?: WebUIIngressLimits | null;
  quotedContext?: DraftQuotes;
  onRevealQuote?: (quote: DraftQuote) => void;
  focusRequest?: number;
  onQuotedContextChange?: (value: DraftQuotes) => void;
}

function VoiceRecordingMeter({
  isHero,
  recording,
}: {
  isHero: boolean;
  recording: VoiceRecording;
}) {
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

export const ThreadComposer = memo(function ThreadComposer({
  onSend,
  disabled,
  autoFocus = true,
  onNavigationFocus,
  placeholder,
  inputAriaLabel,
  targetPaneControl,
  expandable = true,
  narrow = false,
  isStreaming = false,
  nonBlockingSend = false,
  activeTurnId = null,
  completedTurnIds,
  modelLabel = null,
  modelDetail = null,
  modelPreset = null,
  modelPresets = [],
  modelOptionsControl,
  onModelMenuOpenChange,
  onModelPresetChange,
  imageInputBlocked = false,
  onInspectImagePreset,
  modelProvider = null,
  modelProviderLabel = null,
  modelNeedsSetup = false,
  onModelBadgeClick,
  onManageModels,
  renderContextUsage,
  footerGoal,
  selectionToolbarRef,
  variant = "thread",
  withOverview = false,
  slashCommands = [],
  onMentionSearch,
  cliApps = [],
  mcpPresets = [],
  sessions = [],
  skills = [],
  onStop,
  onCancelSend,
  onBackgroundTurn,
  backgroundTurnPending = false,
  onSpawnBackground,
  onActiveTypingChange,
  stopPending = false,
  stopHint,
  userShellEnabled = true,
  surfaceRef,
  onTranscribeAudio,
  onInspectAttachment,
  goalState,
  workspaceScope = null,
  workspaceControlsHidden = false,
  workspacePickerLayoutAnchor,
  hostOnline,
  connectionOffline = false,
  blockSendWhileOffline = false,
  workspaceDefaultScope = null,
  workspaceControls = null,
  workspaceScopeDisabled = false,
  workspaceProjectLocked = false,
  workspaceError = null,
  onLoadWorkspaceProjects,
  onResolveWorkspaceProject,
  onFavoriteWorkspaceProject,
  onBrowseWorkspaceDirectories,
  onWorkspaceScopeChange,
  pendingQueueKey = null,
  temporaryQueueChatId,
  draftKey,
  draftStore,
  persistDraft = false,
  transcriptionProvider = null,
  ingressLimits = null,
  quotedContext = null,
  onRevealQuote,
  focusRequest = 0,
  onQuotedContextChange,
}: ThreadComposerProps) {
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
  const [boundSessionMentions, setBoundSessionMentions] = useState<SessionMention[]>(
    initialDraft?.sessionMentions ?? [],
  );
  const [sessionDragPreview, setSessionDragPreview] = useState<SessionDragPreview | null>(null);
  const [sendPending, setSendPending] = useState(false);
  const [backgroundSendPending, setBackgroundSendPending] = useState(false);
  const [backgroundQueuePending, setBackgroundQueuePending] = useState(false);
  const textareaFocusedRef = useRef(false);
  const lastActiveTypingRef = useRef(false);
  const onActiveTypingChangeRef = useRef(onActiveTypingChange);
  onActiveTypingChangeRef.current = onActiveTypingChange;
  const [modelSwitchPending, setModelSwitchPending] = useState(false);
  const [pathInspection, setPathInspection] = useState<{
    generation: number; scope: string; range: PastedPathRange; attachment?: LocalAttachment;
  } | null>(null);
  const pathCheckGeneration = useRef(0);
  const pathCheckScope = useRef("");
  const scopeIdentity = `${workspaceScope?.project_path ?? ""}:${workspaceScope?.access_mode ?? ""}`;
  pathCheckScope.current = scopeIdentity;
  useEffect(() => () => { pathCheckGeneration.current += 1; }, []);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  const [workspaceErrorAttempt, setWorkspaceErrorAttempt] = useState(0);
  const connectionOfflineRef = useRef(connectionOffline);
  connectionOfflineRef.current = connectionOffline;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaId = useId();
  const paletteId = useId();
  const focusTextarea = useCallback(() => {
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);
  const showToast = useToast();
  const isUserShell = userShellEnabled && value.trimStart().startsWith("!");
  const requiresModelSetup = modelNeedsSetup && !isUserShell;
  const offlineBlocked = blockSendWhileOffline && connectionOffline && !isUserShell;
  const {
    reportError, validatePrompt, maxTextBytes, textTooLargeMessage, upload,
    modelSetupAttempt, showModelSetupHint, promptModelSetup, promptOfflineSend,
  } = useComposerValidation(t, focusTextarea, {
    draftKey, scopeIdentity, ingressLimits, imageInputBlocked, onInspectImagePreset,
    modelNeedsSetup, userShellEnabled, requiresModelSetup, offlineBlocked, onModelBadgeClick,
  });

  const {
    snapshot: queueSnapshot,
    collect: collectQueuedPrompt,
    enqueue: enqueueQueuedPrompt,
    clear: clearQueuedPrompt,
    pause: pauseQueue,
    send: sendQueuedPrompt,
  } = useQueuedPrompt(pendingQueueKey, { isStreaming, activeTurnId, completedTurnIds }, {
    disabled: !!disabled || sendPending || modelSwitchPending || stopPending,
    onSend,
    validate: validatePrompt,
    onSendAttempt: focusTextarea,
  }, temporaryQueueChatId);
  const queuedPrompt = queueSnapshot.prompt;
  const interactionDisabled = !!disabled || sendPending || backgroundSendPending || queueSnapshot.sending;
  const sendDisabled = interactionDisabled || modelSwitchPending || stopPending;
  useEffect(() => {
    if (queueSnapshot.error) reportError(queueSnapshot.error);
  }, [queueSnapshot.error, reportError]);
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);
  const [cliAppMenuDismissed, setCliAppMenuDismissed] = useState(false);
  const [cursorPosition, setCursorPosition] = useState(0);
  const hasTouchPrimaryPointer = useMediaQuery("(hover: none) and (pointer: coarse)");
  const hasCoarsePointer = useMediaQuery("(pointer: coarse)");
  const viewportMobileControls = useMediaQuery("(max-width: 639px)");
  const mobileWorkspaceControls = narrow || viewportMobileControls;
  const isHero = variant === "hero";
  const mobileInlineThread = mobileWorkspaceControls && !isHero;
  const {
    formRef, mentionOverlayRef, compactControls, narrowUsageControls,
    placeholderMeasureRef, resolvedPlaceholder, displayedPlaceholder, nativeDraftSizing,
    resize, measurement,
  } = useComposerSizing(textareaRef, expandable, placeholder, t);
  const { draftExpanded, draftOverflows, draftResizeLabel, toggleDraftSize } = resize;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const queueScope = pendingQueueKey ?? temporaryQueueChatId;
  const previousQueueScope = useRef(queueScope);
  const projectPickerAvailable =
    !workspaceProjectLocked
    && !!workspaceDefaultScope
    && !!onWorkspaceScopeChange
    && !!onLoadWorkspaceProjects
    && !!onBrowseWorkspaceDirectories
    && !!onResolveWorkspaceProject
    && !!onFavoriteWorkspaceProject
    && workspaceControls?.can_change_project !== false;
  const showProjectPicker = projectPickerAvailable && !workspaceControlsHidden;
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
  const { attachments, draftAttachmentsReady, clipboard, onFilePick } = useComposerAttachmentInput(
    initialDraft, ingressLimits, interactionDisabled, upload, reportError, t,
  );
  const { images, addLocal, clear, restoreReadyImages, encoding: encodingFiles, full } = attachments;
  const inspectingPath = pathInspection !== null;
  const { isDragging, onPaste: onAttachmentPaste, onDragEnter, onDragOver, onDragLeave, onDrop } = clipboard;

  useEffect(() => {
    if ((!autoFocus && !onNavigationFocus) || interactionDisabled || hasTouchPrimaryPointer || (workspaceError && showProjectPicker)) {
      return;
    }
    const el = textareaRef.current;
    if (!el) return;
    const id = requestAnimationFrame(() => {
      if (onNavigationFocus || el.ownerDocument.activeElement === el.ownerDocument.body) {
        el.focus({ preventScroll: true });
        onNavigationFocus?.();
      }
    });
    return () => cancelAnimationFrame(id);
  }, [autoFocus, hasTouchPrimaryPointer, interactionDisabled, onNavigationFocus, showProjectPicker, workspaceError]);

  useEffect(() => {
    if (!focusRequest || interactionDisabled) return;
    const id = requestAnimationFrame(() => textareaRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [focusRequest, interactionDisabled]);

  const normalizedQuotedContext = useMemo(() => quoteText(quotedContext), [quotedContext]);

  const readyImages = useMemo(
    () => images.filter((img) =>
      img.status === "ready" && (typeof img.dataUrl === "string" || !!img.local),
    ),
    [images],
  );
  const hasErrors = images.some((img) => img.status === "error");

  const search = { value, cursorPosition, interactionDisabled, isUserShell };
  const commands = useComposerCommands(
    search, slashMenuDismissed,
    { slashCommands, skills, isStreaming, onStop, modelLabel, goalState, locale, t },
  );
  const { skillQuery, recordSlashRecent } = commands;
  const cliAppMention = useComposerMentionQuery(search, cliAppMenuDismissed, onMentionSearch);
  const { anchored, mentionSegments, sessionMentionCatalog, availableSessionMentions } = useComposerMentionSegments(
    draft, images, isUserShell, { cliApps, mcpPresets, sessions, boundSessionMentions },
  );
  const editMentionInput = useCallback((edit: ComposerInputEdit, fromHistory = false) => {
    setDraft({ value: edit.value, anchors: fromHistory ? edit.anchors.filter(r => images.some(i => i.local?.path === r.path)) : edit.anchors });
    setSlashMenuDismissed(false);
    setCliAppMenuDismissed(false);
    setCursorPosition(edit.cursor);
  }, [images]);
  const mentionInput = useComposerMentionInput({
    segments: mentionSegments,
    anchors,
    inputRef: textareaRef,
    onEdit: editMentionInput,
    resetKey: queueScope,
  });
  const hasComposerContent = mentionInput.value.trim().length > 0 || readyImages.length > 0;
  const syncActiveTyping = useCallback((focused: boolean, text: string, composing: boolean) => {
    const next = focused && (text.trim().length > 0 || composing);
    if (next === lastActiveTypingRef.current) return;
    lastActiveTypingRef.current = next;
    onActiveTypingChangeRef.current?.(next);
  }, []);
  useEffect(() => {
    syncActiveTyping(textareaFocusedRef.current, value, mentionInput.isComposing);
  }, [mentionInput.isComposing, syncActiveTyping, value]);
  useEffect(() => () => {
    if (!lastActiveTypingRef.current) return;
    lastActiveTypingRef.current = false;
    onActiveTypingChangeRef.current?.(false);
  }, []);
  const canSend =
    !sendDisabled
    && !requiresModelSetup
    && !offlineBlocked
    && !encodingFiles
    && !hasErrors
    && hasComposerContent;
  const trimmedDraftValue = value.trim();
  const isSlashForBackground = slashCommands.length > 0
    ? isRegisteredSlashCommand(value, slashCommands)
    : trimmedDraftValue.startsWith("/");
  const canSpawnBackground =
    Boolean(onSpawnBackground)
    && !sendDisabled
    && !requiresModelSetup
    && !offlineBlocked
    && !connectionOffline
    && !encodingFiles
    && !hasErrors
    && !isUserShell
    && !isSlashForBackground
    && trimmedDraftValue.length > 0;
  const showBackgroundTurnButton = !onCancelSend && isStreaming && Boolean(onBackgroundTurn);
  const backgroundTurnDisabled = interactionDisabled || stopPending || backgroundTurnPending || connectionOffline;
  const canQueueGuidance =
    !nonBlockingSend
    && isStreaming
    && !isUserShell
    && !sendDisabled
    && !modelNeedsSetup
    && !encodingFiles
    && !hasErrors
    && hasComposerContent
    && (slashCommands.length > 0
      ? !isRegisteredSlashCommand(value, slashCommands)
      : !value.trimStart().startsWith("/"));
  const { rawSelection, replace: replaceMentionInput } = mentionInput;
  const onPaste = useCallback((event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    onAttachmentPaste(event);
    if (event.defaultPrevented || interactionDisabled || isUserShell || !onInspectAttachment) return;
    const raw = event.clipboardData.getData("text/plain");
    const path = pastedFilePath(raw);
    if (!path) return;
    event.preventDefault();
    const selection = rawSelection();
    const pasted = replaceRange(draft, selection, raw);
    const generation = ++pathCheckGeneration.current;
    replaceMentionInput(pasted);
    setPathInspection({ generation, scope: scopeIdentity, range: new PastedPathRange(pasted.value, { start: selection.start, end: pasted.cursor }) });
    void onInspectAttachment(path).then((attachment) => {
      if (generation !== pathCheckGeneration.current) return;
      setPathInspection((current) => current?.generation === generation ? { ...current, attachment } : current);
    }).catch((error: unknown) => {
      if (generation !== pathCheckGeneration.current || pathCheckScope.current !== scopeIdentity) return;
      setPathInspection(null);
      if (error && typeof error === "object" && (error as { status?: unknown }).status === 403) {
        showToast?.({
          message: t("thread.composer.pasteOutsideWorkspace"),
          tone: "info",
          dedupeKey: "composer-paste-outside-workspace",
        });
      }
    });
  }, [draft, interactionDisabled, isUserShell, onAttachmentPaste, onInspectAttachment, rawSelection, replaceMentionInput, scopeIdentity, showToast, t]);

  useLayoutEffect(() => {
    if (!pathInspection) return;
    const caret = rawSelection().start;
    const bounds = !isUserShell && pathInspection.scope === scopeIdentity && pathInspection.range.update(draft.value, caret);
    if (!bounds) {
      pathCheckGeneration.current += 1;
      setPathInspection(null);
      return;
    }
    if (!pathInspection.attachment || mentionInput.isComposing) return;
    const file = pathInspection.attachment;
    if (images.some(img => img.local?.path === file.path) || !addLocal(file)) {
      replaceMentionInput(replaceRange(draft, bounds, file, caret), { preserveFocus: true });
    }
    setPathInspection(null);
  }, [addLocal, draft, images, isUserShell, mentionInput.isComposing, pathInspection, rawSelection, replaceMentionInput, scopeIdentity]);

  const draftText = composerMentionText(mentionInput.segments).raw;
  const sessionDragInsertion = sessionDragPreview
    ? mentionInsertion(
        draft,
        sessionDragPreview.mention.name,
        sessionDragPreview.start,
        sessionDragPreview.end,
      )
    : null;
  const displayMentionSegments = sessionDragInsertion && sessionDragPreview
    ? splitCapabilityMentionSegments(
        sessionDragInsertion.value,
        cliApps,
        mcpPresets,
        sessionMentionCatalog,
      )
    : mentionInput.segments;
  const activeSessionMentions = useBoundSessionMentions(mentionSegments, boundSessionMentions, setBoundSessionMentions);
  useLayoutEffect(() => {
    if (!draftKey || !draftStore || !draftAttachmentsReady) return;
    if (!draftText && images.length === 0 && !quotedContext) {
      draftStore.discard(draftKey);
      return;
    }
    draftStore.set(draftKey, {
      text: draftText,
      ...(anchors.length ? { anchors } : {}),
      attachments: images.flatMap((image): ComposerDraft["attachments"] => (
        image.local ? [image.local] : image.file instanceof File ? [image.file] : []
      )),
      sessionMentions: activeSessionMentions,
      quotedContext,
    }, persistDraft);
  }, [activeSessionMentions, anchors, draftAttachmentsReady, draftKey, draftStore, images, persistDraft, quotedContext, draftText]);
  useEffect(() => {
    if (!draftKey || !draftStore || !persistDraft) return;
    return () => {
      draftStore.flush(draftKey);
    };
  }, [draftKey, draftStore, persistDraft]);
  const { insertableSessionMentions, filteredMentionCandidates } = useComposerMentionCandidates(
    cliAppMention, { cliApps, mcpPresets }, { availableSessionMentions, sessionMentionCatalog, activeSessionMentions },
  );
  const inlineSegments = useMemo(
    () => isUserShell ? displayMentionSegments : withSkillReferences(displayMentionSegments),
    [displayMentionSegments, isUserShell],
  );
  const slashCommand = matchingSlashCommand(sessionDragInsertion?.value ?? draftText, slashCommands);
  const hasInlineDecorations = isUserShell || slashCommand !== null || inlineSegments.some((segment) => segment.kind !== "text");
  const { activeCliMentionApps, activeMcpPresetMentions } = useActiveCapabilityMentions(mentionSegments);
  const handleStop = useCallback(() => {
    pauseQueue();
    onStop?.();
  }, [onStop, pauseQueue]);

  const chooseSkill = useCallback(
    (skill: SkillPaletteItem) => {
      if (skillQuery === null) return;
      recordSlashRecent(skill.command);
      const inserted = skill.command + (draft.value[skillQuery.end] === " " ? "" : " ");
      replaceMentionInput(replaceRange(draft, skillQuery, inserted));
      setSlashMenuDismissed(true);
      setCliAppMenuDismissed(false);
      focusTextarea();
    },
    [draft, focusTextarea, recordSlashRecent, replaceMentionInput, skillQuery],
  );

  const chooseSlashCommand = useCallback(
    (command: SlashPaletteCommand) => {
      if (command.command === "/stop" && isStreaming && onStop) {
        handleStop();
        setDraft({ value: "", anchors: [] });
        setSlashMenuDismissed(true);
        setCliAppMenuDismissed(false);
        focusTextarea();
        return;
      }

      recordSlashRecent(command.command);
      setDraft({ value: command.argHint ? `${command.command} ` : command.command, anchors: [] });
      setSlashMenuDismissed(true);
      setCliAppMenuDismissed(false);
      focusTextarea();
    },
    [focusTextarea, handleStop, isStreaming, onStop, recordSlashRecent],
  );

  const insertMention = useCallback(
    (name: string, start: number, end: number) => {
      replaceMentionInput(mentionInsertion(draft, name, start, end));
      setCliAppMenuDismissed(true);
      setSlashMenuDismissed(false);
      focusTextarea();
    },
    [draft, replaceMentionInput, focusTextarea],
  );

  const chooseMentionCandidate = useCallback(
    (candidate: MentionCandidate) => {
      if (!cliAppMention) return;
      insertMention(candidate.name, cliAppMention.start, cliAppMention.end);
    },
    [cliAppMention, insertMention],
  );

  const {
    commandPalette, mentionPalette, onPaletteKeyDown, paletteBeside, slashPaletteLayout,
    showAnyPalette, activePaletteOptionIndex,
  } = useComposerPalette(
    formRef, isHero, paletteId,
    { ...commands, chooseSkill, chooseSlashCommand, setSlashMenuDismissed },
    { cliAppMention, filteredMentionCandidates, chooseMentionCandidate, setCliAppMenuDismissed },
  );

  useComposerDraftMeasurement(measurement, mentionInput);

  const appendTranscription = useCallback((text: string) => {
    const transcript = text.trim();
    if (!transcript) return;
    setDraft((current) => {
      if (!current.value.trim()) return { value: transcript, anchors: [] };
      const end = current.value.length;
      return replaceRange(current, { start: end, end }, /\s$/.test(current.value) ? transcript : " " + transcript);
    });
    setSlashMenuDismissed(false);
    setCliAppMenuDismissed(false);
    focusTextarea();
  }, [focusTextarea]);

  const transcribeAudio = useMemo(() => (
    onTranscribeAudio
      ? (dataUrl: string, options?: { durationMs?: number }) => {
          if (connectionOfflineRef.current) {
            return Promise.reject(new Error("offline"));
          }
          return onTranscribeAudio(dataUrl, options);
        }
      : undefined
  ), [onTranscribeAudio]);

  const {
    recorder: voiceRecorder,
    shortcutLabel: voiceShortcutLabel, shortcutAria, canSendQueuedPrompt,
  } = useComposerVoiceInput({
    disabled: interactionDisabled || connectionOffline,
    hostRef: formRef,
    scopeKey: pendingQueueKey ?? draftKey,
    onTranscribeAudio: transcribeAudio,
    onTranscript: appendTranscription,
    wantsWav: transcriptionProvider === "xiaomi_mimo",
  });

  useLayoutEffect(() => {
    if (previousQueueScope.current === queueScope) return;
    previousQueueScope.current = queueScope;
    pathCheckGeneration.current += 1;
    setPathInspection(null);
    setDraft({ value: "", anchors: [] });
    setBoundSessionMentions([]);
    setSlashMenuDismissed(false);
    setCliAppMenuDismissed(false);
    setCursorPosition(0);
    clear();
  }, [clear, queueScope]);

  const { handleSessionDrop, previewSessionDrop } = useComposerSessionDrop(
    sessionDragPreview, setSessionDragPreview, insertableSessionMentions, interactionDisabled, rawSelection, insertMention,
  );

  const clearComposerText = useCallback((restoreFocus = true) => {
    setDraft({ value: "", anchors: [] });
    setSlashMenuDismissed(false);
    setCliAppMenuDismissed(false);
    setCursorPosition(0);
    if (restoreFocus) focusTextarea();
  }, [focusTextarea]);

  const collectGuidancePrompt = useCallback(() => {
    const attachedCliApps = activeCliMentionApps.map(cliAppMentionPayload);
    const attachedMcpPresets = activeMcpPresetMentions.map(mcpPresetMentionPayload);
    return collectQueuedPrompt({
      text: value,
      ...(anchors.length ? { anchors } : {}),
      images: readyImagesToQueuedImages(readyImages),
      quotedContext,
      sessionMentions: activeSessionMentions,
      ...(attachedCliApps.length > 0 ? { cliApps: attachedCliApps } : {}),
      ...(attachedMcpPresets.length > 0 ? { mcpPresets: attachedMcpPresets } : {}),
    });
  }, [activeCliMentionApps, activeMcpPresetMentions, activeSessionMentions, anchors, collectQueuedPrompt, quotedContext, readyImages, value]);

  const queueGuidancePrompt = useCallback(() => {
    if (pathInspection) {
      pathCheckGeneration.current += 1;
      setPathInspection(null);
    }
    if (!enqueueQueuedPrompt(collectGuidancePrompt())) return;
    clear();
    clearComposerText();
    onQuotedContextChange?.(null);
  }, [clear, clearComposerText, collectGuidancePrompt, onQuotedContextChange, enqueueQueuedPrompt, pathInspection]);

  const removeQueuedPrompt = useCallback(() => {
    clearQueuedPrompt();
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [clearQueuedPrompt]);

  const backgroundQueuedPrompt = useCallback((pending: QueuedPromptContent) => {
    if (!onSpawnBackground || sendDisabled || connectionOffline || backgroundQueuePending) return;
    const rawContent = attachmentCaption(pending.text, pending.anchors, pending.images).trim();
    const content = formatQuotedUserMessage(rawContent, quoteText(pending.quotedContext ?? null)).trim();
    if (!content) return;
    const payload = queuedImagesToSendImages(pending.images);
    const result = onSpawnBackground(content, payload);
    if (result instanceof Promise) {
      setBackgroundQueuePending(true);
      void result
        .then((accepted) => {
          if (accepted !== false) {
            clearQueuedPrompt();
            focusTextarea();
          }
        })
        .catch((error: unknown) => {
          reportError(error instanceof Error ? error.message : t("thread.composer.spawnBackgroundFailed"));
        })
        .finally(() => setBackgroundQueuePending(false));
      return;
    }
    if (result !== false) {
      clearQueuedPrompt();
      focusTextarea();
    }
  }, [
    backgroundQueuePending,
    clearQueuedPrompt,
    connectionOffline,
    focusTextarea,
    onSpawnBackground,
    reportError,
    sendDisabled,
    t,
  ]);

  const submitBackground = useCallback(() => {
    if (!onSpawnBackground || !canSpawnBackground || backgroundSendPending) return;
    if (pathInspection) {
      pathCheckGeneration.current += 1;
      setPathInspection(null);
    }
    const outgoingImages = readyImagesToQueuedImages(readyImages);
    const rawContent = attachmentCaption(value, anchors, outgoingImages).trim();
    const content = formatQuotedUserMessage(rawContent, normalizedQuotedContext).trim();
    if (!content) return;
    if (utf8Bytes(content) > maxTextBytes) {
      reportError(textTooLargeMessage());
      return;
    }
    const payload = queuedImagesToSendImages(outgoingImages);
    const submittedDraft = draftKey ? draftStore?.get(draftKey) : undefined;
    const finishBackgroundSend = () => {
      if (draftKey && draftStore && draftStore.get(draftKey) !== submittedDraft) return;
      if (draftKey) draftStore?.discard(draftKey);
      if (hasTouchPrimaryPointer) textareaRef.current?.blur();
      clear();
      clearComposerText(!hasTouchPrimaryPointer);
      onQuotedContextChange?.(null);
    };
    const result = onSpawnBackground(content, payload);
    if (result instanceof Promise) {
      setBackgroundSendPending(true);
      void result
        .then((accepted) => {
          if (accepted !== false) finishBackgroundSend();
        })
        .catch((error: unknown) => {
          reportError(error instanceof Error ? error.message : t("thread.composer.spawnBackgroundFailed"));
        })
        .finally(() => setBackgroundSendPending(false));
      return;
    }
    if (result !== false) finishBackgroundSend();
  }, [
    anchors,
    backgroundSendPending,
    canSpawnBackground,
    clear,
    clearComposerText,
    draftKey,
    draftStore,
    hasTouchPrimaryPointer,
    maxTextBytes,
    normalizedQuotedContext,
    onQuotedContextChange,
    onSpawnBackground,
    pathInspection,
    readyImages,
    reportError,
    t,
    textTooLargeMessage,
    value,
  ]);

  const handleBackgroundTurn = useCallback(() => {
    if (!onBackgroundTurn || backgroundTurnDisabled) return;
    const result = onBackgroundTurn();
    if (result instanceof Promise) {
      void result.catch((error: unknown) => {
        reportError(error instanceof Error ? error.message : t("thread.composer.backgroundTurnFailed"));
      });
    }
  }, [backgroundTurnDisabled, onBackgroundTurn, reportError, t]);

  useEffect(() => {
    if (!showBackgroundTurnButton) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented
        || event.isComposing
        || event.repeat
        || !event.ctrlKey
        || !event.shiftKey
        || event.altKey
        || event.metaKey
        || (event.code !== "KeyB" && event.key.toLowerCase() !== "b")
      ) return;
      if (hasAnyOverlayMounted()) return;
      if (formRef.current?.closest("[hidden], [inert]")) return;
      event.preventDefault();
      handleBackgroundTurn();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [formRef, handleBackgroundTurn, showBackgroundTurnButton]);

  const editQueuedPrompt = useCallback((pending: QueuedPromptContent) => {
    if (pathInspection) {
      pathCheckGeneration.current += 1;
      setPathInspection(null);
    }
    const prompt = hasComposerContent || normalizedQuotedContext ? collectGuidancePrompt() : pending;
    clearQueuedPrompt();
    replaceMentionInput({ value: prompt.text, cursor: prompt.text.length, anchors: prompt.anchors ?? [] });
    setBoundSessionMentions(prompt.sessionMentions ?? []);
    setSlashMenuDismissed(false);
    setCliAppMenuDismissed(false);
    onQuotedContextChange?.(prompt.quotedContext ?? null);
    if (prompt.images?.length) {
      restoreReadyImages(prompt.images as RestoredReadyImage[]);
    } else {
      clear();
    }
    focusTextarea();
  }, [clear, collectGuidancePrompt, hasComposerContent, normalizedQuotedContext, onQuotedContextChange, pathInspection, replaceMentionInput, focusTextarea, restoreReadyImages, clearQueuedPrompt]);

  const submit = useCallback(() => {
    if (requiresModelSetup) {
      if (hasComposerContent) {
        promptModelSetup();
      }
      return;
    }
    if (offlineBlocked) {
      if (hasComposerContent) {
        promptOfflineSend();
      }
      return;
    }
    if (!canSend) return;
    if (pathInspection) {
      pathCheckGeneration.current += 1;
      setPathInspection(null);
    }
    if (isUserShell && (images.length > 0 || normalizedQuotedContext)) {
      reportError(t("thread.composer.shell.removeContext"));
      return;
    }
    const outgoingImages = readyImagesToQueuedImages(readyImages);
    const content = attachmentCaption(value, anchors, outgoingImages).trim();
    if (utf8Bytes(formatQuotedUserMessage(content, normalizedQuotedContext)) > maxTextBytes) {
      reportError(textTooLargeMessage());
      return;
    }
    const payload = queuedImagesToSendImages(outgoingImages);
    const attachedCliApps = activeCliMentionApps.map(cliAppMentionPayload);
    const attachedMcpPresets = activeMcpPresetMentions.map(mcpPresetMentionPayload);
    const hasNoMentions =
      attachedCliApps.length === 0
      && attachedMcpPresets.length === 0
      && activeSessionMentions.length === 0;
    const rawSlashLifecycle = hasNoMentions
      ? slashCommandLifecycle(content, slashCommands)
      : null;
    if (
      rawSlashLifecycle === "stop_active_turn"
      && onStop
    ) {
      handleStop();
      clearComposerText();
      return;
    }
    const hasPlainTextCommandPayload = payload === undefined && hasNoMentions;
    const slashLifecycle = hasPlainTextCommandPayload ? rawSlashLifecycle : null;
    const isPlainNamedLocalTrigger = hasPlainTextCommandPayload
      && isNamedLocalTriggerCommand(content, slashCommands);
    const isSideChannel = isUserShell || isSideChannelLifecycle(slashLifecycle) || isPlainNamedLocalTrigger;
    const preservesQuoteOnSlash = isSideChannelLifecycle(slashLifecycle) && !isPlainNamedLocalTrigger;
    const finalizeActiveTurn =
      slashLifecycle === "finalize_active_turn";
    const options: SendOptions | undefined = !isUserShell && (
      attachedCliApps.length > 0
      || attachedMcpPresets.length > 0
      || activeSessionMentions.length > 0
      || (normalizedQuotedContext && !preservesQuoteOnSlash)
    )
        ? {
            ...(attachedCliApps.length > 0 ? { cliApps: attachedCliApps } : {}),
            ...(attachedMcpPresets.length > 0 ? { mcpPresets: attachedMcpPresets } : {}),
            ...(activeSessionMentions.length > 0
              ? { sessionMentions: activeSessionMentions }
              : {}),
            ...(normalizedQuotedContext && !preservesQuoteOnSlash ? { quotedContext: normalizedQuotedContext } : {}),
          }
        : undefined;
    if (!isUserShell && !slashLifecycle && !isPlainNamedLocalTrigger) {
      const prompt = collectGuidancePrompt();
      if (!validatePrompt(prompt)) return;
      if (queuedPrompt) {
        sendQueuedPrompt(prompt, options);
        if (draftKey) draftStore?.discard(draftKey);
        clear();
        clearComposerText(!hasTouchPrimaryPointer);
        onQuotedContextChange?.(null);
        return;
      }
    }
    const submittedDraft = draftKey ? draftStore?.get(draftKey) : undefined;
    const finishSend = () => {
      if (draftKey && draftStore && draftStore.get(draftKey) !== submittedDraft) return;
      if (!preservesQuoteOnSlash && draftKey) draftStore?.discard(draftKey);
      if (hasTouchPrimaryPointer) textareaRef.current?.blur();
      if ((!isStreaming && !isUserShell) || finalizeActiveTurn || nonBlockingSend) clearQueuedPrompt();
      if (!preservesQuoteOnSlash) clear();
      clearComposerText(!hasTouchPrimaryPointer);
      if (!preservesQuoteOnSlash) onQuotedContextChange?.(null);
    };
    const result = onSend(
      content,
      payload,
      isSideChannel
        ? {
            ...options,
            sideChannel: true,
            ...(isUserShell ? { userShell: true } : {}),
            ...(finalizeActiveTurn ? { finalizeActiveTurn } : {}),
            ...(isPlainNamedLocalTrigger ? { createLocalTrigger: true } : {}),
          }
        : (isStreaming && !nonBlockingSend) ? { ...options, continueActiveTurn: true } : options,
    );
    if (result instanceof Promise) {
      setSendPending(true);
      void result
        .then((accepted) => {
          if (accepted !== false) finishSend();
        })
        .catch((error: unknown) => {
          reportError(error instanceof Error ? error.message : "Failed to send message");
        })
        .finally(() => setSendPending(false));
      return;
    }
    if (result !== false) finishSend();
  }, [
    activeCliMentionApps,
    anchors,
    activeMcpPresetMentions,
    activeSessionMentions,
    canSend,
    draftKey,
    draftStore,
    clear,
    clearComposerText,
    collectGuidancePrompt,
    queuedPrompt,
    validatePrompt,
    sendQueuedPrompt,
    clearQueuedPrompt,
    hasTouchPrimaryPointer,
    hasComposerContent,
    handleStop,
    images.length,
    isStreaming,
    isUserShell,
    maxTextBytes,
    nonBlockingSend,
    offlineBlocked,
    pathInspection,
    promptModelSetup,
    promptOfflineSend,
    requiresModelSetup,
    onSend,
    onStop,
    onQuotedContextChange,
    normalizedQuotedContext,
    readyImages,
    slashCommands,
    t,
    textTooLargeMessage,
    reportError,
    value,
  ]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // WebKit can fire compositionend before the IME's Enter, leaving only keyCode 229.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || mentionInput.isComposing) return;
    mentionInput.onKeyDown(e);
    if (e.defaultPrevented || onPaletteKeyDown(e)) return;
    if (
      e.ctrlKey
      && e.shiftKey
      && !e.altKey
      && !e.metaKey
      && (e.code === "KeyB" || e.key.toLowerCase() === "b")
      && showBackgroundTurnButton
      && !backgroundTurnDisabled
    ) {
      e.preventDefault();
      if (!e.repeat) handleBackgroundTurn();
      return;
    }
    if (
      e.key === "Enter"
      && e.altKey
      && !e.shiftKey
      && !e.ctrlKey
      && !e.metaKey
    ) {
      if (canSpawnBackground) {
        e.preventDefault();
        if (!e.repeat) submitBackground();
      }
      return;
    }
    if (
      e.key === "Enter"
      && !e.shiftKey
      && !e.altKey
      && !e.ctrlKey
      && !e.metaKey
      && hasCoarsePointer
    ) {
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (canQueueGuidance) {
        if (!e.repeat) queueGuidancePrompt();
        return;
      }
      if (
        queuedPrompt
        && value.length === 0
        && images.length === 0
        && !e.altKey
        && !e.ctrlKey
        && !e.metaKey
      ) {
        if (!e.repeat && canSendQueuedPrompt()) {
          sendQueuedPrompt(queuedPrompt);
        }
        return;
      }
      if (!requiresModelSetup || !e.repeat) submit();
    }
  };

  const tray = useComposerAttachmentTray(textareaRef, attachments, draft, anchored, replaceMentionInput);

  const attachButtonDisabled = interactionDisabled || full;
  const { cancelPress: cancelVoicePress, recording, state: voiceState } = voiceRecorder;
  const isRecording = recording !== null;
  const showVoiceButton = !onCancelSend && Boolean(onTranscribeAudio) && (
    voiceState !== "idle"
    || (!hasComposerContent && images.length === 0 && !isStreaming && !modelNeedsSetup)
  );
  useEffect(() => {
    if (!showVoiceButton) cancelVoicePress();
  }, [cancelVoicePress, showVoiceButton]);
  const voiceButtonLabel =
    isRecording
      ? t("thread.composer.voice.stop")
      : voiceState === "transcribing"
        ? t("thread.composer.voice.transcribing")
        : t("thread.composer.tools.voice");
  const voiceButtonTooltip = voiceState === "idle"
    ? (connectionOffline ? t("thread.composer.offlineBeforeSending") : t("thread.composer.voice.hint"))
    : voiceButtonLabel;
  const showStopButton = !!onCancelSend || (isStreaming && !!onStop && !canSend);
  const stopDisabled = !onCancelSend && (interactionDisabled || stopPending);
  const actionState: ComposerActionState = showVoiceButton
    ? voiceState === "transcribing" ? "busy" : isRecording ? "recording" : "voice"
    : showStopButton ? stopPending ? "busy" : "stop" : canSend || !isStreaming ? "send" : "busy";
  const relaxedHeroInput = isHero && images.length === 0 && !isStreaming;
  const handleWorkspaceScopeChange = useMemo(() => (
    onWorkspaceScopeChange
      ? (next: WorkspaceScopePayload) => {
          if (connectionOffline && workspaceError) {
            setWorkspaceErrorAttempt((attempt) => attempt + 1);
          }
          onWorkspaceScopeChange(next);
        }
      : undefined
  ), [connectionOffline, onWorkspaceScopeChange, workspaceError]);
  const mobileOverview = withOverview && viewportMobileControls;
  const accessControl = workspaceScope && !workspaceControlsHidden ? (
    <WorkspaceAccessMenu
      scope={workspaceScope}
      disabled={interactionDisabled || workspaceScopeDisabled}
      onChange={handleWorkspaceScopeChange}
      hintBoundaryRef={formRef}
    />
  ) : null;
  const workspaceControl = showProjectPicker ? (
    <WorkspaceProjectPicker
      layoutAnchor={workspacePickerLayoutAnchor}
      hostOnline={hostOnline}
      disabled={interactionDisabled || workspaceScopeDisabled}
      scope={workspaceScope}
      defaultScope={workspaceDefaultScope}
      controls={workspaceControls}
      error={workspaceError}
      onOpenChange={setWorkspacePickerOpen}
      onFavoriteProject={onFavoriteWorkspaceProject}
      onResolveProject={onResolveWorkspaceProject}
      onLoadProjects={onLoadWorkspaceProjects}
      onBrowseDirectories={onBrowseWorkspaceDirectories}
      onChange={handleWorkspaceScopeChange}
    />
  ) : null;
  const modelControl = modelLabel && !isRecording ? (
    <ModelPresetBadge
      label={modelLabel}
      modelDetail={modelDetail}
      modelPreset={modelPreset}
      modelPresets={modelPresets}
      modelOptionsControl={modelOptionsControl}
      onMenuOpenChange={onModelMenuOpenChange}
      disabled={sendDisabled}
      onPresetChange={onModelPresetChange && ((name) => {
        const selection = onModelPresetChange(name);
        if (!selection) return;
        setModelSwitchPending(true);
        void selection.catch((error: unknown) => {
          pauseQueue();
          reportError(error instanceof Error ? error.message : t("message.agentActivity.commandFailed"));
        }).finally(() => setModelSwitchPending(false));
      })}
      onManageModels={onManageModels}
      onRequestComposerFocus={() => textareaRef.current?.focus()}
      provider={modelProvider}
      providerLabel={modelProviderLabel}
      needsSetup={modelNeedsSetup}
      setupAttempt={showModelSetupHint ? modelSetupAttempt : 0}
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
    ? renderContextUsage?.({ showLabel: usageInMeta, compactLabel: mobileWorkspaceControls }) : null;
  const showBackgroundSendButton = !showBackgroundTurnButton && !isStreaming && canSpawnBackground && !showVoiceButton;
  const hasSecondaryActionInRow = showBackgroundTurnButton || showBackgroundSendButton;
  const inputTextClasses = cn(
    "w-full resize-none bg-transparent text-composer [text-autospace:no-autospace]",
    mobileInlineThread
      ? cn(
          "min-h-[36px] py-[7px] ps-[2.5rem] leading-[1.375]",
          hasSecondaryActionInRow ? "pe-[5.25rem]" : "pe-[2.5rem]",
        )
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
      data-palette-beside={paletteBeside || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onDragEnter={(event) => {
        if (!previewSessionDrop(event)) onDragEnter(event);
      }}
      onDragOver={(event) => {
        if (!previewSessionDrop(event)) onDragOver(event);
      }}
      onDragLeave={(event) => {
        if (!hasDraggedSession(event.dataTransfer)) {
          onDragLeave(event);
          return;
        }
        const nextTarget = event.relatedTarget;
        if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
          setSessionDragPreview(null);
        }
      }}
      onDrop={(event) => {
        if (!handleSessionDrop(event)) onDrop(event);
      }}
      className={cn(
        "thread-composer-form relative w-full [--composer-action-margin:0px]",
        isHero
          ? "px-0 [--composer-action-size:2rem] [--composer-footer-inset:0.75rem] sm:[--composer-footer-inset:1rem]"
          : "px-1 pb-0 pt-1 [--composer-action-size:2.25rem] [--composer-footer-inset:0.625rem] sm:px-0 sm:pb-1.5 sm:[--composer-footer-inset:0.75rem]",
        paletteBeside && "grid grid-cols-2 items-start gap-2 p-0",
      )}
    >
      {commandPalette}
      {mentionPalette}
      <div
        ref={assignComposerSurfaceRef}
        style={paletteBeside ? { maxHeight: slashPaletteLayout.maxHeight, overflowY: "auto" } : undefined}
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
        {queuedPrompt ? (
          <QueuedPromptPreview
            prompt={queuedPrompt}
            autoPaused={queuedPrompt.autoPaused === true}
            pausedLabel={t("thread.sessionInfo.next.disabled")}
            disabled={sendDisabled}
            editDisabled={encodingFiles || hasErrors}
            label={t("thread.composer.queued.label")}
            guideLabel={t("thread.composer.queued.guide")}
            backgroundLabel={onSpawnBackground ? t("thread.composer.queued.runInBackground") : undefined}
            backgroundPending={backgroundQueuePending}
            deleteLabel={t("thread.composer.queued.delete")}
            editLabel={t("thread.composer.queued.edit")}
            onGuide={() => sendQueuedPrompt(queuedPrompt)}
            onBackground={
              onSpawnBackground && !connectionOffline
                ? () => backgroundQueuedPrompt(queuedPrompt)
                : undefined
            }
            onDelete={removeQueuedPrompt}
            onEdit={() => editQueuedPrompt(queuedPrompt)}
          />
        ) : null}
        {!onCancelSend && images.length > 0 ? (
          <ComposerAttachmentTray tray={tray} upload={upload} motionAllowed={motionAllowed} t={t} />
        ) : null}
        <AnimatedPresencePanel open={!onCancelSend && Boolean(normalizedQuotedContext)}>
          {normalizedQuotedContext ? (
            <ComposerQuotes value={quotedContext} onReveal={onRevealQuote} onChange={value => {
              onQuotedContextChange?.(value);
              if (!value) requestAnimationFrame(() => textareaRef.current?.focus());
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
              ghostRange={sessionDragInsertion
                ? { start: sessionDragInsertion.tokenStart, end: sessionDragInsertion.tokenEnd }
                : null}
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
            onFocus={() => {
              textareaFocusedRef.current = true;
              syncActiveTyping(true, value, mentionInput.isComposing);
            }}
            onBlur={() => {
              textareaFocusedRef.current = false;
              syncActiveTyping(false, value, mentionInput.isComposing);
            }}
            onKeyUp={() => setCursorPosition(rawSelection().start)}
            onSelect={() => setCursorPosition(rawSelection().start)}
            onClick={() => {
              const { start, end } = rawSelection();
              setCursorPosition(start);
              const ref = start === end && anchored.find(r => r.start < start && start < r.end);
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
            aria-label={inputAriaLabel ?? t("thread.composer.inputAria")}
            aria-description={sessionDragPreview ? undefined : resolvedPlaceholder}
            aria-haspopup="listbox"
            aria-autocomplete="list"
            aria-expanded={showAnyPalette}
            aria-controls={showAnyPalette ? paletteId : undefined}
            aria-activedescendant={showAnyPalette ? `${paletteId}-option-${activePaletteOptionIndex}` : undefined}
            className={cn(
              inputTextClasses,
              "relative z-10 block caret-foreground placeholder:text-muted-foreground",
              "focus:outline-none focus-visible:outline-none",
              "disabled:cursor-not-allowed",
              hasInlineDecorations && "text-transparent selection:bg-primary/20",
            )}
          />
          <Scrollbar viewport={textareaRef} compact />
        </div>
        {requiresModelSetup && (
          <p role="status" className="sr-only">
            {showModelSetupHint ? t("thread.composer.setupBeforeSending") : null}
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
          <div
            className="thread-composer-footer-primary flex min-w-0 flex-1 basis-0 items-center gap-1"
          >
            <input
              ref={fileInputRef}
              type="file"
              accept={ACCEPT_ATTR}
              multiple
              hidden
              onChange={onFilePick}
            />
            <Button
              type="button"
              size="icon"
              variant="icon"
              disabled={attachButtonDisabled}
              aria-label={t("thread.composer.attachImage")}
              onClick={() => fileInputRef.current?.click()}
              className={cn(
                "thread-composer-action thread-composer-round-action touch-target shrink-0 rounded-xl text-muted-foreground hover:text-foreground",
                "h-[var(--composer-action-size)] w-[var(--composer-action-size)]",
              )}
            >
              <AttachIcon className="h-3.5 w-3.5" />
            </Button>
            {mobileOverview ? workspaceControl : null}
            {mobileOverview || !mobileWorkspaceControls ? accessControl : null}
            {!mobileWorkspaceControls ? targetPaneControl : null}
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
            {showVoiceButton && (isRecording || voiceState === "transcribing") ? (
              <Button
                type="button"
                size="icon"
                variant="icon"
                aria-label={t("common.cancel")}
                title={t("common.cancel")}
                onClick={voiceRecorder.cancelRecording}
                className={cn(
                  "thread-composer-action thread-composer-round-action touch-target shrink-0 rounded-full text-muted-foreground hover:text-foreground",
                  isHero ? "h-8 w-8" : "h-9 w-9",
                )}
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </Button>
            ) : null}
            {expandable && (draftExpanded || draftOverflows) ? (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      variant="icon"
                      disabled={interactionDisabled}
                      aria-label={draftResizeLabel}
                      aria-expanded={draftExpanded}
                      aria-controls={textareaId}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={toggleDraftSize}
                      className="thread-composer-action thread-composer-round-action touch-target h-[var(--composer-action-size)] w-[var(--composer-action-size)] shrink-0 rounded-xl text-muted-foreground hover:text-foreground"
                    >
                      <BlurMorph contentKey={draftExpanded ? "min" : "max"} variant="icon">
                        {draftExpanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
                      </BlurMorph>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{draftResizeLabel}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : null}
            {!mobileInlineThread ? modelControl : null}
            {!usageInMeta ? usageControl : null}
            <div
              data-testid="composer-primary-action-row"
              className={cn(
                "flex shrink-0 items-center",
                isHero ? "gap-1.5" : mobileInlineThread ? "gap-1" : "gap-2",
              )}
            >
            {showBackgroundTurnButton ? (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size={compactControls || mobileInlineThread ? "icon" : "sm"}
                      disabled={backgroundTurnDisabled}
                      aria-busy={backgroundTurnPending || undefined}
                      aria-label={t("thread.composer.backgroundTurn")}
                      aria-keyshortcuts="Control+Shift+B"
                      data-testid="composer-background-turn"
                      onClick={handleBackgroundTurn}
                      className={cn(
                        "thread-composer-action touch-target shrink-0 rounded-full border border-foreground/[0.08] bg-foreground/[0.04] text-foreground/80 transition-colors hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]",
                        compactControls || mobileInlineThread
                          ? cn("thread-composer-round-action", isHero ? "h-8 w-8" : "h-9 w-9")
                          : cn("gap-1.5 whitespace-nowrap px-3 text-[12px] font-medium", isHero ? "h-8" : "h-9"),
                      )}
                    >
                      {backgroundTurnPending ? (
                        <LoadingRing className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <DelegationIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      )}
                      {!compactControls && !mobileInlineThread ? (
                        <span>{t("thread.composer.backgroundTurn")}</span>
                      ) : null}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent
                    side="top"
                    align="center"
                    className="flex items-center gap-2 rounded-full border border-border/70 bg-popover py-1.5 ps-3.5 pe-2 text-[13px] font-medium text-popover-foreground shadow-[0_8px_24px_rgba(15,23,42,0.13)] dark:border-white/10"
                  >
                    <span>{t("thread.composer.backgroundTurn")}</span>
                    <kbd className="rounded-full bg-muted px-2 py-0.5 font-sans text-[12px] font-semibold leading-none text-muted-foreground dark:bg-white/10">
                      Ctrl+Shift+B
                    </kbd>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : showBackgroundSendButton ? (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      disabled={backgroundSendPending}
                      aria-busy={backgroundSendPending || undefined}
                      aria-label={t("thread.composer.runInBackground")}
                      aria-keyshortcuts="Alt+Enter"
                      data-testid="composer-background-send"
                      onClick={submitBackground}
                      className={cn(
                        "thread-composer-action thread-composer-round-action touch-target shrink-0 rounded-full border border-foreground/[0.08] bg-foreground/[0.04] text-foreground/75 transition-colors hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]",
                        isHero ? "h-8 w-8" : "h-9 w-9",
                      )}
                    >
                      {backgroundSendPending ? (
                        <LoadingRing className="h-3.5 w-3.5" />
                      ) : (
                        <DelegationIcon className="h-3.5 w-3.5" aria-hidden />
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent
                    side="top"
                    align="center"
                    className="flex items-center gap-2 rounded-full border border-border/70 bg-popover py-1.5 ps-3.5 pe-2 text-[13px] font-medium text-popover-foreground shadow-[0_8px_24px_rgba(15,23,42,0.13)] dark:border-white/10"
                  >
                    <span>{t("thread.composer.runInBackground")}</span>
                    <kbd className="rounded-full bg-muted px-2 py-0.5 font-sans text-[12px] font-semibold leading-none text-muted-foreground dark:bg-white/10">
                      Alt+Enter
                    </kbd>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : null}
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  {(requiresModelSetup || offlineBlocked) && !showVoiceButton && !showStopButton ? (
                    <span
                      data-testid={requiresModelSetup ? "composer-send-disabled-trigger" : "composer-send-offline-trigger"}
                      className="inline-flex cursor-not-allowed rounded-full"
                      onClick={() => {
                        if (requiresModelSetup) promptModelSetup();
                        else promptOfflineSend();
                      }}
                    >
                      <Button
                        type="submit"
                        size="icon"
                        disabled
                        aria-label={t("thread.composer.send")}
                        className={cn(
                          "composer-primary-action thread-composer-action thread-composer-round-action touch-target pointer-events-none rounded-full bg-clip-padding",
                          "border border-transparent bg-foreground text-background hover:bg-foreground/90 hover:text-background disabled:border-transparent disabled:bg-foreground/[0.12] disabled:text-muted-foreground",
                          isHero ? "h-8 w-8" : "h-9 w-9",
                        )}
                      >
                        <ComposerActionIcon state={actionState} />
                      </Button>
                    </span>
                  ) : (
                    <Button
                      type={showVoiceButton || showStopButton ? "button" : "submit"}
                      size="icon"
                      aria-busy={stopPending || undefined}
                      disabled={showVoiceButton ? voiceRecorder.buttonDisabled : showStopButton ? stopDisabled : !canSend}
                      aria-label={
                        showVoiceButton
                          ? voiceButtonLabel
                          : showStopButton
                            ? t(onCancelSend ? "common.cancel" : "thread.composer.stop")
                            : isUserShell ? t("thread.composer.shell.run") : t("thread.composer.send")
                      }
                      aria-keyshortcuts={showVoiceButton ? shortcutAria : undefined}
                      onPointerDown={showVoiceButton ? voiceRecorder.beginPress : undefined}
                      onPointerUp={onTranscribeAudio ? voiceRecorder.endPress : undefined}
                      onPointerCancel={onTranscribeAudio ? voiceRecorder.endPress : undefined}
                      onClickCapture={event => {
                        if (!voiceRecorder.consumeSuppressedClick()) return;
                        event.preventDefault();
                        event.stopPropagation();
                      }}
                      onClick={onCancelSend ? event => {
                        event.preventDefault();
                        onCancelSend();
                      } : showVoiceButton ? voiceRecorder.handleClick : showStopButton ? handleStop : undefined}
                      data-accent={(actionState === "voice" && !isRecording) || (actionState === "send" && !connectionOffline) || undefined}
                      data-offline-degraded={connectionOffline && actionState === "send" ? "true" : undefined}
                      className={cn(
                        "composer-primary-action thread-composer-action thread-composer-round-action touch-target rounded-full bg-clip-padding",
                        actionState === "stop"
                          ? "border border-transparent bg-foreground/[0.045] text-foreground/85 hover:bg-foreground/[0.08] hover:text-foreground disabled:text-muted-foreground/50"
                          : actionState === "voice"
                            ? "border border-transparent bg-foreground/75 text-background hover:bg-foreground/[0.85] hover:text-background disabled:bg-foreground/[0.12] disabled:text-muted-foreground"
                            : connectionOffline
                              ? "border border-amber-500/40 bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
                              : "border border-transparent bg-foreground text-background hover:bg-foreground/90 hover:text-background disabled:border-foreground disabled:bg-foreground disabled:text-background",
                        actionState === "send" && "disabled:border-transparent disabled:bg-foreground/[0.12] disabled:text-muted-foreground",
                        showVoiceButton && isRecording && "border-transparent bg-red-500 text-white hover:bg-red-500 hover:text-white",
                        isHero ? "h-8 w-8" : "h-9 w-9",
                      )}
                    >
                      {isUserShell && actionState === "send"
                        ? <ToolRunIcon className="h-4 w-4" />
                        : <ComposerActionIcon state={actionState} />}
                    </Button>
                  )}
                </TooltipTrigger>
                {showVoiceButton ? (
                  <TooltipContent
                    side="top"
                    align="center"
                    className={cn(
                      "flex items-center gap-2 rounded-full border border-border/70 bg-popover py-1.5 text-[13px] font-medium text-popover-foreground shadow-[0_8px_24px_rgba(15,23,42,0.13)] dark:border-white/10",
                      voiceState === "idle" && !connectionOffline ? "ps-3.5 pe-2" : "px-3.5",
                    )}
                  >
                    <span>{voiceButtonTooltip}</span>
                    {voiceState === "idle" && !connectionOffline ? (
                      <kbd className="rounded-full bg-muted px-2 py-0.5 font-sans text-[12px] font-semibold leading-none text-muted-foreground dark:bg-white/10">
                        {voiceShortcutLabel}
                      </kbd>
                    ) : null}
                  </TooltipContent>
                ) : showStopButton && stopHint ? (
                  <TooltipContent>{stopHint}</TooltipContent>
                ) : isUserShell ? (
                  <TooltipContent>{t("thread.composer.shell.run")}</TooltipContent>
                ) : requiresModelSetup && !showStopButton ? (
                  <TooltipContent>{t("thread.composer.setupBeforeSending")}</TooltipContent>
                ) : connectionOffline && !showStopButton ? (
                  <TooltipContent>{t("thread.composer.offlineBeforeSending")}</TooltipContent>
                ) : inspectingPath && !showStopButton ? (
                  <TooltipContent>{t("fileActions.loading")}</TooltipContent>
                ) : null}
              </Tooltip>
            </TooltipProvider>
            </div>
          </div>
        </div>
      </div>
      {metaWorkspace || metaAccess || footerGoal || (mobileInlineThread && modelControl) || (usageInMeta && usageControl) ? (
        <div ref={mobileInlineThread ? selectionToolbarRef : undefined} className={cn(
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

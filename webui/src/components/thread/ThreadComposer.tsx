import type { ModelOptionsControlProps } from "@/components/thread/ModelOptionsControl";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, BlurMorph, RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { AnimatePresence, motion } from "motion/react";
import { pastedFilePath, PastedPathRange, type LocalAttachment } from "../../../../packages/client-events/attachments";
import {
  AttachIcon,
  CornerDownRight,
  EditIcon,
  Maximize2,
  Minimize2,
  Quote,
  ToolRunIcon,
  Trash2,
  X,
} from "@/icons";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";

import {
  CapabilityMentionToken,
  capabilityInitials,
  splitCapabilityMentionSegments,
} from "@/components/CliAppMentionText";
import {
  SkillReferenceToken,
  withSkillReferences,
  type InlineReferenceSegment,
} from "@/components/SkillReferenceText";
import {
  composerMentionText,
  isCapabilityMentionStart,
  type CapabilityMentionSegment,
} from "@/lib/composer-mention-text";
import { INLINE_REFERENCE_HIGHLIGHT_COLOR, InlineTokenHighlight } from "@/components/InlineTokenHighlight";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { SlashCommandText } from "@/components/SlashCommandText";
import { useTranslation } from "react-i18next";
import { commandLabel } from "../../../../packages/client-events/command-result";

import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { AttachmentCard, AttachmentTypeFace, attachmentCardActionClassName } from "@/components/AttachmentCard";
import { ComposerActionIcon, type ComposerActionState } from "@/components/thread/ComposerActionIcon";
import {
  CliAppMentionPalette,
  SkillPalette,
  SlashCommandPalette,
  skillSourceBucket,
  type MentionCandidate,
  type SkillPaletteItem,
  type SlashPaletteCommand,
  type SlashPaletteLayout,
  type SlashPalettePlacement,
} from "@/components/thread/ComposerPalette";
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
import {
  ACCEPT_ATTR,
  acceptedAttachmentKind,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  MAX_VIDEO_BYTES,
  MAX_VIDEOS_PER_MESSAGE,
  useAttachedImages,
  type AttachedImage,
  type AttachmentError,
  type RestoredReadyImage,
} from "@/hooks/useAttachedImages";
import { useClipboardAndDrop } from "@/hooks/useClipboardAndDrop";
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
  OutboundCliAppMention,
  OutboundMcpPresetMention,
  SessionMention,
  SlashCommand,
  SkillSummary,
  WebUIIngressLimits,
  WorkspaceScopePayload,
  WorkspacesPayload,
  ProjectDirectory,
  WorkspaceDirectoriesPayload,
} from "@/lib/types";
import { requestSkillsRefresh } from "@/lib/skill-events";
import {
  isRegisteredSlashCommand,
  isNamedLocalTriggerCommand,
  isSideChannelLifecycle,
  matchingSlashCommand,
  slashCommandLifecycle,
} from "@/lib/slash-command";
import {
  hasDraggedSession,
  readDraggedSession,
} from "@/lib/session-drag";
import { formatQuotedUserMessage } from "@/lib/user-message-quote";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import { quoteItems, quoteText, type ComposerDraft, type ComposerDraftStore, type DraftQuote, type DraftQuotes } from "@/lib/composer-draft";
import { ComposerQuotes } from "./ComposerQuotes";
import { attachmentCaption, boundAnchors, replaceRange, splitRanges, type AnchoredDraft } from "@/lib/inline-attachments";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import {
  queuedImagesToSendImages,
  queuedUploadBytes,
  readyImagesToQueuedImages,
  useQueuedPrompt,
  type QueuedPromptContent,
} from "@/components/thread/useQueuedPrompt";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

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
  compactWhenIdle?: boolean;
  /** Force the narrow single-row thread layout inside narrow side sheets. */
  narrow?: boolean;
  isStreaming?: boolean;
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
  slashCommands?: SlashCommand[];
  onMentionSearch?: () => void;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  sessions?: readonly ChatSummary[];
  skills?: SkillSummary[];
  onStop?: () => void;
  onCancelSend?: () => void;
  stopPending?: boolean;
  stopHint?: string;
  userShellEnabled?: boolean;
  surfaceRef?: Ref<HTMLDivElement>;
  onTranscribeAudio?: (dataUrl: string, options?: { durationMs?: number }) => Promise<string>;
  onInspectAttachment?: (path: string) => Promise<LocalAttachment>;
  /** Sustained objective for this chat (WebSocket ``goal_state``). */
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

const SLASH_PALETTE_GAP_PX = 8;
const SLASH_PALETTE_MAX_HEIGHT_PX = 288;
const SLASH_PALETTE_MIN_HEIGHT_PX = 144;
const SLASH_RECENTS_STORAGE_KEY = "nanobot.webui.slashCommandRecents";
const SLASH_RECENTS_LIMIT = 5;
const COMPACT_CONTROLS_WIDTH_PX = 512;
const NARROW_USAGE_META_WIDTH_PX = 360;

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

interface CliAppMentionQuery {
  query: string;
  start: number;
  end: number;
}

function mentionInsertion(draft: AnchoredDraft, name: string, start: number, end: number) {
  const { value } = draft;
  const from = Math.min(Math.max(start, 0), value.length);
  const to = Math.min(Math.max(end, from), value.length);
  const leadingSpace = isCapabilityMentionStart(value, from) ? "" : " ";
  const trailingSpace = /\s/.test(value.charAt(to)) ? "" : " ";
  const tokenStart = from + leadingSpace.length;
  return {
    ...replaceRange(draft, { start: from, end: to }, `${leadingSpace}@${name}${trailingSpace}`),
    tokenStart, tokenEnd: tokenStart + name.length + 1,
  };
}

function sessionMentionOptions(sessions: readonly ChatSummary[]): SessionMention[] {
  return sessions.flatMap((session) => {
    if (!session.handle) return [];
    return [{
      id: session.handle.id,
      name: session.handle.name,
      session_key: session.key,
      title: session.title?.trim() || session.preview.trim(),
    }];
  });
}

function skillMatchRank(skill: SkillSummary, query: string): number | null {
  if (!query) return 0;
  const name = skill.name.toLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (skill.description.toLowerCase().includes(query)) return 3;
  return null;
}

function skillSourceOrder(source: string): number {
  const bucket = skillSourceBucket(source);
  if (bucket === "workspace") return 0;
  if (bucket === "builtin") return 1;
  return 2;
}

function slashCommandMatchRank(
  command: SlashCommand,
  title: string,
  description: string,
  query: string,
): number | null {
  if (!query) return 0;
  const name = command.command.replace(/^\//, "").toLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (title.toLowerCase().includes(query) || command.title.toLowerCase().includes(query)) return 3;
  const haystack = [command.command, command.description, command.argHint ?? "", description]
    .join(" ")
    .toLowerCase();
  return haystack.includes(query) ? 4 : null;
}

function readSlashRecents(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SLASH_RECENTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string").slice(0, SLASH_RECENTS_LIMIT)
      : [];
  } catch {
    return [];
  }
}

function storeSlashRecents(commands: string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      SLASH_RECENTS_STORAGE_KEY,
      JSON.stringify(commands.slice(0, SLASH_RECENTS_LIMIT)),
    );
  } catch {
    // localStorage may be unavailable in private contexts; command insertion still works.
  }
}

function queuedPromptLabel(prompt: QueuedPromptContent): string {
  const text = prompt.text.trim();
  if (text) return text;
  return prompt.images?.map((img) => img.name).filter(Boolean).join(", ") || "File attachment";
}

function visualViewportBounds(): { top: number; bottom: number; height: number } {
  const viewport = window.visualViewport;
  if (!viewport) {
    return { top: 0, bottom: window.innerHeight, height: window.innerHeight };
  }
  const top = Math.max(0, viewport.offsetTop);
  const height = Math.max(0, viewport.height);
  return { top, bottom: top + height, height };
}

function getVisibleBounds(el: HTMLElement): { top: number; bottom: number } {
  // The app already follows the visual viewport on touch browsers. Measure
  // its frame in the same coordinates as the composer, not WebKit's pan offset.
  // During pinch zoom the app stops fitting, so use the zoomed viewport again.
  const fittedRoot = window.visualViewport?.scale === 1
    ? el.closest("#root.visual-viewport")
    : null;
  const viewport = fittedRoot?.getBoundingClientRect() ?? visualViewportBounds();
  let top = viewport.top;
  let bottom = viewport.bottom;
  let parent = el.parentElement;

  while (parent) {
    const style = window.getComputedStyle(parent);
    if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
      const rect = parent.getBoundingClientRect();
      top = Math.max(top, rect.top);
      bottom = Math.min(bottom, rect.bottom);
    }
    parent = parent.parentElement;
  }

  return { top, bottom };
}

function cliAppMentionPayload(app: CliAppInfo): OutboundCliAppMention {
  return {
    name: app.name,
    display_name: app.display_name,
    category: app.category,
    entry_point: app.entry_point,
    logo_url: app.logo_url ?? null,
    brand_color: app.brand_color ?? null,
  };
}

function mcpPresetMentionPayload(preset: McpPresetInfo): OutboundMcpPresetMention {
  return {
    name: preset.name,
    display_name: preset.display_name,
    category: preset.category,
    transport: preset.transport,
    status: preset.status,
    configured: preset.configured,
    logo_url: preset.logo_url ?? null,
    brand_color: preset.brand_color ?? null,
  };
}

function autosizeTextarea(input: HTMLTextAreaElement) {
  const container = input.parentElement!;
  const previousMinHeight = container.style.minHeight;
  const scrollTop = input.scrollTop;
  // Measuring the one-row textarea must not expand the sibling transcript and
  // clamp its native scroll offset, even temporarily before paint.
  container.style.minHeight = `${container.getBoundingClientRect().height}px`;
  try {
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
    input.scrollTop = scrollTop;
  } finally {
    container.style.minHeight = previousMinHeight;
  }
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
  compactWhenIdle = false,
  narrow = false,
  isStreaming = false,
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
  slashCommands = [],
  onMentionSearch,
  cliApps = [],
  mcpPresets = [],
  sessions = [],
  skills = [],
  onStop,
  onCancelSend,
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
  const [composerFocused, setComposerFocused] = useState(false);
  const [compactPlaceholder, setCompactPlaceholder] = useState(false);
  const blurFrame = useRef<number | null>(null);
  const [boundSessionMentions, setBoundSessionMentions] = useState<SessionMention[]>(
    initialDraft?.sessionMentions ?? [],
  );
  const [sessionDragPreview, setSessionDragPreview] = useState<{
    mention: SessionMention;
    start: number;
    end: number;
  } | null>(null);
  const [sendPending, setSendPending] = useState(false);
  const [modelSwitchPending, setModelSwitchPending] = useState(false);
  const [pathInspection, setPathInspection] = useState<{
    generation: number; scope: string; range: PastedPathRange; attachment?: LocalAttachment;
  } | null>(null);
  const pathCheckGeneration = useRef(0);
  const pathCheckScope = useRef("");
  const scopeIdentity = `${workspaceScope?.project_path ?? ""}:${workspaceScope?.access_mode ?? ""}`;
  pathCheckScope.current = scopeIdentity;
  useEffect(() => () => { pathCheckGeneration.current += 1; }, []);
  const [modelSetupAttempt, setModelSetupAttempt] = useState(0);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  const [workspaceErrorAttempt, setWorkspaceErrorAttempt] = useState(0);
  const connectionOfflineRef = useRef(connectionOffline);
  connectionOfflineRef.current = connectionOffline;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaId = useId();
  const paletteId = useId();
  const [draftExpanded, setDraftExpanded] = useState(false);
  const [draftOverflows, setDraftOverflows] = useState(false);
  const focusTextarea = useCallback(() => {
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);
  const showToast = useToast();
  const beginError = useToastAttempt(`${draftKey}:${scopeIdentity}`);
  const beginPresetError = useToastAttempt(onInspectImagePreset);
  const reportError = useCallback((message: string, detail?: string) => {
    beginError().show?.({
      message,
      ...(detail ? { detail } : {}),
      tone: "error",
      dedupeKey: detail ? `${message}:${detail}` : message,
      action: { label: t("message.editMessage"), run: focusTextarea },
    });
  }, [beginError, focusTextarea, t]);
  const isUserShell = userShellEnabled && value.trimStart().startsWith("!");
  const requiresModelSetup = modelNeedsSetup && !isUserShell;
  const offlineBlocked = blockSendWhileOffline && connectionOffline && !isUserShell;
  useEffect(() => setModelSetupAttempt(0), [draftKey, requiresModelSetup]);
  const showModelSetupHint = requiresModelSetup && modelSetupAttempt > 0;
  const beginSetupPrompt = useToastAttempt(
    requiresModelSetup ? `${draftKey}:${Boolean(onModelBadgeClick)}` : "model-ready",
  );
  const beginOfflinePrompt = useToastAttempt(offlineBlocked ? draftKey : "gateway-online");
  const promptModelSetup = useCallback(() => {
    setModelSetupAttempt((attempt) => attempt + 1);
    beginSetupPrompt().show?.({
      message: t("thread.composer.setupBeforeSending"),
      tone: "error",
      dedupeKey: "composer-model-setup",
      action: onModelBadgeClick
        ? { label: t("thread.composer.reauthSettings"), run: onModelBadgeClick }
        : undefined,
    });
  }, [beginSetupPrompt, onModelBadgeClick, t]);
  const promptOfflineSend = useCallback(() => {
    beginOfflinePrompt().show?.({
      message: t("thread.composer.offlineBeforeSending"),
      tone: "error",
      dedupeKey: "composer-offline-send",
    });
  }, [beginOfflinePrompt, t]);
  const maxAttachments = ingressLimits?.attachments.max_count
    ?? MAX_ATTACHMENTS_PER_MESSAGE;
  const maxFileBytes = ingressLimits?.attachments.max_file_bytes ?? MAX_ATTACHMENT_BYTES;
  const maxTextBytes = ingressLimits?.message.max_text_bytes ?? 64 * 1024;

  const formatRejection = useCallback(
    (reason: Exclude<AttachmentError, "too_large">): string => {
      const key = `thread.composer.imageRejected.${reason}`;
      const fallback = reason === "too_many_videos"
        ? "Max 1 video per message"
        : reason === "too_many_attachments"
        ? `Max ${maxAttachments} attachments per message`
        : reason === "empty_file"
          ? "Empty files cannot be attached"
          : reason === "total_too_large"
            ? "The attachments exceed the total size limit. Remove some or use smaller files."
            : "Unsupported file type";
      return t(key, { max: maxAttachments, defaultValue: fallback });
    },
    [maxAttachments, t],
  );

  const formatUploadTooLarge = useCallback(
    (size: number, maximum: number) => t("thread.composer.imageRejected.too_large", {
      size: formatBytes(size), max: formatBytes(maximum),
    }),
    [t],
  );

  const textTooLargeMessage = useCallback(
    () => t("thread.composer.textTooLarge", {
      max: formatBytes(maxTextBytes),
      defaultValue: `Message text is too large (max ${formatBytes(maxTextBytes)})`,
    }),
    [maxTextBytes, t],
  );

  const queuedPromptError = useCallback((prompt: QueuedPromptContent): string | null => {
    const caption = attachmentCaption(prompt.text, prompt.anchors, prompt.images).trim();
    if (utf8Bytes(formatQuotedUserMessage(caption, quoteText(prompt.quotedContext ?? null))) > maxTextBytes) {
      return textTooLargeMessage();
    }
    const attachments = prompt.images ?? [];
    const videos = attachments.filter((item) => item.kind === "video").length;
    if (videos > MAX_VIDEOS_PER_MESSAGE) return formatRejection("too_many_videos");
    if (attachments.length - videos > maxAttachments) return formatRejection("too_many_attachments");
    const oversized = attachments.find((item) => queuedUploadBytes(item) > (item.kind === "video" ? MAX_VIDEO_BYTES : maxFileBytes));
    if (oversized) {
      return formatUploadTooLarge(queuedUploadBytes(oversized), oversized.kind === "video" ? MAX_VIDEO_BYTES : maxFileBytes);
    }
    const total = attachments.reduce((sum, item) => sum + (item.kind === "video" ? 0 : queuedUploadBytes(item)), 0);
    if (total > (ingressLimits?.attachments.max_total_bytes ?? MAX_TOTAL_ATTACHMENT_BYTES)) {
      return formatRejection("total_too_large");
    }
    return null;
  }, [formatRejection, formatUploadTooLarge, ingressLimits, maxAttachments, maxFileBytes, maxTextBytes, textTooLargeMessage]);

  const validatePrompt = useCallback((prompt: QueuedPromptContent): boolean => {
    if (modelNeedsSetup && !(userShellEnabled && prompt.text.trimStart().startsWith("!"))) {
      promptModelSetup();
      return false;
    }
    if (imageInputBlocked && prompt.images?.some(({ kind }) => kind === "image")) {
      beginPresetError().show?.({
        dedupeKey: "composer-image-preset",
        message: t("errors.modelRequestFailed.imageInputTitle"),
        tone: "error",
        action: onInspectImagePreset
          ? { label: t("settings.models.viewPreset"), run: onInspectImagePreset }
          : undefined,
      });
      return false;
    }
    const error = queuedPromptError(prompt);
    if (error) reportError(error);
    return error === null;
  }, [imageInputBlocked, modelNeedsSetup, onInspectImagePreset, promptModelSetup, queuedPromptError, reportError, beginPresetError, t, userShellEnabled]);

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
  const interactionDisabled = !!disabled || sendPending || queueSnapshot.sending;
  const sendDisabled = interactionDisabled || modelSwitchPending || stopPending;
  useEffect(() => {
    if (queueSnapshot.error) reportError(queueSnapshot.error);
  }, [queueSnapshot.error, reportError]);
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(0);
  const [cliAppMenuDismissed, setCliAppMenuDismissed] = useState(false);
  const [selectedCliAppIndex, setSelectedCliAppIndex] = useState(0);
  const [cursorPosition, setCursorPosition] = useState(0);
  const [recentSlashCommands, setRecentSlashCommands] = useState<string[]>(() => readSlashRecents());
  const hasTouchPrimaryPointer = useMediaQuery("(hover: none) and (pointer: coarse)");
  // Coarser than hasTouchPrimaryPointer on purpose: tablets with a physical
  // keyboard still get the newline-on-Enter behavior.
  const hasCoarsePointer = useMediaQuery("(pointer: coarse)");
  const viewportMobileControls = useMediaQuery("(max-width: 639px)");
  const mobileWorkspaceControls = narrow || viewportMobileControls;
  const isHero = variant === "hero";
  const mobileInlineThread = mobileWorkspaceControls && !isHero;
  const { readingTextSize, customReadingTextSize } = useLocalPreferences();
  const placeholderMeasureRef = useRef<HTMLSpanElement>(null);
  const mentionOverlayRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [compactControls, setCompactControls] = useState(false);
  const [narrowUsageControls, setNarrowUsageControls] = useState(false);
  const nativeDraftSizing = globalThis.CSS?.supports?.("field-sizing", "content") ?? false;

  const measureDraft = useCallback(() => {
    const input = textareaRef.current;
    if (!input) return;
    if (!nativeDraftSizing) autosizeTextarea(input);
    if (expandable) setDraftOverflows(input.scrollHeight > input.clientHeight);
    if (mentionOverlayRef.current) mentionOverlayRef.current.scrollTop = input.scrollTop;
  }, [expandable, nativeDraftSizing]);

  useLayoutEffect(() => {
    const form = formRef.current;
    const input = textareaRef.current;
    if (!form || !input) return;
    let previousWidth = 0;
    const update = () => {
      const width = form.clientWidth || form.getBoundingClientRect().width;
      if (width <= 0) return;
      if (width !== previousWidth) {
        previousWidth = width;
        setCompactControls(width <= COMPACT_CONTROLS_WIDTH_PX);
        setNarrowUsageControls(width <= NARROW_USAGE_META_WIDTH_PX);
        measureDraft();
      } else if (expandable) {
        setDraftOverflows(input.scrollHeight > input.clientHeight);
      }
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(form);
    if (expandable) observer?.observe(input);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [expandable, measureDraft]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());
  const previousPendingQueueKeyRef = useRef(pendingQueueKey);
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

  const resolvedPlaceholder = placeholder ?? t("thread.composer.placeholder");
  const showCompactPlaceholder = placeholder === undefined && compactPlaceholder;
  const displayedPlaceholder = showCompactPlaceholder ? t("thread.composer.placeholderCompact") : resolvedPlaceholder;

  useLayoutEffect(() => {
    const input = textareaRef.current;
    const text = placeholderMeasureRef.current;
    if (!input || !text || placeholder !== undefined) return;
    const measure = () => {
      const style = getComputedStyle(input);
      const available = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      if (available > 0) setCompactPlaceholder(text.getBoundingClientRect().width > available);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(input);
    observer?.observe(text);
    window.addEventListener("resize", measure);
    let active = true;
    void document.fonts?.ready.then(() => { if (active) measure(); });
    return () => {
      active = false;
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [placeholder, resolvedPlaceholder, compactControls, readingTextSize, customReadingTextSize]);

  const motionAllowed = useMotionAllowed();
  const { images, enqueue, addLocal, remove, clear, restoreReadyImages, encoding: encodingFiles, full } =
    useAttachedImages({ ingressLimits });
  const inspectingPath = pathInspection !== null;
  const restoredDraftAttachments = useRef(false);
  const [draftAttachmentsReady, setDraftAttachmentsReady] = useState(!initialDraft?.attachments.length);
  useLayoutEffect(() => {
    if (restoredDraftAttachments.current) return;
    restoredDraftAttachments.current = true;
    for (const attachment of initialDraft?.attachments ?? []) {
      if (attachment instanceof File) enqueue([attachment], { restoringDraft: true });
      else addLocal(attachment, { restoringDraft: true });
    }
    setDraftAttachmentsReady(true);
  }, [enqueue, addLocal, initialDraft]);

  const addFiles = useCallback(
    (files: File[]) => {
      if (interactionDisabled || files.length === 0) return;
      const { rejected } = enqueue(files);
      if (rejected.length > 0) {
        const { reason, file } = rejected[0];
        const baseMessage = reason === "too_large"
          ? formatUploadTooLarge(file.size, acceptedAttachmentKind(file) === "video" ? MAX_VIDEO_BYTES : maxFileBytes)
          : formatRejection(reason);
        const fileName = file.name.trim();
        const extra = rejected.length > 1
          ? `(${t("message.agentActivity.moreFiles", { count: rejected.length - 1 })})`
          : "";
        const detail = [fileName, extra].filter(Boolean).join(" ") || undefined;
        reportError(baseMessage, detail);
      }
    },
    [enqueue, formatRejection, formatUploadTooLarge, interactionDisabled, maxFileBytes, reportError, t],
  );

  const {
    isDragging,
    onPaste: onAttachmentPaste,
    onDragEnter,
    onDragOver,
    onDragLeave,
    onDrop,
  } = useClipboardAndDrop(addFiles, { disabled: interactionDisabled });

  useEffect(() => {
    if ((!autoFocus && !onNavigationFocus) || compactWhenIdle || interactionDisabled || hasTouchPrimaryPointer || (workspaceError && showProjectPicker)) {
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
  }, [autoFocus, compactWhenIdle, hasTouchPrimaryPointer, interactionDisabled, onNavigationFocus, showProjectPicker, workspaceError]);

  useEffect(() => () => {
    if (blurFrame.current !== null) cancelAnimationFrame(blurFrame.current);
  }, []);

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

  const slashQuery = useMemo(() => {
    if (interactionDisabled || slashMenuDismissed || !value.startsWith("/")) return null;
    const commandToken = value.slice(1);
    if (/\s/.test(commandToken)) return null;
    return commandToken.toLowerCase();
  }, [interactionDisabled, slashMenuDismissed, value]);

  const skillQuery = useMemo(() => {
    if (interactionDisabled || isUserShell || slashMenuDismissed) return null;
    const caret = Math.min(Math.max(cursorPosition, 0), value.length);
    const beforeCaret = value.slice(0, caret);
    const match = /\$([A-Za-z0-9_-]*)$/i.exec(beforeCaret);
    if (!match) return null;
    return {
      end: caret,
      start: match.index,
      text: match[1].toLowerCase(),
    };
  }, [cursorPosition, interactionDisabled, isUserShell, slashMenuDismissed, value]);

  const skillMenuActive = skillQuery !== null;
  useEffect(() => {
    // Also refresh an empty menu: skills may have been installed by the agent.
    if (skillMenuActive) requestSkillsRefresh();
  }, [skillMenuActive]);

  const visibleSlashCommands = useMemo(() => {
    if (!(isStreaming && onStop)) return slashCommands;
    const stopCommand = slashCommands.find((command) => command.command === "/stop");
    if (!stopCommand) return slashCommands;
    return [
      stopCommand,
      ...slashCommands.filter((command) => command.command !== "/stop"),
    ];
  }, [isStreaming, onStop, slashCommands]);

  const filteredSkills = useMemo<SkillPaletteItem[]>(() => {
    if (skillQuery === null) return [];
    const query = skillQuery.text;
    return skills
      .filter((skill) => skill.enabled !== false && skill.available)
      .flatMap((skill) => {
        const matchRank = skillMatchRank(skill, query);
        return matchRank === null
          ? []
          : [{
              command: `$${skill.name}`,
              matchRank,
              skill,
            }];
      })
      .sort((a, b) => {
        if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
        if (query !== "") return 0;
        const aRecent = recentSlashCommands.indexOf(a.command);
        const bRecent = recentSlashCommands.indexOf(b.command);
        if (aRecent !== -1 || bRecent !== -1) {
          if (aRecent === -1) return 1;
          if (bRecent === -1) return -1;
          return aRecent - bRecent;
        }
        return skillSourceOrder(a.skill.source) - skillSourceOrder(b.skill.source);
      })
      .map(({ command, skill }) => ({
        name: skill.name,
        command,
        description: skill.description || skill.name,
        source: skill.source,
        recent: recentSlashCommands.includes(command),
      }));
  }, [recentSlashCommands, skills, skillQuery]);

  const filteredSlashCommands = useMemo<SlashPaletteCommand[]>(() => {
    if (skillQuery !== null || slashQuery === null) return [];
    return visibleSlashCommands
      .flatMap((command) => {
        if (
          slashQuery === ""
          && (
            command.command === "/restart"
            || (command.command === "/stop" && !(isStreaming && onStop))
          )
        ) {
          return [];
        }
        const title = commandLabel(command.command, "title", locale) ?? command.title;
        const description = commandLabel(command.command, "description", locale) ?? command.description;
        const matchRank = slashCommandMatchRank(command, title, description, slashQuery);
        if (matchRank === null) return [];
        let detail = description;
        let badge: string | undefined;
        if (command.command === "/model" && modelLabel) {
          detail = modelLabel;
          badge = t("thread.composer.slash.badges.current");
        } else if (command.command === "/goal") {
          detail = goalState?.active
            ? t("thread.composer.slash.details.goalActive")
            : t("thread.composer.slash.details.goalReady");
        } else if (command.command === "/stop" && isStreaming) {
          detail = t("thread.composer.slash.details.stopRunning");
        }
        return [{
          matchRank,
          item: {
            ...command,
            title,
            description,
            detail,
            badge,
            recent: recentSlashCommands.includes(command.command),
          },
        }];
      })
      .sort((a, b) => {
        if (isStreaming) {
          if (a.item.command === "/stop") return -1;
          if (b.item.command === "/stop") return 1;
        }
        if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
        if (slashQuery !== "") return 0;
        const aRecent = recentSlashCommands.indexOf(a.item.command);
        const bRecent = recentSlashCommands.indexOf(b.item.command);
        if (aRecent !== -1 || bRecent !== -1) {
          if (aRecent === -1) return 1;
          if (bRecent === -1) return -1;
          return aRecent - bRecent;
        }
        return 0;
      })
      .map(({ item }) => item);
  }, [goalState?.active, isStreaming, locale, modelLabel, onStop, recentSlashCommands, skillQuery, slashQuery, t, visibleSlashCommands]);

  const showSkillMenu = filteredSkills.length > 0;
  const showSlashMenu = !showSkillMenu && filteredSlashCommands.length > 0;
  const cliAppMention = useMemo<CliAppMentionQuery | null>(() => {
    if (interactionDisabled || isUserShell || cliAppMenuDismissed) return null;
    const caret = Math.min(Math.max(cursorPosition, 0), value.length);
    const beforeCaret = value.slice(0, caret);
    const match = /@([\p{L}\p{N}_-]*)$/iu.exec(beforeCaret);
    if (!match || !isCapabilityMentionStart(value, match.index)) return null;
    const query = match[1].toLowerCase();
    return {
      query,
      start: match.index,
      end: caret,
    };
  }, [cliAppMenuDismissed, cursorPosition, interactionDisabled, isUserShell, value]);

  const mentionSearchActive = cliAppMention !== null;
  useEffect(() => {
    if (mentionSearchActive) onMentionSearch?.();
  }, [mentionSearchActive, onMentionSearch]);

  const availableSessionMentions = useMemo(
    () => sessionMentionOptions(sessions),
    [sessions],
  );
  const sessionMentionCatalog = useMemo(
    () => [...availableSessionMentions, ...boundSessionMentions],
    [availableSessionMentions, boundSessionMentions],
  );
  const anchored = useMemo(() => anchors.length ? boundAnchors(value, anchors, readyImagesToQueuedImages(images)) : [], [value, anchors, images]);
  const mentionSegments = useMemo<CapabilityMentionSegment[]>(
    () => isUserShell ? [{ kind: "text", text: value }]
      : splitRanges(value, anchored).flatMap<CapabilityMentionSegment>(({ text, ref }) => ref
        ? [{ kind: "attachment", text }]
        : splitCapabilityMentionSegments(text, cliApps, mcpPresets, sessionMentionCatalog)),
    [anchored, cliApps, isUserShell, mcpPresets, sessionMentionCatalog, value],
  );
  const editMentionInput = useCallback((edit: ComposerInputEdit, fromHistory = false) => {
    // Undo restores references, not files that were explicitly removed from the tray.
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
    resetKey: pendingQueueKey,
  });
  const hasComposerContent = mentionInput.value.trim().length > 0 || readyImages.length > 0;
  const canSend =
    !sendDisabled
    && !requiresModelSetup
    && !offlineBlocked
    && !encodingFiles
    && !hasErrors
    && hasComposerContent;
  const canQueueGuidance =
    isStreaming
    && !isUserShell
    && !sendDisabled
    && !modelNeedsSetup
    && !encodingFiles
    && !hasErrors
    && hasComposerContent
    // Without command metadata, let the gateway classify slash input immediately.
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
      // Attachment recognition is optional; the pasted text is already in the draft.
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
    // Let the native IME commit before replacing the path with a reference.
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
  const activeSessionMentions = useMemo(() => {
    const seen = new Set<string>();
    return mentionSegments.flatMap((segment) => {
      if (segment.kind !== "session" || seen.has(segment.mention.session_key)) return [];
      seen.add(segment.mention.session_key);
      return [segment.mention];
    });
  }, [mentionSegments]);
  useLayoutEffect(() => {
    // Pin resolved identities so a catalog refresh cannot retarget an existing reference.
    if (activeSessionMentions.length !== boundSessionMentions.length
      || activeSessionMentions.some((mention, index) => mention !== boundSessionMentions[index])) {
      setBoundSessionMentions(activeSessionMentions);
    }
  }, [activeSessionMentions, boundSessionMentions]);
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
  const insertableSessionMentions = useMemo(() => availableSessionMentions.filter((mention) => {
    const bound = activeSessionMentions.find(
      (active) => active.name.toLowerCase() === mention.name.toLowerCase(),
    );
    return !bound || bound.session_key === mention.session_key;
  }), [activeSessionMentions, availableSessionMentions]);
  const filteredMentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!cliAppMention) return [];
    const sessionCandidates: MentionCandidate[] = insertableSessionMentions
      .filter((mention) => [
        mention.name,
        mention.title,
      ].join(" ").toLowerCase().includes(cliAppMention.query))
      .map((mention) => ({
        kind: "session",
        name: mention.name,
        displayName: mention.title || mention.name,
        mention,
      }));
    const sessionNames = new Set(
      sessionMentionCatalog.map((mention) => mention.name.toLowerCase()),
    );
    const cliCandidates: MentionCandidate[] = cliApps
      .filter((app) => app.installed)
      .filter((app) => !sessionNames.has(app.name.toLowerCase()))
      .filter((app) => {
        const haystack = [
          app.name,
          app.display_name,
          app.category,
          app.description,
          app.entry_point,
        ].join(" ").toLowerCase();
        return haystack.includes(cliAppMention.query);
      })
      .map((app) => ({
        kind: "cli",
        name: app.name,
        displayName: app.display_name,
        brandColor: app.brand_color ?? null,
        logoUrl: app.logo_url ?? null,
        initials: capabilityInitials(app),
      }));
    const mcpCandidates: MentionCandidate[] = mcpPresets
      .filter((preset) => preset.installed && preset.configured)
      .filter((preset) => !sessionNames.has(preset.name.toLowerCase()))
      .filter((preset) => {
        const haystack = [
          preset.name,
          preset.display_name,
          preset.category,
          preset.description,
          preset.transport,
        ].join(" ").toLowerCase();
        return haystack.includes(cliAppMention.query);
      })
      .map((preset) => ({
        kind: "mcp",
        name: preset.name,
        displayName: preset.display_name,
        brandColor: preset.brand_color ?? null,
        logoUrl: preset.logo_url ?? null,
        initials: capabilityInitials(preset),
      }));
    const groups = [
      { candidates: sessionCandidates, reserved: 4 },
      { candidates: cliCandidates, reserved: 2 },
      { candidates: mcpCandidates, reserved: 2 },
    ];
    let remaining = 8;
    const counts = groups.map(({ candidates, reserved }) => {
      const count = Math.min(candidates.length, reserved);
      remaining -= count;
      return count;
    });
    for (const index of [0, 1, 2]) {
      const extra = Math.min(remaining, groups[index].candidates.length - counts[index]);
      counts[index] += extra;
      remaining -= extra;
    }
    return groups.flatMap(({ candidates }, index) => candidates.slice(0, counts[index]));
  }, [cliAppMention, cliApps, insertableSessionMentions, mcpPresets, sessionMentionCatalog]);

  const showCliAppMenu = filteredMentionCandidates.length > 0;
  const showAnyPalette = showSlashMenu || showSkillMenu || showCliAppMenu;
  const inlineSegments = useMemo(
    () => isUserShell ? displayMentionSegments : withSkillReferences(displayMentionSegments),
    [displayMentionSegments, isUserShell],
  );
  const slashCommand = matchingSlashCommand(sessionDragInsertion?.value ?? draftText, slashCommands);
  const hasInlineDecorations = isUserShell || slashCommand !== null || inlineSegments.some((segment) => segment.kind !== "text");
  const activeCliMentionApps = useMemo(() => {
    const seen = new Set<string>();
    return mentionSegments.flatMap((segment) => {
      if (segment.kind !== "cli" || seen.has(segment.app.name)) return [];
      seen.add(segment.app.name);
      return [segment.app];
    });
  }, [mentionSegments]);
  const activeMcpPresetMentions = useMemo(() => {
    const seen = new Set<string>();
    return mentionSegments.flatMap((segment) => {
      if (segment.kind !== "mcp" || seen.has(segment.preset.name)) return [];
      seen.add(segment.preset.name);
      return [segment.preset];
    });
  }, [mentionSegments]);
  const [slashPaletteLayout, setSlashPaletteLayout] = useState<SlashPaletteLayout>({
    placement: "above",
    maxHeight: SLASH_PALETTE_MAX_HEIGHT_PX,
  });

  const activeCommandCount = showSkillMenu ? filteredSkills.length : filteredSlashCommands.length;
  const activeCommandIndex = activeCommandCount > 0
    ? Math.min(Math.max(selectedCommandIndex, 0), activeCommandCount - 1)
    : 0;
  const activeCliAppIndex = filteredMentionCandidates.length > 0
    ? Math.min(Math.max(selectedCliAppIndex, 0), filteredMentionCandidates.length - 1)
    : 0;
  const activePaletteCount = showCliAppMenu
    ? filteredMentionCandidates.length
    : activeCommandCount;
  const activePaletteOptionIndex = showCliAppMenu ? activeCliAppIndex : activeCommandIndex;

  useEffect(() => {
    setSelectedCommandIndex(0);
  }, [skillQuery?.text, slashQuery]);

  useEffect(() => {
    setSelectedCliAppIndex(0);
  }, [cliAppMention?.query]);

  useEffect(() => {
    if (selectedCommandIndex >= activeCommandCount) {
      setSelectedCommandIndex(0);
    }
  }, [activeCommandCount, selectedCommandIndex]);

  useEffect(() => {
    if (selectedCliAppIndex >= filteredMentionCandidates.length) {
      setSelectedCliAppIndex(0);
    }
  }, [filteredMentionCandidates.length, selectedCliAppIndex]);

  useEffect(() => {
    if (!showAnyPalette) return;

    const dismissOnPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && formRef.current?.contains(target)) return;
      setSlashMenuDismissed(true);
      setCliAppMenuDismissed(true);
    };

    document.addEventListener("pointerdown", dismissOnPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOnPointerDown, true);
    };
  }, [showAnyPalette]);

  useLayoutEffect(() => {
    if (!showAnyPalette) return;

    const updateLayout = () => {
      const form = formRef.current;
      if (!form) return;
      const rect = form.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const bounds = getVisibleBounds(form);
      const spaceAbove = Math.max(0, rect.top - bounds.top - SLASH_PALETTE_GAP_PX);
      const spaceBelow = Math.max(0, bounds.bottom - rect.bottom - SLASH_PALETTE_GAP_PX);
      // A landscape keyboard can leave less height than one input and option.
      // Use the available width instead of clipping an absolute menu in the
      // short viewport's scrollable composer footer.
      const beside = rect.width >= 640
        && !!form.closest("#root.short-visual-viewport");
      const placement: SlashPalettePlacement =
        beside ? "beside" : spaceAbove >= SLASH_PALETTE_MIN_HEIGHT_PX || spaceAbove >= spaceBelow
          ? "above"
          : "below";
      const available = beside
        ? Math.max(0, bounds.bottom - bounds.top)
        : placement === "above" ? spaceAbove : spaceBelow;
      const maxHeight = Math.min(SLASH_PALETTE_MAX_HEIGHT_PX, available);

      setSlashPaletteLayout((current) =>
        current.placement === placement && current.maxHeight === maxHeight
          ? current
          : { placement, maxHeight },
      );
    };

    updateLayout();
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", updateLayout);
    viewport?.addEventListener("scroll", updateLayout);
    window.addEventListener("resize", updateLayout);
    document.addEventListener("scroll", updateLayout, true);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateLayout);
    if (formRef.current) observer?.observe(formRef.current);
    return () => {
      observer?.disconnect();
      viewport?.removeEventListener("resize", updateLayout);
      viewport?.removeEventListener("scroll", updateLayout);
      window.removeEventListener("resize", updateLayout);
      document.removeEventListener("scroll", updateLayout, true);
    };
  }, [filteredMentionCandidates.length, filteredSkills.length, filteredSlashCommands.length, showAnyPalette]);

  useLayoutEffect(() => {
    if (mentionInput.isComposing) return;
    if (!mentionInput.value) setDraftExpanded(false);
    measureDraft();
  }, [compactControls, draftExpanded, measureDraft, mentionInput.isComposing, mentionInput.value]);

  useEffect(() => {
    // The parent projects typography tokens in its layout effect; measure after it.
    measureDraft();
  }, [readingTextSize, customReadingTextSize, measureDraft]);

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

  // Runs before paint so switching sessions never flashes stale draft text.
  useLayoutEffect(() => {
    if (previousPendingQueueKeyRef.current === pendingQueueKey) return;
    previousPendingQueueKeyRef.current = pendingQueueKey;
    pathCheckGeneration.current += 1;
    setPathInspection(null);
    setDraft({ value: "", anchors: [] });
    setSlashMenuDismissed(false);
    setCliAppMenuDismissed(false);
    setCursorPosition(0);
    clear();
  }, [clear, pendingQueueKey]);

  const handleStop = useCallback(() => {
    pauseQueue();
    onStop?.();
  }, [onStop, pauseQueue]);

  const recordSlashRecent = useCallback((command: string) => {
    const nextRecents = [
      command,
      ...recentSlashCommands.filter((item) => item !== command),
    ].slice(0, SLASH_RECENTS_LIMIT);
    setRecentSlashCommands(nextRecents);
    storeSlashRecents(nextRecents);
  }, [recentSlashCommands]);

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

  const handleSessionDrop = useCallback((event: React.DragEvent) => {
    if (!hasDraggedSession(event.dataTransfer)) return false;
    event.preventDefault();
    const preview = sessionDragPreview;
    setSessionDragPreview(null);
    if (interactionDisabled) return true;
    const sessionKey = readDraggedSession(event.dataTransfer);
    const mention = insertableSessionMentions.find(
      (candidate) => candidate.session_key === (sessionKey ?? preview?.mention.session_key),
    );
    if (!mention) return true;
    const caret = preview?.start ?? rawSelection().start;
    insertMention(mention.name, caret, preview?.end ?? rawSelection().end);
    return true;
  }, [insertableSessionMentions, insertMention, interactionDisabled, rawSelection, sessionDragPreview]);

  const previewSessionDrop = useCallback((event: React.DragEvent) => {
    if (!hasDraggedSession(event.dataTransfer)) return false;
    if (interactionDisabled) {
      event.dataTransfer.dropEffect = "none";
      setSessionDragPreview(null);
      return true;
    }
    const sessionKey = readDraggedSession(event.dataTransfer);
    const mention = insertableSessionMentions.find(
      (candidate) => candidate.session_key === sessionKey,
    );
    if (!mention) {
      event.dataTransfer.dropEffect = "none";
      setSessionDragPreview(null);
      return true;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    const { start, end } = rawSelection();
    setSessionDragPreview((current) => (
      current?.mention.session_key === mention.session_key
      && current.start === start
      && current.end === end
        ? current
        : { mention, start, end }
    ));
    return true;
  }, [insertableSessionMentions, interactionDisabled, rawSelection]);

  useEffect(() => {
    if (!sessionDragPreview) return;
    const clearPreview = () => setSessionDragPreview(null);
    document.addEventListener("dragend", clearPreview);
    return () => document.removeEventListener("dragend", clearPreview);
  }, [sessionDragPreview]);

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
    if (!canQueueGuidance) return;
    if (pathInspection) {
      pathCheckGeneration.current += 1;
      setPathInspection(null);
    }
    if (!enqueueQueuedPrompt(collectGuidancePrompt())) return;
    clear();
    clearComposerText();
    onQuotedContextChange?.(null);
  }, [canQueueGuidance, clear, clearComposerText, collectGuidancePrompt, onQuotedContextChange, enqueueQueuedPrompt, pathInspection]);

  const removeQueuedPrompt = useCallback(() => {
    clearQueuedPrompt();
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [clearQueuedPrompt]);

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
    // Keep self-contained local previews across drafts and optimistic bubbles.
    // The client decodes these to HTTP binary; WS messages contain only refs.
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
      // A pending send can finish after this composer unmounts and a newer draft is started.
      if (draftKey && draftStore && draftStore.get(draftKey) !== submittedDraft) return;
      if (!preservesQuoteOnSlash && draftKey) draftStore?.discard(draftKey);
      if (hasTouchPrimaryPointer) textareaRef.current?.blur();
      if ((!isStreaming && !isUserShell) || finalizeActiveTurn) clearQueuedPrompt();
      // Bubble owns the data URL copy; safe to revoke every staged blob
      // preview here without affecting the rendered message.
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
        : isStreaming ? { ...options, continueActiveTurn: true } : options,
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
    // WebKit can clear isComposing before dispatching the IME's confirmation Enter.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || mentionInput.isComposing) return;
    mentionInput.onKeyDown(e);
    if (e.defaultPrevented) return;
    if (showAnyPalette) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const count = showCliAppMenu ? filteredMentionCandidates.length : activeCommandCount;
        if (count === 0) return;
        const setIndex = showCliAppMenu ? setSelectedCliAppIndex : setSelectedCommandIndex;
        const delta = e.key === "ArrowDown" ? 1 : -1;
        setIndex((idx) => {
          const clamped = Math.min(Math.max(idx, 0), count - 1);
          return (clamped + delta + count) % count;
        });
        return;
      }
      if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (showCliAppMenu) {
          const candidate = filteredMentionCandidates[activeCliAppIndex];
          if (candidate) chooseMentionCandidate(candidate);
        } else if (showSkillMenu) {
          const skill = filteredSkills[activeCommandIndex];
          if (skill) chooseSkill(skill);
        } else {
          const command = filteredSlashCommands[activeCommandIndex];
          if (command) chooseSlashCommand(command);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (showCliAppMenu) setCliAppMenuDismissed(true);
        else setSlashMenuDismissed(true);
        return;
      }
    }
    // Touch keyboards: a plain Enter inserts a newline; sending stays on the
    // send button. The select-on-Enter menu branches above take precedence.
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
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canQueueGuidance) {
        if (!e.repeat) queueGuidancePrompt();
        return;
      }
      // Empty Enter explicitly sends the visible pending message, including restored drafts.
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

  const onFilePick: React.ChangeEventHandler<HTMLInputElement> = (e) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    addFiles(files);
  };

  const removeChip = useCallback(
    (id: string) => {
      const path = images.find(image => image.id === id)?.local?.path;
      const removed = anchored.filter(ref => ref.path === path);
      if (removed.length) {
        const next = removed.reduceRight((current, ref) => replaceRange(current, ref, ""), draft);
        replaceMentionInput({ ...next, cursor: removed[0].start }, { preserveFocus: true });
      }
      const { nextFocusId } = remove(id);
      requestAnimationFrame(() => {
        const el = nextFocusId ? chipRefs.current.get(nextFocusId) : null;
        if (el) {
          el.focus();
        } else {
          textareaRef.current?.focus();
        }
      });
    },
    [anchored, draft, images, remove, replaceMentionInput],
  );

  const onChipKey = useCallback(
    (id: string) => (e: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (
        e.key === "Delete" ||
        e.key === "Backspace" ||
        e.key === "Enter" ||
        e.key === " "
      ) {
        e.preventDefault();
        removeChip(id);
      }
    },
    [removeChip],
  );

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
  // Touch users need an explicit send action; keep Stop while sending is unavailable.
  const showStopButton = !!onCancelSend || (isStreaming && !!onStop && !canSend);
  const stopDisabled = !onCancelSend && (interactionDisabled || stopPending);
  const actionState: ComposerActionState = showVoiceButton
    ? voiceState === "transcribing" ? "busy" : isRecording ? "recording" : "voice"
    : showStopButton ? stopPending ? "busy" : "stop" : canSend || !isStreaming ? "send" : "busy";
  const relaxedHeroInput = isHero && images.length === 0 && !isStreaming;
  const compactIdle = compactWhenIdle && !compactControls && !isHero && !composerFocused
    && value.length === 0 && images.length === 0
    && !normalizedQuotedContext && !queuedPrompt
    && !isDragging && !sessionDragPreview && !isRecording && !showProjectPicker;
  useLayoutEffect(() => {
    if (!compactWhenIdle || compactControls) return;
    const form = formRef.current;
    const primary = form?.querySelector<HTMLElement>(".thread-composer-footer-primary");
    const actions = form?.querySelector<HTMLElement>(".thread-composer-footer-actions");
    if (!form || !primary || !actions) return;
    const controls = Array.from(primary.children).filter((child) => getComputedStyle(child).display !== "none");
    // Reserve the real toolbar width, including translated model labels, while
    // the footer slides beneath the input. Neither control is remounted.
    const measure = () => {
      const gap = parseFloat(getComputedStyle(primary).columnGap) || 0;
      const width = controls.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0)
        + Math.max(0, controls.length - 1) * gap + actions.getBoundingClientRect().width;
      form.style.setProperty("--composer-compact-controls-width", `${width}px`);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    controls.forEach((control) => observer?.observe(control));
    observer?.observe(actions);
    return () => observer?.disconnect();
  }, [compactControls, compactWhenIdle, modelLabel, isRecording, workspaceScope, targetPaneControl]);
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
  const usageInMeta = mobileWorkspaceControls || narrowUsageControls;
  const usageControl = !isRecording
    ? renderContextUsage?.({ showLabel: usageInMeta, compactLabel: mobileWorkspaceControls }) : null;
  const inputTextClasses = cn(
    // The native input and its reference overlay must wrap and space text alike.
    "w-full resize-none bg-transparent text-composer [text-autospace:no-autospace]",
    mobileInlineThread
      ? "min-h-[36px] py-[7px] pl-[2.5rem] pr-[2.5rem] leading-[1.375]"
      : compactControls
        ? "min-h-[52px] px-4 pb-2 pt-3"
        : isHero
          ? cn("min-h-[78px] px-4 sm:px-5", relaxedHeroInput ? "pb-2 pt-[27px]" : "pb-1.5 pt-4")
          : "min-h-[50px] px-3.5 pb-1.5 pt-3 sm:px-4",
  );
  const paletteBeside = showAnyPalette && slashPaletteLayout.placement === "beside";
  const draftResizeLabel = t(draftExpanded ? "thread.composer.collapseDraft" : "thread.composer.expandDraft");
  const toggleDraftSize = () => {
    const input = textareaRef.current;
    if (!input) return;
    const followCaret = draftExpanded && input.selectionStart === input.value.length
      && input.scrollHeight - input.clientHeight - input.scrollTop <= 1;
    setDraftExpanded(!draftExpanded);
    input.focus({ preventScroll: true });
    if (followCaret) requestAnimationFrame(() => { input.scrollTop = input.scrollHeight; });
  };

  return (
    <form
      ref={formRef}
      data-compact-controls={compactControls ? "true" : undefined}
      data-mobile-inline-thread={mobileInlineThread ? "true" : undefined}
      data-palette-beside={paletteBeside || undefined}
      onFocusCapture={() => {
        if (!compactWhenIdle) return;
        // Portaled model controls belong to this composer too: keep its layout
        // stable while moving between the input, toolbar, and model picker.
        if (blurFrame.current !== null) cancelAnimationFrame(blurFrame.current);
      }}
      onBlurCapture={() => {
        if (!compactWhenIdle) return;
        if (blurFrame.current !== null) cancelAnimationFrame(blurFrame.current);
        blurFrame.current = requestAnimationFrame(() => {
          blurFrame.current = null;
          setComposerFocused(false);
        });
      }}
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
        compactWhenIdle && "thread-composer-collapsible-layout",
        paletteBeside && "grid grid-cols-2 items-start gap-2 p-0",
      )}
    >
      {!showCliAppMenu && showSkillMenu ? (
        <SkillPalette
          listboxId={paletteId}
          skills={filteredSkills}
          query={skillQuery?.text ?? ""}
          selectedIndex={activeCommandIndex}
          layout={slashPaletteLayout}
          isHero={isHero}
          onHover={setSelectedCommandIndex}
          onChoose={chooseSkill}
        />
      ) : !showCliAppMenu && showSlashMenu ? (
        <SlashCommandPalette
          listboxId={paletteId}
          commands={filteredSlashCommands}
          query={slashQuery ?? ""}
          selectedIndex={activeCommandIndex}
          layout={slashPaletteLayout}
          isHero={isHero}
          onHover={setSelectedCommandIndex}
          onChoose={chooseSlashCommand}
        />
      ) : null}
      {showCliAppMenu ? (
        <CliAppMentionPalette
          listboxId={paletteId}
          candidates={filteredMentionCandidates}
          query={cliAppMention?.query ?? ""}
          selectedIndex={activeCliAppIndex}
          layout={slashPaletteLayout}
          isHero={isHero}
          onHover={setSelectedCliAppIndex}
          onChoose={chooseMentionCandidate}
        />
      ) : null}
      <div
        ref={assignComposerSurfaceRef}
        data-compact={compactIdle || undefined}
        style={paletteBeside ? { maxHeight: slashPaletteLayout.maxHeight, overflowY: "auto" } : undefined}
        className={cn(
          "thread-composer-surface liquid-glass-surface group/composer relative mx-auto flex w-full flex-col overflow-visible",
          paletteBeside && "col-start-1 row-start-1",
          isHero
            ? "max-w-[var(--composer-content-width,58rem)] rounded-prominent"
            : mobileInlineThread
              ? "max-w-[var(--composer-content-width,49.5rem)] rounded-[22px]"
              : "max-w-[var(--composer-content-width,49.5rem)] rounded-panel",
          compactWhenIdle && "thread-composer-collapsible transition-colors motion-reduce:transition-none",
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
            deleteLabel={t("thread.composer.queued.delete")}
            editLabel={t("thread.composer.queued.edit")}
            onGuide={() => sendQueuedPrompt(queuedPrompt)}
            onDelete={removeQueuedPrompt}
            onEdit={() => editQueuedPrompt(queuedPrompt)}
          />
        ) : null}
        {!onCancelSend && images.length > 0 ? (
          <div
            className="flex flex-wrap items-start gap-2 px-3 pt-3"
            aria-label={t("thread.composer.attachImage")}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              {images.map((img) => (
                <motion.div
                  key={img.id}
                  layout={motionAllowed ? "position" : false}
                  initial={motionAllowed ? { opacity: 0, scale: 0.94 } : false}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={motionAllowed ? { opacity: 0, scale: 0.9 } : undefined}
                  transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
                >
                  <AttachmentChip
                    image={img}
                    labelRemove={t("thread.composer.remove")}
                    labelEncoding={t("thread.composer.encoding")}
                    normalizedHint={(orig, current) =>
                      t("thread.composer.normalizedSizeHint", {
                        orig: formatBytes(orig),
                        current: formatBytes(current),
                      })
                    }
                    formatError={(reason) => reason === "too_large"
                      ? formatUploadTooLarge(img.file.size, img.kind === "video" ? MAX_VIDEO_BYTES : maxFileBytes)
                      : formatRejection(reason)}
                    onRemove={() => removeChip(img.id)}
                    onKeyDown={onChipKey(img.id)}
                    registerRef={(el) => {
                      if (el) chipRefs.current.set(img.id, el);
                      else chipRefs.current.delete(img.id);
                    }}
                  />
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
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
            onFocus={() => {
              if (compactWhenIdle) setComposerFocused(true);
            }}
            onChange={mentionInput.onChange}
            onCompositionStart={event => {
              // Provisional IME text must not move the transcript before the user commits it.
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
            aria-activedescendant={showAnyPalette && activePaletteCount > 0 ? `${paletteId}-option-${activePaletteOptionIndex}` : undefined}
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
            {!mobileWorkspaceControls ? accessControl : null}
            {!mobileWorkspaceControls ? targetPaneControl : null}
            {recording ? (
              <VoiceRecordingMeter isHero={isHero} recording={recording} />
            ) : inspectingPath && !mobileWorkspaceControls ? (
              <span
                data-testid="composer-path-inspecting"
                role="status"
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
                        // Restoring the draft turns this same button back into a submit button.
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
      {workspaceControl || footerGoal || (mobileWorkspaceControls && (accessControl || (mobileInlineThread && modelControl))) || (usageInMeta && usageControl) ? (
        <div ref={mobileInlineThread ? selectionToolbarRef : undefined} className={cn(
          "thread-composer-meta mx-auto flex w-full min-w-0 items-center gap-x-2 pr-2 sm:pr-3",
          mobileWorkspaceControls ? "mt-0.5 flex-nowrap gap-x-1 pr-0" : "mt-1 flex-wrap gap-y-1",
          isHero ? "max-w-[58rem]" : "max-w-[49.5rem]",
          paletteBeside && "col-start-1 row-start-2",
        )}>
          <div className={cn("thread-composer-workspace-group flex min-w-0 items-center gap-1", mobileWorkspaceControls ? "flex-1" : "flex-auto max-[359px]:flex-wrap")}>
            {workspaceControl}
            {!workspaceControl && !footerGoal && mobileInlineThread ? modelControl : null}
            {footerGoal}
          </div>
          {(usageInMeta && usageControl) || (mobileWorkspaceControls && (accessControl || ((workspaceControl || footerGoal) && mobileInlineThread && modelControl))) ? (
            <div className={cn("ml-auto flex shrink-0 items-center gap-1", mobileWorkspaceControls && "h-7 max-w-[calc(100%-3rem)]")}>
              {(workspaceControl || footerGoal) && mobileInlineThread ? modelControl : null}
              {usageInMeta ? usageControl : null}
              {mobileWorkspaceControls ? accessControl : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </form>
  );
});

function QueuedPromptPreview({
  prompt,
  autoPaused,
  pausedLabel,
  disabled,
  editDisabled,
  label,
  guideLabel,
  deleteLabel,
  editLabel,
  onGuide,
  onDelete,
  onEdit,
}: {
  prompt: QueuedPromptContent;
  autoPaused: boolean;
  pausedLabel: string;
  disabled: boolean;
  editDisabled: boolean;
  label: string;
  guideLabel: string;
  deleteLabel: string;
  editLabel: string;
  onGuide: () => void;
  onDelete: () => void;
  onEdit: () => void;
}) {
  const { t } = useTranslation();
  const queuedQuotes = quoteItems(prompt.quotedContext ?? null)
    .map((item) => item.text.trim())
    .filter(Boolean);
  return (
    <div
      role="group"
      data-state="enter"
      data-auto-paused={autoPaused ? "true" : undefined}
      className={cn(
        "composer-status-strip relative z-20 mx-3 mt-3 overflow-hidden rounded-floating",
        "border bg-popover/90 p-1.5",
        autoPaused
          ? "border-dashed border-foreground/20 dark:border-white/20"
          : "border-black/[0.05] dark:border-white/[0.08]",
        "shadow-[0_10px_28px_rgba(15,23,42,0.07)] backdrop-blur-md",
        "dark:bg-popover/90 dark:shadow-[0_14px_34px_rgba(0,0,0,0.30)]",
      )}
      style={{ "--composer-strip-max-height": "224px" } as CSSProperties}
      aria-label={label}
    >
      <div className="flex min-w-0 items-center gap-1 px-1 pb-1">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-[11.5px] font-semibold text-foreground/75">{label}</span>
          {autoPaused ? (
            <span
              data-testid="queued-prompt-paused-badge"
              className="inline-flex shrink-0 items-center rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
            >
              {pausedLabel}
            </span>
          ) : null}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          className="h-7 shrink-0 rounded-full ps-2.5 pe-3 text-[11.5px] font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground dark:hover:bg-white/[0.07]"
          onClick={onGuide}
        >
          <CornerDownRight className="me-1 h-3 w-3" aria-hidden />
          {guideLabel}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled || editDisabled}
          aria-label={editLabel}
          title={editLabel}
          className="h-7 w-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          onClick={onEdit}
        >
          <EditIcon className="h-3.5 w-3.5" aria-hidden />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          aria-label={deleteLabel}
          className="h-7 w-7 shrink-0 rounded-full text-muted-foreground hover:text-destructive"
          onClick={onDelete}
        >
          <Trash2 className="h-3 w-3" aria-hidden />
        </Button>
      </div>
      <div className="max-h-40 overflow-y-auto px-2 pb-1 text-[13px]">
        <Scrollbar compact />
        {queuedQuotes.length > 0 ? (
          <div
            data-testid="queued-prompt-quote"
            aria-label={t("thread.composer.quotedContext")}
            className="mb-1.5 flex items-start gap-1.5 border-s-2 border-muted-foreground/30 ps-2 text-xs text-muted-foreground"
          >
            <Quote className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 line-clamp-2 whitespace-pre-wrap break-words">
              {queuedQuotes.length === 1
                ? queuedQuotes[0]
                : `${t("message.quoteCount", { count: queuedQuotes.length })}: ${queuedQuotes[0]}`}
            </span>
          </div>
        ) : null}
        <p className="whitespace-pre-wrap break-words font-medium leading-relaxed text-foreground/88">
          {queuedPromptLabel(prompt)}
        </p>
        {prompt.text && prompt.images?.length ? (
          <p className="mt-1 break-words text-xs text-muted-foreground">
            {prompt.images.map((image) => image.name).filter(Boolean).join(", ")}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function ComposerInlineReferenceOverlay({
  overlayRef,
  segments,
  slashCommand,
  isHero,
  isComposing,
  className,
  ghostRange,
}: {
  overlayRef: Ref<HTMLDivElement>;
  segments: InlineReferenceSegment[];
  slashCommand: string | null;
  isHero: boolean;
  isComposing: boolean;
  className: string;
  ghostRange?: { start: number; end: number } | null;
}) {
  let offset = 0;
  const occurrences = new Map<string, number>();
  return (
    <div
      ref={overlayRef}
      aria-hidden
      className={cn(
        className,
        "composer-inline-overlay pointer-events-none absolute inset-0 z-0 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words text-foreground",
        // Native IME selection backgrounds can be opaque; keep the mirrored glyphs visible.
        isComposing && "z-20",
      )}
    >
      {segments.map((segment, index) => {
        const start = offset;
        offset += segment.text.length;
        if (segment.kind === "text") {
          const bangPrefix = index === 0 ? /^(\s*)!/.exec(segment.text) : null;
          const slashPrefix = start === 0 && slashCommand ? /^(\s*)(\/\S+)/.exec(segment.text) : null;
          return <span key={`text-${index}`}>{bangPrefix ? <>
            {bangPrefix[1]}
            <InlineTokenHighlight testId="composer-shell-prefix" className="font-normal" color={INLINE_REFERENCE_HIGHLIGHT_COLOR}>
              <span className="opacity-90">!</span>
            </InlineTokenHighlight>
            {segment.text.slice(bangPrefix[0].length)}
          </> : slashPrefix ? <>
            {slashPrefix[1]}
            <SlashCommandText command={slashPrefix[2]} testId="composer-slash-command" />
            {segment.text.slice(slashPrefix[0].length)}
          </> : segment.text}</span>;
        }
        if (segment.kind === "skill") {
          return <SkillReferenceToken
            key={`skill-${segment.name}-${index}`}
            name={segment.name}
            testId={`composer-skill-reference-${segment.name.toLowerCase()}`}
          />;
        }
        const isGhost = ghostRange?.start === start && ghostRange.end === offset;
        const identity = `${segment.kind}-${segment.kind === "attachment" ? segment.text : segment.kind === "cli"
          ? segment.app.name : segment.kind === "mcp" ? segment.preset.name : segment.mention.session_key}`;
        const occurrence = occurrences.get(identity) ?? 0;
        occurrences.set(identity, occurrence + 1);
        return (
          <span
            key={`${identity}-${occurrence}`}
            data-testid={isGhost ? "composer-session-drag-preview" : undefined}
            className={cn(isGhost && "opacity-45 transition-opacity duration-100")}
          >
            <CapabilityMentionToken
              segment={segment}
              variant="composer"
              isHero={isHero}
            />
          </span>
        );
      })}
      {segments.at(-1)?.text.endsWith("\n") ? "\u200b" : null}
    </div>
  );
}

interface AttachmentChipProps {
  image: AttachedImage;
  labelRemove: string;
  labelEncoding: string;
  normalizedHint: (origBytes: number, currentBytes: number) => string;
  formatError: (reason: AttachmentError) => string;
  onRemove: () => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>) => void;
  registerRef: (el: HTMLButtonElement | null) => void;
}

function AttachmentChip({
  image,
  labelRemove,
  labelEncoding,
  normalizedHint,
  formatError,
  onRemove,
  onKeyDown,
  registerRef,
}: AttachmentChipProps) {
  const sizeLabel =
    image.status === "ready" && image.normalized && image.encodedBytes
      ? normalizedHint(image.file.size, image.encodedBytes)
      : formatBytes(image.file.size);
  const isThumbnail = image.kind === "image" && image.status !== "error";
  const isCompact = image.kind === "file";
  const error = image.status === "error" && image.error ? formatError(image.error) : null;

  return (
    <div className={cn("flex max-w-full shrink-0 flex-col gap-1", isCompact ? "w-44" : "w-24")} data-testid="composer-chip">
      <AttachmentCard buttonId={`attachment-info-${image.id}`} name={image.file.name} description={sizeLabel} invalid={!!error} layout={isCompact ? "compact" : "square"}
        action={<button type="button" ref={registerRef} onClick={onRemove} onKeyDown={onKeyDown}
          aria-label={labelRemove} aria-description={image.file.name} title={labelRemove}
          className={cn(attachmentCardActionClassName, "group/remove focus-visible:bg-black/50 focus-visible:ring-white")}>
          <span className="grid h-5 w-5 place-items-center rounded-full bg-black/65 text-white group-hover/remove:bg-black/80">
            <X className="h-3 w-3" aria-hidden />
          </span>
        </button>}>
        {isThumbnail && image.previewUrl ? <img src={image.previewUrl} alt={image.file.name} loading="eager" draggable={false}
          className="h-full w-full object-cover" /> : <AttachmentTypeFace name={image.file.name} kind={image.kind} layout={isCompact ? "compact" : "square"} displayName={image.file.name} subtitle={sizeLabel} />}
        {image.status === "encoding" ? <span className="absolute inset-0 flex items-center justify-center bg-background/60" aria-label={labelEncoding}>
          <LoadingRing className="h-4 w-4" />
        </span> : null}
      </AttachmentCard>
      {error ? <span className="break-words text-center text-[11px] leading-4 text-destructive">{error}</span> : null}
    </div>
  );
}

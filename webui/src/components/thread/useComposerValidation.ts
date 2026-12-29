import { useCallback, useEffect, useState } from "react";
import type { TFunction } from "i18next";

import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  MAX_VIDEO_BYTES,
  MAX_VIDEOS_PER_MESSAGE,
  type AttachmentError,
} from "@/hooks/useAttachedImages";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import type { WebUIIngressLimits } from "@/lib/types";
import { queuedUploadBytes, type QueuedPromptContent } from "@/application/composer/queue";
import { checkedCaption } from "@/application/composer/submission";

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

export const TEXT_LIMIT_WARN_RATIO = 0.8;

export function formatTextLimitBudget(bytes: number, maxBytes: number): { used: string; max: string } {
  const safeBytes = Math.max(0, bytes);
  const safeMax = Math.max(1, maxBytes);
  if (safeMax < 1024) {
    return { used: String(safeBytes), max: `${safeMax} B` };
  }
  const isMb = safeMax >= 1024 * 1024;
  const divisor = isMb ? 1024 * 1024 : 1024;
  const unit = isMb ? "MB" : "KB";
  const maxScaled = safeMax / divisor;
  const maxLabel = Number.isInteger(maxScaled) ? String(maxScaled) : maxScaled.toFixed(1);
  const rawUsed = safeBytes / divisor;
  const rounded = Number(rawUsed.toFixed(1));
  const displayUsed = safeBytes > safeMax && rounded <= Number(maxLabel)
    ? (Math.round(Number(maxLabel) * 10) + 1) / 10
    : rounded;
  return { used: displayUsed.toFixed(1), max: `${maxLabel} ${unit}` };
}

export interface ComposerValidationProps {
  draftKey?: string;
  ingressLimits?: WebUIIngressLimits | null;
  imageInputBlocked?: boolean;
  onInspectImagePreset?: () => void;
  modelNeedsSetup?: boolean;
  userShellEnabled?: boolean;
  onModelBadgeClick?: () => void;
  connectionOffline?: boolean;
  blockSendWhileOffline?: boolean;
}

function useSendBlocker(t: TFunction, scope: unknown, dedupeKey: string, message: string, label?: string, run?: () => void) {
  const begin = useToastAttempt(scope);
  return useCallback(() => {
    begin().show?.({
      dedupeKey, tone: "error", message: t(message),
      action: label && run ? { label: t(label), run } : undefined,
    });
  }, [begin, dedupeKey, message, label, run, t]);
}

export function useComposerValidation(t: TFunction, focusTextarea: () => void, scopeIdentity: string, value: string, {
  draftKey, ingressLimits, imageInputBlocked, onInspectImagePreset, modelNeedsSetup, userShellEnabled = true,
  onModelBadgeClick, connectionOffline, blockSendWhileOffline,
}: ComposerValidationProps) {
  const isUserShell = userShellEnabled && value.trimStart().startsWith("!");
  const requiresModelSetup = !!modelNeedsSetup && !isUserShell;
  const offlineBlocked = !!blockSendWhileOffline && !!connectionOffline && !isUserShell;
  const [modelSetupAttempt, setModelSetupAttempt] = useState(0);
  const beginError = useToastAttempt(`${draftKey}:${scopeIdentity}`);
  const promptPreset = useSendBlocker(t, onInspectImagePreset, "composer-image-preset",
    "errors.modelRequestFailed.imageInputTitle", "settings.models.viewPreset", onInspectImagePreset);
  const reportError = useCallback((message: string, detail?: string) => {
    beginError().show?.({
      message,
      ...(detail ? { detail } : {}),
      tone: "error",
      dedupeKey: detail ? `${message}:${detail}` : message,
      action: { label: t("message.editMessage"), run: focusTextarea },
    });
  }, [beginError, focusTextarea, t]);
  useEffect(() => setModelSetupAttempt(0), [draftKey, requiresModelSetup]);
  const promptSetup = useSendBlocker(t, requiresModelSetup ? `${draftKey}:${Boolean(onModelBadgeClick)}` : "model-ready",
    "composer-model-setup", "thread.composer.setupBeforeSending", "thread.composer.reauthSettings", onModelBadgeClick);
  const promptOfflineSend = useSendBlocker(t, offlineBlocked ? draftKey : "gateway-online",
    "composer-offline-send", "thread.composer.offlineBeforeSending");
  const promptModelSetup = useCallback(() => {
    setModelSetupAttempt(attempt => attempt + 1);
    promptSetup();
  }, [promptSetup]);
  const maxAttachments = ingressLimits?.attachments.max_count
    ?? MAX_ATTACHMENTS_PER_MESSAGE;
  const maxFileBytes = ingressLimits?.attachments.max_file_bytes ?? MAX_ATTACHMENT_BYTES;
  const maxTextBytes = ingressLimits?.message.max_text_bytes ?? 64 * 1024;

  const upload = useCallback((reason: AttachmentError, size = 0, kind?: string | null) => {
    const key = `thread.composer.imageRejected.${reason}`;
    if (reason === "too_large") {
      return t(key, { size: formatBytes(size), max: formatBytes(kind === "video" ? MAX_VIDEO_BYTES : maxFileBytes) });
    }
    const defaults: Partial<Record<AttachmentError, string>> = {
      too_many_videos: "Max 1 video per message",
      too_many_attachments: `Max ${maxAttachments} attachments per message`,
      empty_file: "Empty files cannot be attached",
      total_too_large: "The attachments exceed the total size limit. Remove some or use smaller files.",
    };
    return t(key, { max: maxAttachments, defaultValue: defaults[reason] ?? "Unsupported file type" });
  }, [t, maxAttachments, maxFileBytes]);

  const textTooLargeMessage = useCallback(() => {
    const max = formatBytes(maxTextBytes);
    return t("thread.composer.textTooLarge", { max, defaultValue: `Message text is too large (max ${max})` });
  }, [maxTextBytes, t]);

  const attachmentError = useCallback(({ images: attachments = [] }: QueuedPromptContent): string | null => {
    const videos = attachments.filter((item) => item.kind === "video").length;
    if (videos > MAX_VIDEOS_PER_MESSAGE) return upload("too_many_videos");
    if (attachments.length - videos > maxAttachments) return upload("too_many_attachments");
    let total = 0;
    for (const item of attachments) {
      const size = queuedUploadBytes(item);
      if (size > (item.kind === "video" ? MAX_VIDEO_BYTES : maxFileBytes)) return upload("too_large", size, item.kind);
      if (item.kind !== "video") total += size;
    }
    const limit = ingressLimits?.attachments.max_total_bytes ?? MAX_TOTAL_ATTACHMENT_BYTES;
    return total > limit ? upload("total_too_large") : null;
  }, [upload, ingressLimits, maxAttachments, maxFileBytes]);

  const validatePrompt = useCallback((prompt: QueuedPromptContent, checkedText = false): boolean => {
    if (modelNeedsSetup && !(userShellEnabled && prompt.text.trimStart().startsWith("!"))) {
      promptModelSetup();
      return false;
    }
    if (imageInputBlocked && prompt.images?.some(({ kind }) => kind === "image")) {
      promptPreset();
      return false;
    }
    // A direct submission has already measured the text; a queued merge must be measured as a whole.
    const error = !checkedText && checkedCaption(prompt, maxTextBytes) === null ? textTooLargeMessage() : attachmentError(prompt);
    if (error) reportError(error);
    return error === null;
  }, [imageInputBlocked, modelNeedsSetup, promptPreset, promptModelSetup, attachmentError, reportError,
    userShellEnabled, maxTextBytes, textTooLargeMessage]);

  return {
    reportError, validatePrompt, maxTextBytes, textTooLargeMessage, upload,
    isUserShell, requiresModelSetup, offlineBlocked,
    modelSetupAttempt: requiresModelSetup ? modelSetupAttempt : 0,
    blockedAction: requiresModelSetup ? promptModelSetup : offlineBlocked ? promptOfflineSend : undefined,
  };
}

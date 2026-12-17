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
import { quoteText } from "@/lib/composer-draft";
import { attachmentCaption } from "@/lib/inline-attachments";
import type { WebUIIngressLimits } from "@/lib/types";
import { formatQuotedUserMessage } from "@/lib/user-message-quote";
import { queuedUploadBytes, type QueuedPromptContent } from "./useQueuedPrompt";

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function useComposerValidation(
  t: TFunction,
  focusTextarea: () => void,
  {
    draftKey, scopeIdentity, ingressLimits, imageInputBlocked, onInspectImagePreset,
    modelNeedsSetup, userShellEnabled, requiresModelSetup, offlineBlocked, onModelBadgeClick,
  }: {
    draftKey?: string;
    scopeIdentity: string;
    ingressLimits: WebUIIngressLimits | null;
    imageInputBlocked: boolean;
    onInspectImagePreset?: () => void;
    modelNeedsSetup: boolean;
    userShellEnabled: boolean;
    requiresModelSetup: boolean;
    offlineBlocked: boolean;
    onModelBadgeClick?: () => void;
  },
) {
  const [modelSetupAttempt, setModelSetupAttempt] = useState(0);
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

  return {
    reportError, validatePrompt, maxTextBytes, textTooLargeMessage,
    modelSetupAttempt, showModelSetupHint, promptModelSetup, promptOfflineSend,
    upload: { formatRejection, formatUploadTooLarge, maxFileBytes },
  };
}

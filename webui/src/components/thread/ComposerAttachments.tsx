import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import type { TFunction } from "i18next";
import { AnimatePresence, motion } from "motion/react";

import { AttachmentCard, AttachmentTypeFace, attachmentCardActionClassName } from "@/components/AttachmentCard";
import { LoadingRing } from "@/components/ui/loading-ring";
import { acceptedAttachmentKind, MAX_VIDEO_BYTES, useAttachedImages, type AttachedImage, type AttachmentError } from "@/hooks/useAttachedImages";
import { useClipboardAndDrop } from "@/hooks/useClipboardAndDrop";
import type { useComposerMentionInput } from "@/hooks/useComposerMentionInput";
import { X } from "@/icons";
import type { ComposerDraft } from "@/lib/composer-draft";
import type { WebUIIngressLimits } from "@/lib/types";
import { replaceRange, type AnchoredDraft, type AttachmentAnchor } from "@/lib/inline-attachments";
import { cn } from "@/lib/utils";
import { formatBytes, type useComposerValidation } from "./useComposerValidation";

type UploadMessages = ReturnType<typeof useComposerValidation>["upload"];

export function useComposerAttachmentInput(
  initialDraft: ComposerDraft | undefined,
  ingressLimits: WebUIIngressLimits | null,
  interactionDisabled: boolean,
  { formatRejection, formatUploadTooLarge, maxFileBytes }: UploadMessages,
  reportError: (message: string, detail?: string) => void,
  t: TFunction,
) {
  const attachments = useAttachedImages({ ingressLimits });
  const { enqueue, addLocal } = attachments;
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
  const clipboard = useClipboardAndDrop(addFiles, { disabled: interactionDisabled });
  const onFilePick: React.ChangeEventHandler<HTMLInputElement> = (e) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    addFiles(files);
  };
  return { attachments, draftAttachmentsReady, clipboard, onFilePick };
}

export function useComposerAttachmentTray(
  textareaRef: RefObject<HTMLTextAreaElement>,
  { images, remove }: Pick<ReturnType<typeof useAttachedImages>, "images" | "remove">,
  draft: AnchoredDraft,
  anchored: AttachmentAnchor[],
  replaceMentionInput: ReturnType<typeof useComposerMentionInput>["replace"],
) {
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());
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
  return { images, chipRefs, removeChip, onChipKey };
}

export function ComposerAttachmentTray({ tray, upload, motionAllowed, t }: {
  tray: ReturnType<typeof useComposerAttachmentTray>;
  upload: UploadMessages;
  motionAllowed: boolean;
  t: TFunction;
}) {
  const { images, chipRefs, removeChip, onChipKey } = tray;
  const { maxFileBytes, formatUploadTooLarge, formatRejection } = upload;
  return (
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

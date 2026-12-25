import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TFunction } from "i18next";
import { AnimatePresence, m } from "motion/react";

import { AttachmentCard, AttachmentTypeFace, attachmentCardActionClassName } from "@/components/AttachmentCard";
import { LoadingRing } from "@/components/ui/loading-ring";
import { acceptedAttachmentKind, useAttachedImages, type AttachedImage } from "@/hooks/useAttachedImages";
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
  upload: UploadMessages,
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

  const addFiles = useCallback((files: File[]) => {
    if (interactionDisabled || !files.length) return;
    const { rejected } = enqueue(files);
    if (!rejected.length) return;
    const { reason, file } = rejected[0];
    const extra = rejected.length > 1 ? `(${t("message.agentActivity.moreFiles", { count: rejected.length - 1 })})` : "";
    const detail = [file.name.trim(), extra].filter(Boolean).join(" ") || undefined;
    reportError(upload(reason, file.size, acceptedAttachmentKind(file)), detail);
  }, [enqueue, upload, interactionDisabled, reportError, t]);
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
  function removeChip({ id, local }: AttachedImage) {
    const removed = anchored.filter(ref => ref.path === local?.path);
    if (removed.length) {
      const next = removed.reduceRight((current, ref) => replaceRange(current, ref, ""), draft);
      replaceMentionInput({ ...next, cursor: removed[0].start }, { preserveFocus: true });
    }
    const { nextFocusId } = remove(id);
    requestAnimationFrame(() => {
      const el = nextFocusId ? chipRefs.current.get(nextFocusId) : null;
      (el ?? textareaRef.current)?.focus();
    });
  }
  return { images, chipRefs, removeChip };
}

export function ComposerAttachmentTray({ tray, upload, motionAllowed, t }: {
  tray: ReturnType<typeof useComposerAttachmentTray>;
  upload: UploadMessages;
  motionAllowed: boolean;
  t: TFunction;
}) {
  const { images, chipRefs, removeChip } = tray;
  const label = t("thread.composer.remove");
  function chip(image: AttachedImage) {
    const { id, file, kind, status, previewUrl } = image;
    const sizeLabel = status === "ready" && image.normalized && image.encodedBytes
      ? t("thread.composer.normalizedSizeHint", { orig: formatBytes(file.size), current: formatBytes(image.encodedBytes) })
      : formatBytes(file.size);
    const error = status === "error" && image.error ? upload(image.error, file.size, kind) : null;
    const layout = kind === "file" ? "compact" : "square";
    const action = <button type="button" onClick={() => removeChip(image)}
      ref={el => {
        if (el) chipRefs.current.set(id, el);
        else chipRefs.current.delete(id);
      }}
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
    return (
      <m.div key={id} layout={motionAllowed ? "position" : false}
        initial={motionAllowed ? { opacity: 0, scale: 0.94 } : false}
        animate={{ opacity: 1, scale: 1 }}
        exit={motionAllowed ? { opacity: 0, scale: 0.9 } : undefined}
        transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}>
        <div className={cn("flex max-w-full shrink-0 flex-col gap-1", kind === "file" ? "w-44" : "w-24")} data-testid="composer-chip">
          <AttachmentCard buttonId={`attachment-info-${id}`} name={file.name} description={sizeLabel} invalid={!!error} layout={layout} action={action}>
            {kind === "image" && status !== "error" && previewUrl ? (
              <img src={previewUrl} alt={file.name} loading="eager" draggable={false} className="h-full w-full object-cover" />
            ) : <AttachmentTypeFace name={file.name} kind={kind} layout={layout} displayName={file.name} subtitle={sizeLabel} />}
            {status === "encoding" && <span className="absolute inset-0 flex items-center justify-center bg-background/60" aria-label={t("thread.composer.encoding")}>
              <LoadingRing className="h-4 w-4" />
            </span>}
          </AttachmentCard>
          {error && <span className="break-words text-center text-[11px] leading-4 text-destructive">{error}</span>}
        </div>
      </m.div>
    );
  }
  return <div className="flex flex-wrap items-start gap-2 px-3 pt-3" aria-label={t("thread.composer.attachImage")}>
    <AnimatePresence mode="popLayout" initial={false}>{images.map(chip)}</AnimatePresence>
  </div>;
}

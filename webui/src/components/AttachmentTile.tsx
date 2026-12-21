import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Download } from "@/icons";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { localDocumentOpener } from "@/lib/runtime";

import { cn } from "@/lib/utils";
import { signedMediaDimensions } from "@/lib/image-gallery-layout";
import type { LinkedAttachment } from "@/lib/inline-attachments";
import type { UIMediaAttachment } from "@/lib/types";
import { ImageThumbnail } from "@/components/ImageGallery";
import { ImageLightbox } from "@/components/ImageLightbox";
import { useRegisterInlineImage } from "@/components/InlineImageContext";
import { AttachmentCard, AttachmentTypeFace, attachmentCardActionClassName } from "@/components/AttachmentCard";
import { PendingEdgeOverlay, type PendingEdgeState } from "@/components/PendingEdgeOverlay";

interface AttachmentTileProps {
  attachment: LinkedAttachment;
  className?: string;
  inline?: boolean;
  variant?: "default" | "compact";
  pending?: boolean;
  edgeState?: PendingEdgeState;
  onSealEnd?: () => void;
}

export function AttachmentTile({ attachment, className, inline = false, variant = "default", pending = false, edgeState = "solid", onSealEnd }: AttachmentTileProps) {
  const { t } = useTranslation();
  const beginOpen = useToastAttempt(attachment.document);
  const videoUrl = attachment.url;
  const [failedUrl, setFailedUrl] = useState<string | undefined>(undefined);
  const failed = !!videoUrl && failedUrl === videoUrl;
  const [imageOpen, setImageOpen] = useState(false);
  const hasUrl = typeof attachment.url === "string" && attachment.url.length > 0;
  const label = attachmentLabel(attachment, t);
  useRegisterInlineImage(inline && attachment.kind === "image" && hasUrl && !failed ? attachment.url : undefined);

  if (attachment.kind === "image" && hasUrl && !failed) {
    return (
      <span className={cn("not-prose my-3 block max-w-full", className)}>
        <ImageThumbnail image={attachment}
          size={variant === "compact" ? "compact" : "large"} edgeState={edgeState} onSealEnd={onSealEnd}
          onOpen={() => setImageOpen(true)} onError={() => setFailedUrl(attachment.url)} />
        <ImageLightbox images={[attachment]} index={imageOpen ? 0 : null}
          onIndexChange={() => {}} onOpenChange={setImageOpen} />
      </span>
    );
  }

  if (attachment.kind === "video" && hasUrl && !failed) {
    const size = signedMediaDimensions(videoUrl);
    return (
      <AttachmentFrame
        attachment={attachment}
        className={className}
        inline={inline}
        variant={variant}
        edgeState={edgeState}
        onSealEnd={onSealEnd}
      >
        <video
          id={attachment.referenceId}
          src={videoUrl}
          controls
          preload="metadata"
          onError={() => setFailedUrl(videoUrl)}
          style={size ? { aspectRatio: `${size.width} / ${size.height}` } : undefined}
          className={cn(
            "block aspect-video w-full bg-[var(--media-ink)] object-contain",
            variant === "compact" ? "max-h-40" : "max-h-[26rem]",
          )}
          aria-label={attachment.name ? `${t("message.videoAttachment", { defaultValue: "Video attachment" })}: ${attachment.name}` : t("message.videoAttachment", { defaultValue: "Video attachment" })}
        />
      </AttachmentFrame>
    );
  }

  const filePath = attachment.name || attachment.url?.split(/[?#]/, 1)[0] || "";
  const name = attachment.name || label;
  const isCompact = attachment.kind === "file";
  const available = hasUrl && !failed;
  const ticket = attachment.document;
  const openDocument = ticket && localDocumentOpener();
  const onOpen = openDocument && isCompact && available && !pending
    && attachment.url?.startsWith("/api/media/") && !attachment.url.startsWith("/api/media/local/")
    ? async () => {
      const attempt = beginOpen();
      if (!await openDocument(ticket).catch(() => false)) {
        attempt.show?.({ tone: "error", message: t("message.attachmentUnavailable") });
      }
    } : undefined;
  const status = available ? undefined : pending ? t("message.delivery.sending") : t("message.attachmentUnavailable");
  const download = available ? <a href={attachment.url} download={name} title={name}
    aria-label={t("message.downloadAttachment", { name })}
    className={cn(attachmentCardActionClassName, "text-muted-foreground hover:text-foreground")}>
    <Download aria-hidden className="size-4" />
  </a> : undefined;

  return <span data-file-attachment className={cn("not-prose inline-flex max-w-full shrink-0 flex-col gap-1 align-top", isCompact ? "w-44" : "w-24", className)}
    onContextMenu={onOpen && (event => { event.preventDefault(); void onOpen(); })}>
    <AttachmentCard buttonId={attachment.referenceId} name={name} description={status} action={download} onOpen={onOpen} edgeState={edgeState} layout={isCompact ? "compact" : "square"} onSealEnd={onSealEnd}>
      <AttachmentTypeFace name={filePath} kind={attachment.kind} layout={isCompact ? "compact" : "square"} displayName={name} />
    </AttachmentCard>
    {status ? <span className="break-words text-center text-[11px] leading-4 text-muted-foreground">{status}</span> : null}
    {attachment.kind === "video" && failed && !pending ? (
      <button type="button" onClick={() => setFailedUrl(undefined)}
        className="min-h-11 rounded-sm px-1 text-xs text-foreground underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2">
        {t("common.retry")}
      </button>
    ) : null}
  </span>;
}

function AttachmentFrame({
  attachment,
  children,
  className,
  inline = false,
  variant = "default",
  edgeState = "solid",
  onSealEnd,
}: {
  attachment: UIMediaAttachment;
  children: ReactNode;
  className?: string;
  inline?: boolean;
  variant?: "default" | "compact";
  edgeState?: PendingEdgeState;
  onSealEnd?: () => void;
}) {
  const frameClassName = cn(
    "not-prose relative my-3 block w-fit max-w-full overflow-hidden rounded-control",
    edgeState === "solid" && "ring-1 ring-inset ring-border/60",
    "bg-muted/40",
    attachment.kind === "image" && "bg-background/85",
    attachment.kind === "video" ? "w-[min(100%,32rem)]" : "",
    variant === "compact" && "my-1 rounded-xl shadow-none",
    variant === "compact" && attachment.kind === "video" && "w-[min(100%,20rem)]",
    className,
  );
  const bodyClassName = "block max-w-full";
  const body = inline ? (
    <span className={bodyClassName}>{children}</span>
  ) : (
    <div className={bodyClassName}>{children}</div>
  );
  const edgeOverlay = <PendingEdgeOverlay state={edgeState} solidTone="media" onSealEnd={onSealEnd} />;
  return inline ? (
    <span className={frameClassName}>
      {body}
      {edgeOverlay}
    </span>
  ) : (
    <figure className={frameClassName}>
      {body}
      {edgeOverlay}
    </figure>
  );
}

function attachmentLabel(attachment: UIMediaAttachment, t: ReturnType<typeof useTranslation>["t"]): string {
  if (attachment.kind === "video") {
    return t("message.videoAttachment", { defaultValue: "Video attachment" });
  }
  if (attachment.kind === "image") {
    return t("message.imageAttachment", { defaultValue: "Image attachment" });
  }
  return t("message.fileAttachment", { defaultValue: "File attachment" });
}

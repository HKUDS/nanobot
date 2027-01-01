import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Download } from "@/icons";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { localDocumentOpener } from "@/lib/runtime";
import { cn } from "@/lib/utils";
import { signedMediaDimensions } from "@/lib/image-gallery-layout";
import type { LinkedAttachment } from "@/lib/inline-attachments";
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

export function AttachmentTile({ attachment, className, inline, variant, pending, edgeState = "solid", onSealEnd }: AttachmentTileProps) {
  const { t } = useTranslation();
  const { kind, url, referenceId, document: ticket } = attachment;
  const beginOpen = useToastAttempt(ticket);
  const [failedUrl, setFailedUrl] = useState<string>();
  const [imageOpen, setImageOpen] = useState(false);
  const failed = !!url && failedUrl === url;
  const available = typeof url === "string" && url.length > 0 && !failed;
  const compact = variant === "compact";
  const fail = () => setFailedUrl(url);
  const label = kind === "video" ? t("message.videoAttachment", { defaultValue: "Video attachment" })
    : kind === "image" ? t("message.imageAttachment", { defaultValue: "Image attachment" })
    : t("message.fileAttachment", { defaultValue: "File attachment" });
  useRegisterInlineImage(inline && kind === "image" && available ? url : undefined);

  if (available && kind === "image") {
    return <span className={cn("not-prose my-3 block max-w-full", className)}>
      <ImageThumbnail image={attachment} size={compact ? "compact" : "large"} edgeState={edgeState} onSealEnd={onSealEnd}
        onOpen={() => setImageOpen(true)} onError={fail} />
      <ImageLightbox images={[attachment]} index={imageOpen ? 0 : null} onIndexChange={() => {}} onOpenChange={setImageOpen} />
    </span>;
  }

  if (available && kind === "video") {
    const size = signedMediaDimensions(url);
    const Frame = inline ? "span" : "figure";
    const Body = inline ? "span" : "div";
    return <Frame className={cn(
      "not-prose relative my-3 block max-w-full overflow-hidden rounded-control bg-muted/40",
      edgeState === "solid" && "ring-1 ring-inset ring-border/60",
      compact ? "my-1 rounded-xl shadow-none w-[min(100%,20rem)]" : "w-[min(100%,32rem)]", className,
    )}>
      <Body className="block max-w-full">
        <video id={referenceId} src={url} controls preload="metadata" onError={fail}
          style={size ? { aspectRatio: `${size.width} / ${size.height}` } : undefined}
          className={cn("block aspect-video w-full bg-[var(--media-ink)] object-contain", compact ? "max-h-40" : "max-h-[26rem]")}
          aria-label={attachment.name ? `${label}: ${attachment.name}` : label} />
      </Body>
      <PendingEdgeOverlay state={edgeState} solidTone="media" onSealEnd={onSealEnd} />
    </Frame>;
  }

  const filePath = attachment.name || url?.split(/[?#]/, 1)[0] || "";
  const name = attachment.name || label;
  const layout = kind === "file" ? "compact" : "square";
  const openDocument = ticket && localDocumentOpener();
  const onOpen = openDocument && kind === "file" && available && !pending
    && url.startsWith("/api/media/") && !url.startsWith("/api/media/local/")
    ? async () => {
      const attempt = beginOpen();
      if (!await openDocument(ticket).catch(() => false)) {
        attempt.show?.({ tone: "error", message: t("message.attachmentUnavailable") });
      }
    } : undefined;
  const status = available ? undefined : pending ? t("message.delivery.sending") : t("message.attachmentUnavailable");
  const download = available ? <a href={url} download={name} title={name}
    aria-label={t("message.downloadAttachment", { name })}
    className={cn(attachmentCardActionClassName, "text-muted-foreground hover:text-foreground")}>
    <Download aria-hidden className="size-4" />
  </a> : undefined;

  return <span data-file-attachment className={cn("not-prose inline-flex max-w-full shrink-0 flex-col gap-1 align-top", layout === "compact" ? "w-44" : "w-24", className)}
    onContextMenu={onOpen && (event => { event.preventDefault(); void onOpen(); })}>
    <AttachmentCard buttonId={referenceId} name={name} description={status} action={download} onOpen={onOpen} edgeState={edgeState} layout={layout} onSealEnd={onSealEnd}>
      <AttachmentTypeFace name={filePath} kind={kind} layout={layout} displayName={name} />
    </AttachmentCard>
    {status ? <span className="break-words text-center text-[11px] leading-4 text-muted-foreground">{status}</span> : null}
    {kind === "video" && failed && !pending ? (
      <button type="button" onClick={() => setFailedUrl(undefined)}
        className="min-h-11 rounded-sm px-1 text-xs text-foreground underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2">
        {t("common.retry")}
      </button>
    ) : null}
  </span>;
}

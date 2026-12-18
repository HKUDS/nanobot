import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { FileTextLargeIcon, ImageLargeIcon, VideoLargeIcon } from "@/icons";

import { PendingEdgeOverlay, type PendingEdgeState } from "@/components/PendingEdgeOverlay";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { UIMediaKind } from "@/lib/types";
import { cn } from "@/lib/utils";

export const attachmentCardActionClassName = "absolute right-0 top-0 grid h-11 w-11 place-items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** The card owns only its information surface; callers own removal, download, and status. */
export function AttachmentCard({ name, description, children, action, buttonId, onOpen, invalid = false, edgeState = "solid", layout = "square", onSealEnd }: {
  name: string;
  buttonId?: string;
  description?: string;
  children: ReactNode;
  action?: ReactNode;
  onOpen?: () => void;
  invalid?: boolean;
  edgeState?: PendingEdgeState;
  layout?: "square" | "compact";
  onSealEnd?: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [hintOpen, setHintOpen] = useState(false);
  const changeDetailsOpen = (open: boolean) => { setDetailsOpen(open); setHintOpen(false); };
  const details = <>
    <span className="block font-medium">{name}</span>
    {description ? <span className="block text-muted-foreground">{description}</span> : null}
  </>;

  return <span className={cn(
    "relative block max-w-full shrink-0 rounded-control border transition-colors motion-reduce:transition-none",
    layout === "compact" ? "h-14 w-44" : "h-24 w-24",
    invalid ? "border-destructive/40 bg-destructive/5 text-destructive" : "border-border/70 bg-muted/35",
    edgeState !== "solid" && "border-transparent",
  )}>
    <PendingEdgeOverlay state={edgeState} solidTone="card" inset="-inset-px" onSealEnd={onSealEnd} />
    {onOpen ? <button type="button" id={buttonId} aria-label={name} title={name} onClick={onOpen}
      className="absolute inset-0 overflow-hidden rounded-[inherit]">{children}</button> : <TooltipProvider>
      <Tooltip open={hintOpen && !detailsOpen} onOpenChange={setHintOpen}>
        <Popover open={detailsOpen} onOpenChange={changeDetailsOpen}>
          <PopoverTrigger asChild>
            <TooltipTrigger asChild>
              <button type="button" id={buttonId} aria-label={name} aria-description={description}
                onKeyDown={(event) => {
                  // The trigger retains focus while details are open, including during the layer handoff.
                  if (event.key === "Escape" && detailsOpen) {
                    event.preventDefault();
                    event.stopPropagation();
                    changeDetailsOpen(false);
                  }
                }}
                className="absolute inset-0 overflow-hidden rounded-[inherit]">
                {children}
              </button>
            </TooltipTrigger>
          </PopoverTrigger>
          <PopoverContent side="top" aria-label={name}
            onOpenAutoFocus={(event) => event.preventDefault()}
            // Focus stays on the trigger; delayed restoration must not steal the next Tab.
            onCloseAutoFocus={(event) => event.preventDefault()}
            className="w-max max-w-[min(20rem,calc(100vw-2rem))] break-words px-3 py-1.5 text-caption">
            {details}
          </PopoverContent>
        </Popover>
        <TooltipContent side="top" className="max-w-[min(20rem,calc(100vw-2rem))] break-words">{details}</TooltipContent>
      </Tooltip>
    </TooltipProvider>}
    {action}
  </span>;
}

export function AttachmentTypeFace({ name, kind = "file", layout = "square", displayName, subtitle }: {
  name: string;
  kind?: UIMediaKind;
  layout?: "square" | "compact";
  displayName?: string;
  subtitle?: string;
}) {
  const { t } = useTranslation();
  const type = name.match(/\.(tar\.(?:gz|bz2|xz)|[a-z0-9]{1,12})$/i)?.[1].toLowerCase()
    || t(kind === "image" ? "message.imageAttachment" : kind === "video" ? "message.videoAttachment" : "message.fileAttachment");
  if (layout === "compact" && kind === "file") {
    const title = displayName || name || type;
    return <span className="flex h-full w-full items-center gap-2.5 pl-2.5 pr-11 text-left" aria-hidden>
      <FileTextLargeIcon className="h-5 w-5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui-label font-medium text-foreground">{title}</span>
        <span className="flex items-center gap-1.5 text-caption text-muted-foreground">
          <span className="shrink-0">{type}</span>
          {subtitle ? <span className="min-w-0 truncate">{subtitle}</span> : null}
        </span>
      </span>
    </span>;
  }
  const Icon = kind === "image" ? ImageLargeIcon : kind === "video" ? VideoLargeIcon : FileTextLargeIcon;
  return <span className="flex h-full w-full flex-col items-center justify-center gap-2" aria-hidden>
    <Icon className="h-7 w-7 text-muted-foreground" />
    <span className="max-w-full truncate px-2 text-ui-label text-muted-foreground">{type}</span>
  </span>;
}

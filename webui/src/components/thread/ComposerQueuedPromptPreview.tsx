import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { quoteItems } from "@/lib/composer-draft";
import { Button } from "@/components/ui/button";
import { Scrollbar } from "@/components/ui/scrollbar";
import { CornerDownRight, EditIcon, Quote, Trash2 } from "@/icons";
import { cn } from "@/lib/utils";
import type { QueuedPrompt } from "@/application/composer/queue";

export function QueuedPromptPreview({ prompt, disabled, editDisabled, onGuide, onDelete, onEdit }: {
  prompt: QueuedPrompt;
  disabled: boolean;
  editDisabled: boolean;
  onGuide: () => void;
  onDelete: () => void;
  onEdit: () => void;
}) {
  const { t } = useTranslation();
  const label = t("thread.composer.queued.label");
  const editLabel = t("thread.composer.queued.edit");
  const quotes = quoteItems(prompt.quotedContext ?? null).map(item => item.text.trim()).filter(Boolean);
  const filenames = prompt.images?.map(image => image.name).filter(Boolean).join(", ");
  const autoPaused = prompt.autoPaused === true;
  const button = { type: "button", variant: "ghost", size: "icon", disabled } as const;
  const iconClass = "h-7 w-7 shrink-0 rounded-full text-muted-foreground";
  return (
    <div
      role="group"
      data-state="enter"
      data-auto-paused={autoPaused ? "true" : undefined}
      className={cn(
        "composer-status-strip relative z-20 mx-3 mt-3 overflow-hidden rounded-floating",
        "border bg-popover/90 p-1.5",
        autoPaused ? "border-dashed border-foreground/20 dark:border-white/20" : "border-black/[0.05] dark:border-white/[0.08]",
        "shadow-[0_10px_28px_rgba(15,23,42,0.07)] backdrop-blur-md",
        "dark:bg-popover/90 dark:shadow-[0_14px_34px_rgba(0,0,0,0.30)]",
      )}
      style={{ "--composer-strip-max-height": "224px" } as CSSProperties}
      aria-label={label}
    >
      <div className="flex min-w-0 items-center gap-1 px-1 pb-1">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-[11.5px] font-semibold text-foreground/75">{label}</span>
          {autoPaused && (
            <span data-testid="queued-prompt-paused-badge"
              className="inline-flex shrink-0 items-center rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">
              {t("thread.sessionInfo.next.disabled")}
            </span>
          )}
        </span>
        <Button {...button} size="sm" onClick={onGuide}
          className="h-7 shrink-0 rounded-full ps-2.5 pe-3 text-[11.5px] font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground dark:hover:bg-white/[0.07]">
          <CornerDownRight className="me-1 h-3 w-3" aria-hidden />
          {t("thread.composer.queued.guide")}
        </Button>
        <Button {...button} disabled={disabled || editDisabled} aria-label={editLabel} title={editLabel}
          className={cn(iconClass, "hover:text-foreground")} onClick={onEdit}>
          <EditIcon className="h-3.5 w-3.5" aria-hidden />
        </Button>
        <Button {...button} aria-label={t("thread.composer.queued.delete")} className={cn(iconClass, "hover:text-destructive")} onClick={onDelete}>
          <Trash2 className="h-3 w-3" aria-hidden />
        </Button>
      </div>
      <div className="max-h-40 overflow-y-auto px-2 pb-1 text-[13px]">
        <Scrollbar compact />
        {quotes.length > 0 && (
          <div data-testid="queued-prompt-quote" aria-label={t("thread.composer.quotedContext")}
            className="mb-1.5 flex items-start gap-1.5 border-s-2 border-muted-foreground/30 ps-2 text-xs text-muted-foreground">
            <Quote className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 line-clamp-2 whitespace-pre-wrap break-words">
              {quotes.length === 1 ? quotes[0] : `${t("message.quoteCount", { count: quotes.length })}: ${quotes[0]}`}
            </span>
          </div>
        )}
        <p className="whitespace-pre-wrap break-words font-medium leading-relaxed text-foreground/88">
          {prompt.text.trim() || filenames || "File attachment"}
        </p>
        {prompt.text && prompt.images?.length ? <p className="mt-1 break-words text-xs text-muted-foreground">{filenames}</p> : null}
      </div>
    </div>
  );
}

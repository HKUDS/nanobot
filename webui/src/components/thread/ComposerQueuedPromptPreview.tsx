import { useEffect, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { quoteItems } from "@/lib/composer-draft";
import { Button } from "@/components/ui/button";
import { Scrollbar } from "@/components/ui/scrollbar";
import { CornerDownRight, EditIcon, Quote, Trash2 } from "@/icons";
import { cn } from "@/lib/utils";
import type { QueuedPrompt } from "@/application/composer/queue";

interface QueuedPromptPreviewProps {
  items: readonly QueuedPrompt[];
  sendingId: string | null;
  disabled: boolean;
  editDisabled: boolean;
  hasComposerDraft: boolean;
  editingId: string | null;
  onGuide: (id: string) => void;
  onDelete: (id: string) => void;
  onEdit: (prompt: QueuedPrompt) => void;
  onInlineEditStart: (id: string) => void;
  onInlineEditSave: (id: string, nextText: string) => boolean;
  onInlineEditCancel: () => void;
}

export function QueuedPromptPreview({
  items,
  sendingId,
  disabled,
  editDisabled,
  hasComposerDraft,
  editingId,
  onGuide,
  onDelete,
  onEdit,
  onInlineEditStart,
  onInlineEditSave,
  onInlineEditCancel,
}: QueuedPromptPreviewProps) {
  const { t } = useTranslation();
  const [inlineDraft, setInlineDraft] = useState("");
  useEffect(() => {
    if (!editingId) setInlineDraft("");
  }, [editingId]);

  if (items.length === 0) return null;

  const label = t("thread.composer.queued.label");
  const editLabel = t("thread.composer.queued.edit");
  const deleteLabel = t("thread.composer.queued.delete");
  const guideLabel = t("thread.composer.queued.guide");
  const pausedLabel = t("thread.sessionInfo.next.disabled");
  const anyPaused = items.some(item => item.autoPaused === true);
  const allPaused = items.every(item => item.autoPaused === true);
  const button = { type: "button", variant: "ghost", size: "icon", disabled } as const;
  const iconClass = "h-7 w-7 shrink-0 rounded-full text-muted-foreground";

  function handleEditClick(item: QueuedPrompt) {
    if (hasComposerDraft) {
      setInlineDraft(item.text);
      onInlineEditStart(item.id);
      return;
    }
    onEdit(item);
  }

  function renderQuotes(item: QueuedPrompt) {
    const quotes = quoteItems(item.quotedContext ?? null).map(entry => entry.text.trim()).filter(Boolean);
    if (quotes.length === 0) return null;
    return (
      <div
        data-testid="queued-prompt-quote"
        aria-label={t("thread.composer.quotedContext")}
        className="mb-1.5 flex items-start gap-1.5 border-s-2 border-muted-foreground/30 ps-2 text-xs text-muted-foreground"
      >
        <Quote className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 line-clamp-2 whitespace-pre-wrap break-words">
          {quotes.length === 1 ? quotes[0] : `${t("message.quoteCount", { count: quotes.length })}: ${quotes[0]}`}
        </span>
      </div>
    );
  }

  function renderInlineEditor(item: QueuedPrompt) {
    const filenames = item.images?.map(image => image.name).filter(Boolean).join(", ");
    const canSave = !disabled && (inlineDraft.trim().length > 0 || Boolean(item.images?.length));
    const onEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onInlineEditCancel();
      } else if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (canSave) onInlineEditSave(item.id, inlineDraft);
      }
    };
    return (
      <div className="flex flex-col gap-1.5 px-1 pb-0.5">
        {renderQuotes(item)}
        <textarea
          aria-label={editLabel}
          value={inlineDraft}
          rows={2}
          autoFocus
          disabled={disabled}
          onChange={event => setInlineDraft(event.target.value)}
          onKeyDown={onEditorKeyDown}
          className="w-full resize-none rounded-control border border-border/80 bg-background px-2.5 py-1.5 text-[13px] leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        {filenames ? <p className="break-words text-xs text-muted-foreground">{filenames}</p> : null}
        <div className="flex items-center justify-end gap-1.5">
          <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={onInlineEditCancel}
            className="h-7 rounded-full px-2.5 text-[11.5px] font-medium text-muted-foreground hover:text-foreground">
            {t("common.cancel")}
          </Button>
          <Button type="button" size="sm" disabled={!canSave} onClick={() => onInlineEditSave(item.id, inlineDraft)}
            className="h-7 rounded-full bg-foreground px-3 text-[11.5px] font-medium text-background hover:bg-foreground/90">
            {t("settings.actions.save")}
          </Button>
        </div>
      </div>
    );
  }

  function renderItemActions(item: QueuedPrompt) {
    const itemSending = sendingId === item.id;
    return (
      <div className="flex shrink-0 items-center gap-0.5">
        <Button {...button} size="sm" disabled={disabled || editingId !== null} aria-busy={itemSending || undefined} onClick={() => onGuide(item.id)}
          className="h-7 shrink-0 rounded-full ps-2.5 pe-3 text-[11.5px] font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground dark:hover:bg-white/[0.07]">
          <CornerDownRight className="me-1 h-3 w-3" aria-hidden />
          {guideLabel}
        </Button>
        <Button {...button} disabled={disabled || editingId !== null || (!hasComposerDraft && editDisabled)} aria-label={editLabel} title={editLabel}
          className={cn(iconClass, "hover:text-foreground")} onClick={() => handleEditClick(item)}>
          <EditIcon className="absolute inset-0 m-auto h-3.5 w-3.5" aria-hidden />
        </Button>
        <Button {...button} aria-label={deleteLabel} title={deleteLabel}
          className={cn(iconClass, "hover:text-destructive")} onClick={() => onDelete(item.id)}>
          <Trash2 className="absolute inset-0 m-auto h-3 w-3" aria-hidden />
        </Button>
      </div>
    );
  }

  function renderItemBody(item: QueuedPrompt) {
    const filenames = item.images?.map(image => image.name).filter(Boolean).join(", ");
    return (
      <>
        {renderQuotes(item)}
        <p className="whitespace-pre-wrap break-words font-medium leading-relaxed text-foreground/88">
          {item.text.trim() || filenames || "File attachment"}
        </p>
        {item.text && item.images?.length ? <p className="mt-1 break-words text-xs text-muted-foreground">{filenames}</p> : null}
      </>
    );
  }

  const single = items.length === 1 ? items[0] : null;

  return (
    <div
      role="group"
      data-state="enter"
      data-auto-paused={anyPaused ? "true" : undefined}
      data-queued-count={items.length}
      className={cn(
        "composer-status-strip relative z-20 mx-3 mt-3 overflow-hidden rounded-floating",
        "border bg-popover/90 p-1.5",
        anyPaused ? "border-dashed border-foreground/20 dark:border-white/20" : "border-black/[0.05] dark:border-white/[0.08]",
        "shadow-[0_10px_28px_rgba(15,23,42,0.07)] backdrop-blur-md",
        "dark:bg-popover/90 dark:shadow-[0_14px_34px_rgba(0,0,0,0.30)]",
      )}
      style={{ "--composer-strip-max-height": "280px" } as CSSProperties}
      aria-label={label}
    >
      <div className="flex min-w-0 items-center gap-1 px-1 pb-1">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-[11.5px] font-semibold text-foreground/75">{label}</span>
          {items.length > 1 && (
            <span data-testid="queued-prompt-count"
              className="inline-flex h-4 min-w-[1.125rem] shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] px-1 text-[10.5px] font-semibold tabular-nums leading-none text-foreground/75 dark:bg-white/10">
              {items.length}
            </span>
          )}
          {allPaused && (
            <span data-testid="queued-prompt-paused-badge"
              className="inline-flex shrink-0 items-center rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">
              {pausedLabel}
            </span>
          )}
        </span>
        {single && editingId !== single.id ? renderItemActions(single) : null}
      </div>
      {single ? (
        <div className="max-h-40 overflow-y-auto px-2 pb-1 text-[13px]" data-testid="queued-prompt-item">
          <Scrollbar compact />
          {editingId === single.id ? renderInlineEditor(single) : renderItemBody(single)}
        </div>
      ) : (
        <div className="max-h-48 overflow-y-auto px-1 pb-1 text-[13px]">
          <Scrollbar compact />
          <ul className="flex flex-col gap-1.5">
            {items.map((item, index) => {
              const isEditing = editingId === item.id;
              return (
                <li
                  key={item.id}
                  data-testid="queued-prompt-item"
                  data-auto-paused={item.autoPaused ? "true" : undefined}
                  className={cn(
                    "rounded-control border bg-background/60 px-2 py-1.5 dark:bg-white/[0.03]",
                    item.autoPaused ? "border-dashed border-foreground/20 dark:border-white/20" : "border-black/[0.05] dark:border-white/[0.07]",
                  )}
                >
                  {isEditing ? renderInlineEditor(item) : (
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 inline-flex h-4 min-w-[1.125rem] shrink-0 items-center justify-center rounded-full bg-foreground/[0.06] px-1 text-[10.5px] font-medium tabular-nums leading-none text-muted-foreground dark:bg-white/[0.08]">
                        {index + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        {item.autoPaused && !allPaused && (
                          <span data-testid="queued-prompt-paused-badge"
                            className="mb-1 inline-flex items-center rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">
                            {pausedLabel}
                          </span>
                        )}
                        {renderItemBody(item)}
                      </div>
                      {renderItemActions(item)}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

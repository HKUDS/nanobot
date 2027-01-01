import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Quote, X } from "@/icons";
import { quoteItems, type DraftQuote, type DraftQuotes } from "@/lib/composer-draft";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";

interface ComposerQuotesProps {
  value: DraftQuotes;
  onChange: (value: DraftQuotes) => void;
  onReveal?: (item: DraftQuote) => void;
}

export function ComposerQuotes({ value, onChange, onReveal }: ComposerQuotesProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const items = quoteItems(value);
  const multiple = items.length > 1;
  const remove = t("thread.composer.removeQuotedContext");
  return (
    <div className="mx-3 mt-3 min-w-0 border-s-2 border-muted-foreground/25 ps-3 text-reading-small text-muted-foreground"
      aria-label={t("thread.composer.quotedContext")}>
      {items.length > 3 && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="flex h-7 items-center gap-2 hover:text-foreground">
          <Quote className="size-3.5" aria-hidden />
          {t("message.quoteCount", { count: items.length })}
          <ChevronDown className={cn("size-3.5", expanded && "rotate-180")} aria-hidden />
        </button>
      )}
      {(items.length <= 3 || expanded) && (
        <div className="max-h-[min(25dvh,10rem)] overflow-y-auto overscroll-contain">
          <Scrollbar compact />
          {items.map((item, index) => (
            <div className="flex items-center gap-2" key={item.source ? `${item.source.unit}:${item.source.start}:${item.source.end}` : index}>
              {multiple ? <span className="tabular-nums">[{index + 1}]</span> : <Quote className="size-3.5 shrink-0" aria-hidden />}
              <button type="button" disabled={!item.source || !onReveal} onClick={() => onReveal?.(item)}
                className={cn("min-h-7 min-w-0 flex-1 text-start enabled:hover:text-foreground", multiple ? "truncate" : "line-clamp-2")}>
                {item.text}
              </button>
              <button type="button" aria-label={multiple ? `${remove} ${index + 1}` : remove}
                className="touch-target grid size-7 shrink-0 place-items-center rounded-full hover:text-foreground"
                onClick={() => onChange(multiple ? items.filter(other => other !== item) : null)}>
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

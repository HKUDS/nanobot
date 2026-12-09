import { useEffect, useState, type ComponentPropsWithRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { flushSync } from "react-dom";
import type { KeyboardEvent, MouseEventHandler } from "react";
import { Search, X } from "@/icons";
import { SearchInput } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export function IconSearchField({ inputRef, containerClassName, className, placeholder, onClear, clearLabel, ...props }: Omit<ComponentPropsWithRef<typeof SearchInput>, "ref"> & {
  placeholder: string; inputRef?: ComponentPropsWithRef<typeof SearchInput>["ref"]; containerClassName?: string;
  onClear?: MouseEventHandler<HTMLButtonElement>; clearLabel?: string;
}) {
  const { t } = useTranslation();
  const clearName = clearLabel ?? t("common.clearSearch");
  const showClear = Boolean(onClear && props.value);
  return <div className={cn("relative min-w-0 flex-1", containerClassName)}>
    <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
    <SearchInput ref={inputRef} aria-label={placeholder} placeholder={placeholder} {...props} className={cn("ps-9", onClear && "pe-9", className)} />
    {showClear ? (
      <button
        type="button"
        aria-label={clearName}
        onClick={onClear}
        className="absolute end-0.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:size-12 [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2 [@media(pointer:coarse)]:after:content-['']"
      >
        <X aria-hidden className="h-3.5 w-3.5" />
      </button>
    ) : null}
  </div>;
}

/** Keep the controlled field immediate, but never filter intermediate IME text. */
export function useSettledSearch(value: string, delayMs = 250) {
  const [settled, setSettled] = useState(value);
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    if (composing) return;
    if (!value) { setSettled(""); return; }
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, composing, delayMs]);
  const query = !composing && !value ? "" : settled;
  return { query, pending: composing || value !== query, inputProps: {
    // Explicit keyboard navigation commits the draft before the list handles the key.
    onKeyDownCapture: (event: KeyboardEvent<HTMLInputElement>) => {
      if (!composing && !event.nativeEvent.isComposing && value !== query && ["Enter", "ArrowDown", "ArrowUp", "Tab"].includes(event.key)) {
        flushSync(() => setSettled(value));
      }
    },
    onBlur: () => setComposing(false),
    onCompositionStart: () => setComposing(true), onCompositionEnd: () => setComposing(false),
  } };
}

export function SearchSummary({ query, count, pending = false }: { query: string; count: number; pending?: boolean }) {
  const { t } = useTranslation();
  return <span role="status" aria-atomic="true" className="sr-only">
    {query.trim() && !pending ? t("common.searchResultCount", { count }) : null}
  </span>;
}

/** Literal matches only: never rewrite the source text, identifiers or their casing. */
export function SearchMark({ text, query }: { text: string; query: string | readonly string[] }) {
  const terms = (typeof query === "string" ? [query] : query).map(term => term.trim()).filter(Boolean);
  if (!terms.length) return <>{text}</>;
  const literal = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return <>{text.split(new RegExp(`(${literal})`, "giu")).map((part, index) => index % 2
    ? <mark key={index} className="rounded-sm bg-accent text-accent-foreground underline decoration-current">{part}</mark> : part)}</>;
}

export function ClearSearch({ onClick, icon = false, label, tabIndex }: { onClick: MouseEventHandler<HTMLButtonElement>; icon?: boolean; label?: string; tabIndex?: number }) {
  const { t } = useTranslation();
  const name = label ?? t("common.clearSearch");
  return <button type="button" aria-label={icon ? name : undefined} tabIndex={tabIndex}
    onClick={onClick} className={`inline-flex min-h-11 shrink-0 items-center justify-center rounded-md text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(pointer:coarse)]:min-h-12 ${icon ? "w-11 hover:bg-muted [@media(pointer:coarse)]:w-12" : "px-2 underline underline-offset-4"}`}>
    {icon ? <X aria-hidden className="h-4 w-4" /> : name}
  </button>;
}

export function DialogSearchRow({ inputRef, label, onClear, hasResults, placeholder = label, ...props }: Omit<ComponentPropsWithRef<"input">, "ref"> & {
  inputRef: RefObject<HTMLInputElement>; label: string; onClear: MouseEventHandler<HTMLButtonElement>; hasResults: boolean;
}) {
  return <div className="session-search-input flex h-[52px] shrink-0 items-center gap-3 border-b border-border/45 px-4 dark:border-white/[0.07]">
    <Search aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground/70" />
    <input {...props} ref={inputRef} aria-label={label} placeholder={placeholder}
      className="touch-text-input h-full min-w-0 flex-1 bg-transparent text-reading text-foreground placeholder:text-foreground focus:[outline:0] forced-colors:focus-visible:[outline:auto]" />
    {props.value ? <ClearSearch icon tabIndex={hasResults ? -1 : undefined} onClick={onClear} /> : null}
  </div>;
}

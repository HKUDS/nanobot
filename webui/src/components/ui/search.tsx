import { useEffect, useState, type ComponentPropsWithRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { flushSync } from "react-dom";
import type { KeyboardEvent } from "react";
import { Search, X } from "@/icons";

/** Keep the controlled field immediate, but never filter intermediate IME text. */
export function useSettledSearch(value: string) {
  const [settled, setSettled] = useState(value);
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    if (composing) return;
    if (!value) { setSettled(""); return; }
    const timer = window.setTimeout(() => setSettled(value), 250);
    return () => window.clearTimeout(timer);
  }, [value, composing]);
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

export function ClearSearch({ onClick, icon = false, label }: { onClick: () => void; icon?: boolean; label?: string }) {
  const { t } = useTranslation();
  const name = label ?? t("common.clearSearch");
  return <button type="button" aria-label={icon ? name : undefined} tabIndex={icon ? -1 : undefined}
    onClick={onClick} className={`inline-flex min-h-11 shrink-0 items-center justify-center rounded-md text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(pointer:coarse)]:min-h-12 ${icon ? "w-11 hover:bg-muted [@media(pointer:coarse)]:w-12" : "px-2 underline underline-offset-4"}`}>
    {icon ? <X aria-hidden className="h-4 w-4" /> : name}
  </button>;
}

export function DialogSearchRow({ inputRef, label, onClear, ...props }: Omit<ComponentPropsWithRef<"input">, "ref"> & {
  inputRef: RefObject<HTMLInputElement>; label: string; onClear: () => void;
}) {
  return <div className="session-search-input flex min-h-[52px] shrink-0 items-center gap-2 border-b border-border/45 px-3 pe-12 py-1">
    <label className="flex min-w-0 flex-1 items-center gap-2 border-b-2 border-transparent has-[:focus-visible]:border-ring/70">
      <Search aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1"><span className="block text-caption text-muted-foreground">{label}</span>
        <input {...props} ref={inputRef} className="touch-text-input block h-8 w-full bg-transparent text-reading text-foreground placeholder:text-foreground focus:[outline:0]" />
      </span>
    </label>
    {props.value ? <ClearSearch icon onClick={onClear} /> : null}
  </div>;
}

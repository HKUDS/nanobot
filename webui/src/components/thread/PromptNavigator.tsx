import { DialogSearchRow, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { PromptNavigationIcon } from "@/icons";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  type PromptAnchor,
  userPromptAnchors,
} from "@/components/thread/promptNavigation";
import { fmtDateTime } from "@/lib/format-time";
import { matchMessagePreview } from "@/lib/loaded-message-search";
import type { UIMessage } from "@/lib/types";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";
import { hasOpenDialogSurface } from "@/lib/dom-overlays";

interface PromptNavigatorProps {
  messages: UIMessage[];
  historyMessages?: UIMessage[];
  prompts?: PromptAnchor[];
  onJumpToPrompt: (promptId: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  shortcutEnabled?: boolean;
  hideTrigger?: boolean;
}

type NavigationRow = Pick<PromptAnchor, "id" | "label" | "preview" | "createdAt"> & { loaded?: boolean };

const ROW_HEIGHT = 64;

export function PromptNavigator({
  messages,
  historyMessages,
  prompts: suppliedPrompts,
  onJumpToPrompt,
  onJumpToMessage = onJumpToPrompt,
  shortcutEnabled = true,
  hideTrigger = false,
}: PromptNavigatorProps) {
  const { i18n, t } = useTranslation();
  const listboxId = useId();
  const prompts = useMemo(() => suppliedPrompts ?? userPromptAnchors(messages), [suppliedPrompts, messages]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const [listTop, setListTop] = useState(0);
  const [highlighted, setHighlighted] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const openNavigator = (requireVisibleAria = true) => {
      if (!shortcutEnabled || !prompts.length) return;
      const hostNode = triggerRef.current ?? anchorRef.current?.parentElement ?? null;
      const hiddenSelector = requireVisibleAria ? "[hidden], [aria-hidden=true]" : "[hidden]";
      if (!open && (hostNode?.closest(hiddenSelector) || hasOpenDialogSurface())) return;
      setListTop(0); setOpen(true);
      inputRef.current?.focus(); inputRef.current?.select();
    };
    const onOpenAction = () => openNavigator(false);
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing
        || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f") return;
      if (!shortcutEnabled || !prompts.length) return;
      const hostNode = triggerRef.current ?? anchorRef.current?.parentElement ?? null;
      if (!open && (hostNode?.closest("[hidden], [aria-hidden=true]") || hasOpenDialogSurface())) return;
      event.preventDefault();
      openNavigator(true);
    };
    window.addEventListener("keydown", keyDown);
    window.addEventListener("nanobot:open-prompt-navigator", onOpenAction);
    return () => {
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("nanobot:open-prompt-navigator", onOpenAction);
    };
  }, [shortcutEnabled, prompts.length, open]);
  useEffect(() => { if (open) { setQuery(""); setHighlighted(0); setListTop(0); } }, [open]);

  const search = useSettledSearch(query);
  const filteredPrompts = useMemo<NavigationRow[]>(() => {
    const needle = search.query.trim().toLowerCase();
    if (!open || !needle) return prompts;
    // A history window can overlap the live tail. Prefer the same window as openSearch.
    const hits = new Map<string, NavigationRow>();
    const inputs = new Set<string>();
    const matched = ({ id, inputId }: Pick<PromptAnchor, "id" | "inputId">) =>
      hits.has(id) || (inputId && inputs.has(inputId));
    for (const group of [historyMessages ?? [], messages]) {
      for (const message of group) {
        if (matched(message)) continue;
        const preview = matchMessagePreview(message, needle, 12);
        if (!preview) continue;
        if (message.inputId) inputs.add(message.inputId);
        hits.set(message.id, { id: message.id, label: preview, preview, createdAt: message.createdAt, loaded: true });
      }
    }
    // Keep directory matches navigable even when their full messages aren't loaded.
    const indexed = prompts.filter(prompt => !matched(prompt)
      && `${prompt.label}\n${prompt.preview}`.toLowerCase().includes(needle));
    return [...indexed, ...hits.values()];
  }, [open, prompts, search.query, historyMessages, messages]);
  const firstRow = Math.max(0, Math.floor(listTop / ROW_HEIGHT) - 2);
  const lastRow = firstRow + Math.ceil(window.innerHeight / ROW_HEIGHT) + 5;
  const activeOptionId = filteredPrompts[highlighted] && highlighted >= firstRow && highlighted < lastRow
    ? `${listboxId}-option-${highlighted}`
    : undefined;

  if (prompts.length === 0) return null;

  const scrollRowIntoView = (index: number) => {
    const list = listRef.current;
    if (!list) return;
    const rowTop = index * ROW_HEIGHT;
    const rowBottom = rowTop + ROW_HEIGHT;
    const style = getComputedStyle(list);
    const paddingTop = Number.parseFloat(style.paddingTop) || 0;
    const paddingBottom = Number.parseFloat(style.paddingBottom) || 0;
    const viewportHeight = list.clientHeight - paddingTop - paddingBottom;
    if (viewportHeight <= 0) {
      list.scrollTop = rowTop;
      setListTop(rowTop);
      return;
    }
    if (rowTop < list.scrollTop) {
      list.scrollTop = rowTop;
      setListTop(rowTop);
    } else if (rowBottom > list.scrollTop + viewportHeight) {
      const nextTop = Math.max(0, rowBottom - viewportHeight);
      list.scrollTop = nextTop;
      setListTop(nextTop);
    }
  };

  const changeQuery = (value: string) => {
    setQuery(value); setListTop(0); setHighlighted(0);
    if (listRef.current) listRef.current.scrollTop = 0;
    if (!value) inputRef.current?.focus({ preventScroll: true });
  };

  const jump = (row: NavigationRow) => {
    setOpen(false);
    if (row.loaded) onJumpToMessage(row.id);
    else onJumpToPrompt(row.id);
  };

  return (
    <>
      {hideTrigger ? (
        <span ref={anchorRef} data-prompt-navigator-available="true" className="hidden" aria-hidden />
      ) : (
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="icon"
          data-prompt-navigator-trigger
          data-prompt-navigator-available="true"
          className={cn(
            "host-no-drag h-8 w-8 rounded-control text-muted-foreground/80",
            "hover:text-foreground",
          )}
          aria-label={t("thread.promptNavigator.open")}
          aria-keyshortcuts="Control+F Meta+F"
          onClick={() => { setListTop(0); setOpen(true); }}
        >
          <PromptNavigationIcon className="h-4 w-4" />
        </Button>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          placement="top"
          showCloseButton={false}
          onEscapeKeyDown={event => { if (event.isComposing || event.keyCode === 229) event.preventDefault(); }}
          overlayClassName="bg-black/20 backdrop-blur-[2px] dark:bg-black/45"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = openerRef.current?.isConnected ? openerRef.current : triggerRef.current;
            target?.focus({ preventScroll: true });
          }}
          className="session-search-dialog flex max-h-[min(36rem,calc(100dvh-min(11vh,5.5rem)-2rem))] w-[calc(100vw-2rem)] max-w-[40rem] flex-col gap-0 overflow-hidden border border-border/55 p-0 shadow-[0_24px_70px_-12px_rgba(15,23,42,0.22)] dark:border-white/[0.09] dark:shadow-[0_24px_70px_-12px_rgba(0,0,0,0.6)]"
        >
            <DialogTitle className="sr-only">
              {t("thread.promptNavigator.title")}
            </DialogTitle>
            <DialogSearchRow inputRef={inputRef} value={query} {...search.inputProps}
                role="combobox"
                aria-expanded={filteredPrompts.length > 0}
                aria-controls={listboxId}
                aria-autocomplete="list"
                aria-activedescendant={activeOptionId}
                label={t("thread.promptNavigator.search")} hasResults={filteredPrompts.length > 0} onClear={() => changeQuery("")}
                onChange={event => changeQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || search.pending) return;
                  if (event.key === "Enter" && filteredPrompts[highlighted]) { event.preventDefault(); jump(filteredPrompts[highlighted]); }
                  if ((event.key === "ArrowDown" || event.key === "ArrowUp") && filteredPrompts.length) {
                    event.preventDefault();
                    const next = (highlighted + (event.key === "ArrowDown" ? 1 : -1) + filteredPrompts.length) % filteredPrompts.length;
                    setHighlighted(next);
                    scrollRowIntoView(next);
                  }
                }}
            />
            <SearchSummary query={search.query} pending={search.pending} count={filteredPrompts.length} />

          <div
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label={search.query.trim() ? t("thread.promptNavigator.search") : t("thread.promptNavigator.title")}
            aria-busy={search.pending}
            className={cn(
              "min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2",
              filteredPrompts.length > 6 && "[mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)]",
            )}
            onScroll={(event) => setListTop(event.currentTarget.scrollTop)}
            onKeyDown={(event) => {
              const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-prompt-row]");
              if (!button || !listRef.current) return;
              const index = Number(button.dataset.promptRow);
              let next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: filteredPrompts.length - 1 }[event.key];
              if (event.key === "Tab") {
                if (!event.shiftKey && index === lastRow - 1) next = index + 1;
                if (event.shiftKey && index === firstRow && firstRow > 0) next = index - 1;
              }
              if (next === undefined || next < 0 || next >= filteredPrompts.length) return;
              event.preventDefault();
              setHighlighted(next);
              scrollRowIntoView(next);
              requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(`[data-prompt-row="${next}"]`)?.focus());
            }}>
            <Scrollbar compact />
            {filteredPrompts.length > 0 ? (
              <div role="presentation" style={{ paddingTop: firstRow * ROW_HEIGHT, paddingBottom: Math.max(0, filteredPrompts.length - lastRow) * ROW_HEIGHT }}>
                {filteredPrompts.slice(firstRow, lastRow).map((prompt, offset) => (
                  <PromptNavigatorRow
                    key={prompt.id}
                    id={`${listboxId}-option-${firstRow + offset}`}
                    row={firstRow + offset}
                    highlighted={highlighted === firstRow + offset}
                    onHighlight={() => setHighlighted(firstRow + offset)}
                    locale={i18n.resolvedLanguage || i18n.language}
                    query={search.query} prompt={prompt}
                    onJump={jump}
                  />
                ))}
              </div>
            ) : (
              <p className="px-2 py-7 text-center text-ui text-muted-foreground">{t("thread.promptNavigator.noResults")}</p>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

interface PromptNavigatorRowProps {
  id: string;
  row: number;
  query: string;
  locale: string;
  onJump: (row: NavigationRow) => void;
  prompt: NavigationRow;
  highlighted: boolean;
  onHighlight: () => void;
}

function PromptNavigatorRow({
  id,
  row,
  locale,
  onJump,
  prompt,
  query,
  highlighted,
  onHighlight,
}: PromptNavigatorRowProps) {
  const { t } = useTranslation();
  const timestamp = fmtDateTime(prompt.createdAt, locale);
  return (
    <button
      id={id}
      type="button"
      role="option"
      aria-selected={highlighted}
      data-prompt-row={row}
      className={cn(
        "h-16 w-full overflow-hidden rounded-xl px-2 py-2 text-left transition-colors",
        "hover:bg-foreground/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.04]",
        highlighted && "bg-foreground/[0.055] dark:bg-white/[0.07]",
      )}
      aria-label={t("thread.promptNavigator.jumpTo", { label: prompt.label })}
      onClick={() => onJump(prompt)}
      onFocus={onHighlight}
      onMouseEnter={onHighlight}
    >
      <div className="truncate text-control-label text-foreground">
        <SearchMark text={prompt.preview || prompt.label} query={query} />
      </div>
      {timestamp ? (
        <div className="mt-1 text-caption text-muted-foreground/75">
          {timestamp}
        </div>
      ) : null}
    </button>
  );
}

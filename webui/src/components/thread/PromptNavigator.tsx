import { DialogSearchRow, SearchMark, SearchSummary } from "@/components/ui/search";
import { PromptNavigationIcon } from "@/icons";
import { memo, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { findPromptElement, type PromptAnchor, userPromptAnchors } from "@/components/thread/promptNavigation";
import { fmtDateTime } from "@/lib/format-time";
import { loadedMessageMatches } from "@/lib/loaded-message-search";
import type { SearchMessageTarget } from "@/lib/api";
import { useHistorySearch, useHistorySearchInput } from "@/hooks/useHistorySearch";
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
import type { UIMessage } from "@/lib/types";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";
import { hasOpenDialogSurface } from "@/lib/dom-overlays";
import { useWorkspaceCommand } from "@/hooks/useWorkspaceCommand";
import { matchShortcut, shortcutAria } from "@/lib/shortcuts";

interface PromptNavigatorProps {
  messages: UIMessage[];
  messageCache?: ThreadMessageCache;
  historyKey?: string;
  prompts?: PromptAnchor[];
  conversationElement?: HTMLElement | null;
  onJumpToPrompt: (promptId: string) => void;
  chatId?: string;
  getToken?: () => string;
  onJumpToMessage?: (target: SearchMessageTarget) => void;
  shortcutEnabled?: boolean;
  hideTrigger?: boolean;
}

type NavigationRow = Pick<PromptAnchor, "id" | "label" | "preview" | "createdAt"> & { target?: SearchMessageTarget };

const noSubscription = () => () => {};
const ROW_HEIGHT = 64;
const EMPTY_PROMPTS: PromptAnchor[] = [];

export const PromptNavigator = memo(function PromptNavigator({
  messages, prompts: suppliedPrompts, conversationElement, onJumpToPrompt, chatId, getToken, onJumpToMessage,
  shortcutEnabled = true, hideTrigger = false, messageCache, historyKey,
}: PromptNavigatorProps) {
  const { i18n, t } = useTranslation();
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const prompts = useMemo(
    () => suppliedPrompts ?? (open ? userPromptAnchors(messages) : EMPTY_PROMPTS),
    [open, suppliedPrompts, messages],
  );
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const [listTop, setListTop] = useState(0);
  const [highlighted, setHighlighted] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const destinationRef = useRef<string | null>(null);
  const available = !!suppliedPrompts?.length || messages.length > 0;
  const bound = useWorkspaceCommand("find", shortcutEnabled && available ? () => setOpen(true) : undefined);

  useEffect(() => {
    if (!shortcutEnabled || !available) return;
    const openNavigator = (event?: KeyboardEvent) => {
      const host = triggerRef.current ?? anchorRef.current?.parentElement;
      const hidden = event ? "[hidden], [aria-hidden=true]" : "[hidden]";
      if (!open && (host?.closest(hidden) || hasOpenDialogSurface())) return;
      event?.preventDefault();
      setListTop(0);
      setOpen(true);
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    const onOpenAction = () => openNavigator();
    const keyDown = (event: KeyboardEvent) => {
      if (matchShortcut(event) === "find") openNavigator(event);
    };
    // The open dialog owns repeat finds. Standalone navigators don't have a workspace binding.
    if (open || !bound) window.addEventListener("keydown", keyDown);
    window.addEventListener("nanobot:open-prompt-navigator", onOpenAction);
    return () => {
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("nanobot:open-prompt-navigator", onOpenAction);
    };
  }, [shortcutEnabled, available, open, bound]);
  useEffect(() => { if (!open) { setQuery(""); setHighlighted(0); setListTop(0); } }, [open]);

  const search = useHistorySearchInput(query);
  const needle = open ? search.query : "";
  const scoped = !!chatId && !!getToken;
  const history = useHistorySearch(scoped && !search.pending ? getToken : undefined, needle, chatId ?? "");
  // Streaming text bypasses the shell. Like global search, read the latest
  // loaded window only while there is a local query to match.
  const cache = needle && historyKey ? messageCache : undefined;
  const searchable = useSyncExternalStore(cache?.subscribe ?? noSubscription,
    () => (historyKey && cache?.readLoadedMessages(historyKey)[0]) || messages);
  const filteredPrompts = useMemo<NavigationRow[]>(() => {
    if (!needle) return prompts;
    const hits = new Map<string, NavigationRow>();
    const local = loadedMessageMatches([searchable], needle, { lead: 12, liveOnly: scoped });
    for (const hit of [...local, ...(history.matches ?? [])]) {
      hits.set(hit.messageId, { id: hit.messageId, label: hit.preview, preview: hit.preview,
        createdAt: hit.createdAt ?? 0, target: { ...hit, query: needle } });
    }
    return [...hits.values()];
  }, [needle, prompts, scoped, history.matches, searchable]);
  const firstRow = Math.max(0, Math.floor(listTop / ROW_HEIGHT) - 2);
  const lastRow = firstRow + Math.ceil(window.innerHeight / ROW_HEIGHT) + 5;
  const count = filteredPrompts.length;
  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const activeOptionId = highlighted >= firstRow && highlighted < Math.min(lastRow, count) ? optionId(highlighted) : undefined;

  if (!available) return null;

  const highlight = (index: number, focus = false) => {
    setHighlighted(index);
    const list = listRef.current;
    if (!list) return;
    const top = index * ROW_HEIGHT;
    const style = getComputedStyle(list);
    const height = list.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
    const bottom = top + ROW_HEIGHT - height;
    const next = height <= 0 || top < list.scrollTop ? top : bottom > list.scrollTop ? Math.max(0, bottom) : null;
    if (next !== null) {
      list.scrollTop = next;
      setListTop(next);
    }
    if (focus) requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(`[data-prompt-row="${index}"]`)?.focus());
  };

  const changeQuery = (value: string) => {
    setQuery(value); setListTop(0); setHighlighted(0);
    if (listRef.current) listRef.current.scrollTop = 0;
    if (!value) inputRef.current?.focus({ preventScroll: true });
  };

  const jump = (row: NavigationRow) => {
    setOpen(false);
    if (row.target && onJumpToMessage) onJumpToMessage(row.target);
    else {
      destinationRef.current = row.id;
      onJumpToPrompt(row.id);
    }
  };

  const renderRow = (prompt: NavigationRow, offset: number) => {
    const index = firstRow + offset;
    const selected = highlighted === index;
    const timestamp = fmtDateTime(prompt.createdAt, i18n.resolvedLanguage || i18n.language);
    const select = () => setHighlighted(index);
    return <button key={prompt.id} id={optionId(index)} type="button" role="option" data-prompt-row={index}
      aria-selected={selected} aria-label={t("thread.promptNavigator.jumpTo", { label: prompt.label })}
      className={cn(
        "h-16 w-full overflow-hidden rounded-xl px-2 py-2 text-left transition-colors",
        "hover:bg-foreground/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.04]",
        selected && "bg-foreground/[0.055] dark:bg-white/[0.07]",
      )}
      onClick={() => jump(prompt)} onFocus={select} onMouseEnter={select}>
      <div className="truncate text-control-label text-foreground">
        <SearchMark text={prompt.preview || prompt.label} query={search.query} />
      </div>
      {timestamp && <div className="mt-1 text-caption text-muted-foreground/75">{timestamp}</div>}
    </button>;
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
          aria-keyshortcuts={shortcutAria("find")}
          onClick={() => { setListTop(0); setOpen(true); }}
        >
          <PromptNavigationIcon className="h-4 w-4" />
        </Button>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          placement="top"
          showCloseButton={false}
          {...(!open ? { inert: "" } : {})}
          onEscapeKeyDown={event => { if (event.isComposing || event.keyCode === 229) event.preventDefault(); }}
          overlayClassName="bg-black/20 backdrop-blur-[2px] dark:bg-black/45"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            if (document.activeElement?.closest("[data-search-hit-id]")) return event.preventDefault();
            event.preventDefault();
            const id = destinationRef.current;
            destinationRef.current = null;
            const row = id && conversationElement ? findPromptElement(conversationElement, id) : null;
            const destination = row?.querySelector<HTMLElement>("[data-user-text-bubble]") ?? row;
            // Make only the chosen message focusable, and only until the user moves on.
            if (destination) {
              destination.tabIndex = -1;
              destination.addEventListener("blur", () => destination.removeAttribute("tabindex"), { once: true });
            }
            const opener = openerRef.current?.isConnected ? openerRef.current : triggerRef.current;
            (destination ?? opener)?.focus({ preventScroll: true });
          }}
          className="session-search-dialog flex max-h-[min(36rem,calc(100dvh-min(11vh,5.5rem)-2rem))] w-[calc(100vw-2rem)] max-w-[40rem] flex-col gap-0 overflow-hidden border border-border/55 p-0 shadow-[0_24px_70px_-12px_rgba(15,23,42,0.22)] dark:border-white/[0.09] dark:shadow-[0_24px_70px_-12px_rgba(0,0,0,0.6)]"
        >
            <DialogTitle className="sr-only">
              {t("thread.promptNavigator.title")}
            </DialogTitle>
            <DialogSearchRow inputRef={inputRef} value={query} maxLength={256} {...search.inputProps}
                role="combobox"
                aria-expanded={filteredPrompts.length > 0}
                aria-controls={listboxId}
                aria-autocomplete="list"
                aria-activedescendant={activeOptionId}
                label={t("thread.promptNavigator.search")} hasResults={filteredPrompts.length > 0} onClear={() => changeQuery("")}
                onChange={event => changeQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                  // The field can accept keys before the dialog has registered its dismiss layer.
                  if (event.key === "Escape") { event.preventDefault(); setOpen(false); return; }
                  if (search.pending) return;
                  if (event.key === "Enter" && filteredPrompts[highlighted]) { event.preventDefault(); jump(filteredPrompts[highlighted]); }
                  if ((event.key === "ArrowDown" || event.key === "ArrowUp") && count) {
                    event.preventDefault();
                    highlight((highlighted + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
                  }
                }}
            />
            <SearchSummary query={search.query} pending={search.pending || history.pending || !!history.error} count={filteredPrompts.length} />
            <ToastViewport surface="catalog">
              {history.error && <PersistentToast tone="error" message={t("message.agentActivity.searchFailedPlain")}
                detail={history.error} action={{ label: t("common.retry"), run: () => { inputRef.current?.focus(); history.retry(); } }} />}
            </ToastViewport>

          <div
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label={search.query ? t("thread.promptNavigator.search") : t("thread.promptNavigator.title")}
            aria-busy={search.pending || history.pending}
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
              if (next === undefined || next < 0 || next >= count) return;
              event.preventDefault();
              highlight(next, true);
            }}>
            <Scrollbar compact />
            {count > 0 ? (
              <div role="presentation" style={{ paddingTop: firstRow * ROW_HEIGHT, paddingBottom: Math.max(0, count - lastRow) * ROW_HEIGHT }}>
                {filteredPrompts.slice(firstRow, lastRow).map(renderRow)}
              </div>
            ) : !history.error && (
              <p className="px-2 py-7 text-center text-ui text-muted-foreground">
                {history.pending ? t("message.agentActivity.searchingPlain") : t("thread.promptNavigator.noResults")}
              </p>
            )}
          </div>
          {history.more && <Button variant="ghost" onClick={() => {
            inputRef.current?.focus({ preventScroll: true });
            history.more?.();
          }}>{t("common.more")}</Button>}
        </DialogContent>
      </Dialog>
    </>
  );
});

import { DialogSearchRow, SearchMark, SearchSummary } from "@/components/ui/search";
import { ChevronDown, ChevronUp, PromptNavigationIcon } from "@/icons";
import { memo, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { findMessageElement, type PromptAnchor, userPromptAnchors } from "@/components/thread/promptNavigation";
import { fmtDateTime } from "@/lib/format-time";
import { countSubstringMatches, loadedMessageMatches, visibleConversationMessages } from "@/lib/loaded-message-search";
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
  onPreviewMatch?: (target: SearchMessageTarget | null, allowColdLoad?: boolean) => void;
  shortcutEnabled?: boolean;
  hideTrigger?: boolean;
}

type NavigationRow = Pick<PromptAnchor, "id" | "label" | "preview" | "createdAt"> & {
  target?: SearchMessageTarget;
  occurrences?: number;
};
type NavigatorScope = "all" | "user";

const noSubscription = () => () => {};
const ROW_HEIGHT = 64;
const EMPTY_PROMPTS: PromptAnchor[] = [];

export const PromptNavigator = memo(function PromptNavigator({
  messages, prompts: suppliedPrompts, conversationElement, onJumpToPrompt, chatId, getToken, onJumpToMessage,
  onPreviewMatch, shortcutEnabled = true, hideTrigger = false, messageCache, historyKey,
}: PromptNavigatorProps) {
  const { i18n, t } = useTranslation();
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<NavigatorScope>("all");
  const prompts = useMemo(
    () => suppliedPrompts ?? (open ? userPromptAnchors(messages) : EMPTY_PROMPTS),
    [open, suppliedPrompts, messages],
  );
  const allConversationRows = useMemo<NavigationRow[]>(() => {
    if (!open) return EMPTY_PROMPTS;
    const loaded = visibleConversationMessages(messages);
    const promptById = new Map(prompts.map(prompt => [prompt.id, prompt]));
    const loadedIds = new Set(loaded.map(message => message.id));
    const rows: NavigationRow[] = [];
    for (const prompt of prompts) {
      if (!loadedIds.has(prompt.id)) rows.push(prompt);
    }
    for (const message of loaded) {
      const existing = promptById.get(message.id);
      if (existing) {
        rows.push(existing);
        continue;
      }
      const text = message.content.replace(/\n{3,}/g, "\n\n").trim();
      const fallback = text ? "" : t("thread.promptNavigator.promptFallback", { index: rows.length + 1 });
      const compact = text.replace(/\s+/g, " ");
      const label = compact.length > 80 ? `${compact.slice(0, 77)}...` : compact || fallback;
      const preview = text.length > 320 ? `${text.slice(0, 317)}...` : text || fallback;
      rows.push({ id: message.id, label, preview, createdAt: message.createdAt });
    }
    return rows;
  }, [open, messages, prompts, t]);
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const [listTop, setListTop] = useState(0);
  const [highlighted, setHighlighted] = useState(0);
  const [activeOccurrence, setActiveOccurrence] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const destinationRef = useRef<string | null>(null);
  const closingForNativeFindRef = useRef(false);
  const committedJumpRef = useRef(false);
  const previewRef = useRef<{ id: string; query: string; occurrenceIndex: number } | null>(null);
  const available = !!suppliedPrompts?.length || messages.length > 0;
  const bound = useWorkspaceCommand("find", shortcutEnabled && available ? () => setOpen(true) : undefined);

  useEffect(() => {
    if (!shortcutEnabled || !available) return;
    const openNavigator = (event?: KeyboardEvent) => {
      if (event && open && document.activeElement === inputRef.current) {
        // Second Ctrl/Cmd+F while search input is already focused: let native browser Find open.
        closingForNativeFindRef.current = true;
        setOpen(false);
        return;
      }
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
  useEffect(() => {
    if (!open) {
      if (!committedJumpRef.current && previewRef.current) onPreviewMatch?.(null);
      committedJumpRef.current = false;
      previewRef.current = null;
      setQuery("");
      setScope("all");
      setHighlighted(0);
      setActiveOccurrence(0);
      setListTop(0);
    }
  }, [open, onPreviewMatch]);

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
    if (!needle) return scope === "user" ? prompts : allConversationRows;
    const loaded = visibleConversationMessages(searchable);
    const loadedById = new Map(loaded.map(message => [message.id, message]));
    const userIds = new Set<string>(prompts.map(prompt => prompt.id));
    for (const message of loaded) {
      if (message.role === "user") userIds.add(message.id);
    }
    const hits = new Map<string, NavigationRow>();
    const local = loadedMessageMatches([searchable], needle, { lead: 12, liveOnly: scoped });
    for (const hit of [...local, ...(history.matches ?? [])]) {
      if (scope === "user" && !userIds.has(hit.messageId)) continue;
      const loadedMsg = loadedById.get(hit.messageId);
      const occurrences = loadedMsg ? Math.max(1, countSubstringMatches(loadedMsg.content, needle)) : 1;
      hits.set(hit.messageId, {
        id: hit.messageId,
        label: hit.preview,
        preview: hit.preview,
        createdAt: hit.createdAt ?? 0,
        occurrences,
        target: { ...hit, query: needle },
      });
    }
    return [...hits.values()];
  }, [needle, scope, prompts, allConversationRows, scoped, history.matches, searchable]);

  const matchSteps = useMemo(() => {
    if (!needle) return [];
    const steps: Array<{ rowIndex: number; row: NavigationRow; occurrenceIndex: number }> = [];
    filteredPrompts.forEach((row, rowIndex) => {
      const total = Math.max(1, row.occurrences ?? 1);
      for (let occurrenceIndex = 0; occurrenceIndex < total; occurrenceIndex += 1) {
        steps.push({ rowIndex, row, occurrenceIndex });
      }
    });
    return steps;
  }, [needle, filteredPrompts]);

  const currentStepIndex = useMemo(() => {
    if (!matchSteps.length) return -1;
    const exact = matchSteps.findIndex(
      step => step.rowIndex === highlighted && step.occurrenceIndex === activeOccurrence,
    );
    if (exact >= 0) return exact;
    const firstForRow = matchSteps.findIndex(step => step.rowIndex === highlighted);
    return firstForRow >= 0 ? firstForRow : 0;
  }, [matchSteps, highlighted, activeOccurrence]);

  const activeStep = currentStepIndex >= 0 ? matchSteps[currentStepIndex] : undefined;

  useEffect(() => {
    if (!open) return;
    if (!needle || search.pending || !activeStep?.row.target) {
      if (!activeStep?.row.target && previewRef.current) {
        previewRef.current = null;
        onPreviewMatch?.(null);
      }
      return;
    }
    const nextPreview = {
      id: activeStep.row.target.messageId,
      query: needle,
      occurrenceIndex: activeStep.occurrenceIndex,
    };
    const prev = previewRef.current;
    if (prev && prev.id === nextPreview.id && prev.query === nextPreview.query
      && prev.occurrenceIndex === nextPreview.occurrenceIndex) {
      return;
    }
    previewRef.current = nextPreview;
    const target = activeStep.occurrenceIndex > 0
      ? { ...activeStep.row.target, occurrenceIndex: activeStep.occurrenceIndex }
      : activeStep.row.target;
    onPreviewMatch?.(target, false);
  }, [open, needle, search.pending, activeStep, onPreviewMatch]);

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

  const stepMatch = (delta: -1 | 1) => {
    if (!matchSteps.length) return;
    const nextIdx = (currentStepIndex + delta + matchSteps.length) % matchSteps.length;
    const next = matchSteps[nextIdx];
    setActiveOccurrence(next.occurrenceIndex);
    highlight(next.rowIndex);
    if (next.row.target) {
      previewRef.current = {
        id: next.row.target.messageId,
        query: needle,
        occurrenceIndex: next.occurrenceIndex,
      };
      const target = next.occurrenceIndex > 0
        ? { ...next.row.target, occurrenceIndex: next.occurrenceIndex }
        : next.row.target;
      onPreviewMatch?.(target, true);
    }
  };

  const changeQuery = (value: string) => {
    setQuery(value); setListTop(0); setHighlighted(0); setActiveOccurrence(0);
    if (listRef.current) listRef.current.scrollTop = 0;
    if (!value) inputRef.current?.focus({ preventScroll: true });
  };

  const changeScope = (nextScope: NavigatorScope) => {
    setScope(nextScope);
    setHighlighted(0);
    setActiveOccurrence(0);
    setListTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
    inputRef.current?.focus({ preventScroll: true });
  };

  const jump = (row: NavigationRow, occurrenceIndex = 0) => {
    committedJumpRef.current = true;
    setOpen(false);
    if (row.target && onJumpToMessage) {
      const target = occurrenceIndex > 0 ? { ...row.target, occurrenceIndex } : row.target;
      onJumpToMessage(target);
    } else {
      destinationRef.current = row.id;
      onJumpToPrompt(row.id);
    }
  };

  const renderRow = (prompt: NavigationRow, offset: number) => {
    const index = firstRow + offset;
    const selected = highlighted === index;
    const timestamp = fmtDateTime(prompt.createdAt, i18n.resolvedLanguage || i18n.language);
    const select = () => { setHighlighted(index); setActiveOccurrence(0); };
    const clickOccurrence = selected && activeStep?.rowIndex === index ? activeStep.occurrenceIndex : 0;
    return <button key={prompt.id} id={optionId(index)} type="button" role="option" data-prompt-row={index}
      aria-selected={selected} aria-label={t("thread.promptNavigator.jumpTo", { label: prompt.label })}
      className={cn(
        "h-16 w-full overflow-hidden rounded-xl px-2 py-2 text-left transition-colors",
        "hover:bg-foreground/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.04]",
        selected && "bg-foreground/[0.055] dark:bg-white/[0.07]",
      )}
      onClick={() => jump(prompt, clickOccurrence)} onFocus={select}
      onPointerMove={event => {
        if (event.pointerType === "mouse" && !selected) select();
      }}>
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
          overlayClassName={needle ? "bg-black/10 backdrop-blur-none dark:bg-black/25" : "bg-black/20 backdrop-blur-[2px] dark:bg-black/45"}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            if (closingForNativeFindRef.current) {
              closingForNativeFindRef.current = false;
              event.preventDefault();
              return;
            }
            if (document.activeElement?.closest("[data-search-hit-id]")) return event.preventDefault();
            event.preventDefault();
            const id = destinationRef.current;
            destinationRef.current = null;
            const row = id && conversationElement ? findMessageElement(conversationElement, id) : null;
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
                  if (needle && matchSteps.length && (event.key === "F3"
                    || ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "g"))) {
                    event.preventDefault();
                    stepMatch(event.shiftKey ? -1 : 1);
                    return;
                  }
                  if (event.key === "Enter" && event.shiftKey && needle && matchSteps.length) {
                    event.preventDefault();
                    stepMatch(-1);
                    return;
                  }
                  if (event.key === "Enter" && filteredPrompts[highlighted]) {
                    event.preventDefault();
                    jump(filteredPrompts[highlighted], activeStep?.rowIndex === highlighted ? activeStep.occurrenceIndex : 0);
                    return;
                  }
                  if ((event.key === "ArrowDown" || event.key === "ArrowUp") && count) {
                    event.preventDefault();
                    setActiveOccurrence(0);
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
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/50 px-3 py-1.5 text-caption text-muted-foreground">
            <div role="group" aria-label={t("thread.promptNavigator.scopeAria")} className="inline-flex items-center gap-1">
              <button
                type="button"
                aria-pressed={scope === "all"}
                onClick={() => changeScope("all")}
                className={cn(
                  "inline-flex min-h-7 items-center rounded-md px-2 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  scope === "all"
                    ? "bg-foreground/[0.08] text-foreground dark:bg-white/[0.11]"
                    : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
                )}
              >
                {t("thread.promptNavigator.scopeAll")}
              </button>
              <button
                type="button"
                aria-pressed={scope === "user"}
                onClick={() => changeScope("user")}
                className={cn(
                  "inline-flex min-h-7 items-center rounded-md px-2 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  scope === "user"
                    ? "bg-foreground/[0.08] text-foreground dark:bg-white/[0.11]"
                    : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
                )}
              >
                {t("thread.promptNavigator.scopeUser")}
              </button>
            </div>
            {needle && matchSteps.length > 0 && (
              <div className="inline-flex items-center gap-1">
                <span data-testid="prompt-navigator-match-count" className="px-1.5 tabular-nums text-caption text-muted-foreground">
                  {t("thread.promptNavigator.matchPosition", {
                    current: currentStepIndex + 1,
                    total: matchSteps.length,
                  })}
                </span>
                <button
                  type="button"
                  aria-label={t("thread.promptNavigator.previousMatch")}
                  onClick={() => stepMatch(-1)}
                  className="icon-action inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.09]"
                >
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden />
                </button>
                <button
                  type="button"
                  aria-label={t("thread.promptNavigator.nextMatch")}
                  onClick={() => stepMatch(1)}
                  className="icon-action inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.09]"
                >
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden />
                </button>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
});

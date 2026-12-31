import { type KeyboardEvent, type RefObject, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { CommandPalette, CommandsButton, ShortcutGuide } from "@/components/session/CommandPalette";
import type { Command, Commands, SearchMode } from "@/lib/shortcuts";
import { DialogSearchRow, SearchMark, SearchSummary } from "@/components/ui/search";
import { useTranslation } from "react-i18next";
import { channelPlatformLabel } from "@/channel-plugins/metadata";

import {
  AutomationProtectedBadge,
  MutedHandleBadge,
  SessionStatusDot,
} from "@/components/session/SessionVisuals";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { displayTitle, visibleSessionPreview } from "@/lib/format";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { findLoadedMessage } from "@/lib/loaded-message-search";
import { HISTORY_SEARCH_LIMIT, type MessageLocation, type SearchMessageTarget } from "@/lib/history-search";
import { useHistorySearch, useHistorySearchInput } from "@/hooks/useHistorySearch";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
import {
  formatCompactRelativeTime,
  resolveProjectIdentity,
  type SessionAttentionState,
} from "@/lib/session-intelligence";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";
import type { ChatSummary } from "@/lib/types";

type Status = "all" | "live" | "running" | "active" | "archived";
const statusAliases: [Status, string[]][] = [
  ["archived", [
    "done", "已归档", "归档", "已封存", "封存", "archivado", "archivé", "archive", "ארכיון", "arsip",
    "アーカイブ", "보관됨", "arquivado", "архив", "lưu-trữ", "arkiverad", "arkiv", "arhivēts", "zarchiwizowany",
  ]],
  ["active", ["open", "当前", "當前", "未归档", "未封存"]],
  ["running", ["运行中", "執行中", "実行中", "실행중"]],
  ["live", [
    "活跃", "活躍", "实时", "即時", "进行中", "進行中",
    "activo", "actif", "פעיל", "aktif", "진행중", "активный", "đang-mở", "aktiv", "aktīvs", "aktywny",
  ]],
  ["all", ["全部", "todos", "tous", "הכל", "semua", "すべて", "전체", "все", "tất-cả", "alla", "visi", "wszystkie"]],
];
const statuses = new Map<string, Status>(statusAliases.flatMap(([status, aliases]) =>
  [status, ...aliases].map(alias => [`is:${alias}`, status] as const),
));

const PROJECT_PREFIXES = [
  "in", "project", "项目", "專案", "proyecto", "projet",
  "פרויקט", "proyek", "プロジェクト", "프로젝트", "projeto", "проект", "dự-án", "projekt", "projekts",
];
// Only project values consume spaces. The closing quote may still be missing while typing.
const queryTokens = new RegExp(
  String.raw`(?:${PROJECT_PREFIXES.join("|")})[:：](?:"([^"]*)"?|'([^']*)'?|“([^”]*)”?|(\S+))|\S+`, "g",
);

function parseSessionSearchQuery(raw: string) {
  let status: Status | undefined;
  const projects: string[] = [];
  const terms: string[] = [];
  for (const [token, double, single, curly, plain] of raw.matchAll(queryTokens)) {
    const project = (double ?? single ?? curly ?? plain)?.trim();
    const match = statuses.get(token.replace("：", ":"));
    if (project) projects.push(project);
    else if (match) status = match;
    else terms.push(token);
  }
  const matches = (text: string) => terms.every(term => text.includes(term));
  const textQuery = terms.join(" ");
  function rank(title: string, metadata: string) {
    if (!textQuery || title === textQuery) return 0;
    if (matches(title)) return 1;
    return matches(metadata) ? 2 : 3;
  }
  return { status, projects, terms, textQuery, rank, matches };
}

interface SessionSearchDialogProps {
  open: boolean;
  mode?: SearchMode;
  onModeChange?: (mode: SearchMode) => void;
  commands?: Commands;
  topicTitle?: string;
  sessions: readonly ChatSummary[];
  temporarySessions?: readonly ChatSummary[];
  activeKey: string | null;
  loading: boolean;
  titleOverrides?: Record<string, string>;
  projectNameOverrides?: Record<string, string>;
  archivedKeys?: readonly string[];
  runningChatIds?: readonly string[];
  updatedChatIds?: readonly string[];
  recoveryChatIds?: readonly string[];
  automationCountsByKey?: ReadonlyMap<string, number> | null;
  defaultWorkspacePath?: string | null;
  messageCache?: ThreadMessageCache;
  onOpenChange: (open: boolean) => void;
  onPresenceChange?: (present: boolean) => void;
  getToken?: () => string;
  onSelect: (key: string, target?: SearchMessageTarget) => void;
}

type SessionSearchResult = ReturnType<typeof useSessionIndex>[number] & { target?: MessageLocation };

function useSessionIndex({
  sessions, temporarySessions, activeKey, titleOverrides, projectNameOverrides, defaultWorkspacePath,
  automationCountsByKey, archivedKeys, runningChatIds, updatedChatIds, recoveryChatIds,
}: SessionSearchDialogProps) {
  const { t } = useTranslation();
  return useMemo(() => {
    const archived = new Set(archivedKeys);
    const recovery = new Set(recoveryChatIds);
    const running = new Set(runningChatIds);
    const updated = new Set(updatedChatIds);
    const general = t("chat.groups.general");
    const fallback = t("chat.newChat");
    const temporaryFallback = t("temporaryChat.title");
    const titles = titleOverrides ?? {};
    const projects = projectNameOverrides ?? {};
    const temporaryIds = new Set(temporarySessions?.map(session => session.chatId));
    const entries = temporarySessions?.length
      ? [...temporarySessions, ...sessions.filter(session => !temporaryIds.has(session.chatId))]
      : sessions;
    return entries.map(session => {
      const { key, chatId, handle } = session;
      const temporary = temporaryIds.has(chatId);
      const title = temporary
        ? deriveTemporaryChatTitle(session.preview, temporaryFallback)
        : displayTitle(session, titles, fallback);
      const { name, path } = resolveProjectIdentity(session, projects, defaultWorkspacePath,
        general, platform => channelPlatformLabel(t, platform));
      const attention: SessionAttentionState = recovery.has(chatId) ? "recovery"
        : running.has(chatId) ? "running" : updated.has(chatId) && key !== activeKey ? "updated" : "idle";
      const preview = visibleSessionPreview(session.preview);
      const text = [title, name, path, handle && `@${handle.name}`, temporary ? temporaryFallback : undefined]
        .filter(Boolean).join(" ").toLowerCase();
      return {
        session, title, preview, attention, temporary,
        archived: archived.has(key),
        automationCount: automationCountsByKey?.get(key) ?? 0,
        updatedMs: Date.parse(session.updatedAt ?? session.createdAt ?? "") || 0,
        projectName: name,
        projectText: `${name} ${path ?? ""}`.toLowerCase(),
        text,
        summaryText: `${text} ${preview.toLowerCase()}`,
      };
    });
  }, [activeKey, archivedKeys, automationCountsByKey, defaultWorkspacePath, projectNameOverrides,
    recoveryChatIds, runningChatIds, sessions, t, temporarySessions, titleOverrides, updatedChatIds]);
}

const noSubscription = () => () => {};
const noRevision = () => 0;

function isCoarsePointer(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
}

export function SessionSearchDialog(props: SessionSearchDialogProps) {
  const { open, mode = "sessions", onModeChange, onOpenChange, onPresenceChange, commands, topicTitle } = props;
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const afterClose = useRef<(() => void) | null>(null);
  const contentRef = useCallback((node: HTMLDivElement | null) => onPresenceChange?.(!!node), [onPresenceChange]);
  const guideRef = useRef<HTMLButtonElement>(null);
  const previousMode = useRef(mode);
  useLayoutEffect(() => {
    if (open && mode !== previousMode.current) (inputRef.current ?? guideRef.current)?.focus({ preventScroll: true });
    previousMode.current = mode;
  }, [open, mode]);

  function execute(id: Command) {
    if (id === "search") return onModeChange?.("sessions");
    const run = commands?.[id];
    if (!run) return;
    // A picker should inherit the original opener, not a closing dialog's input.
    if (id === "find" || id === "model" || id === "thinking" || id === "access" || id === "project") {
      afterClose.current = run;
      return onOpenChange(false);
    }
    if (id !== "theme" && id !== "pin" && id !== "unpin" && id !== "copy") returnFocus.current = null;
    // Release the modal focus trap before a command focuses its destination.
    flushSync(() => onOpenChange(false));
    run();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={contentRef}
        placement="top"
        showCloseButton={false}
        {...(mode === "shortcuts" ? { "aria-describedby": undefined } : {})}
        {...(!open ? { inert: "" } : {})}
        onKeyDown={event => {
          if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Escape") {
            event.preventDefault();
            onOpenChange(false);
          } else if (mode === "shortcuts" && event.key === ">") {
            event.preventDefault();
            onModeChange?.("commands");
          }
        }}
        onEscapeKeyDown={event => { if (event.isComposing || event.keyCode === 229) event.preventDefault(); }}
        overlayClassName="bg-black/20 backdrop-blur-[2px] dark:bg-black/45"
        onOpenAutoFocus={event => {
          event.preventDefault();
          returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          (inputRef.current ?? guideRef.current)?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
          const next = afterClose.current;
          afterClose.current = null;
          next?.();
        }}
        className={cn(
          "session-search-dialog flex max-h-[min(36rem,calc(100dvh-min(11vh,5.5rem)-2rem))] w-[calc(100vw-2rem)] max-w-[40rem] flex-col gap-0 overflow-hidden border border-border/55 p-0 shadow-[0_24px_70px_-12px_rgba(15,23,42,0.22)] dark:border-white/[0.09] dark:shadow-[0_24px_70px_-12px_rgba(0,0,0,0.6)]",
          mode === "shortcuts" && "max-w-[46rem]",
        )}
      >
        {mode === "shortcuts" && onModeChange ? (
          <ShortcutGuide buttonRef={guideRef} onCommands={() => onModeChange("commands")} />
        ) : mode === "commands" && onModeChange && commands ? (
          <CommandPalette inputRef={inputRef} commands={commands} topicTitle={topicTitle} onExecute={execute} onModeChange={onModeChange} />
        ) : (
          <SessionResults {...props} inputRef={inputRef} onSelect={(key, target) => {
            returnFocus.current = null;
            if (target) props.onSelect(key, target);
            else props.onSelect(key);
          }} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SessionResults(props: SessionSearchDialogProps & { inputRef: RefObject<HTMLInputElement> }) {
  const { open, activeKey, loading, messageCache, getToken, onOpenChange, onModeChange, onSelect, inputRef } = props;
  const { t, i18n } = useTranslation();
  const listboxId = useId();
  const enrichedSessions = useSessionIndex(props);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const visibleRows = useRef(new Map<number, HTMLButtonElement>());
  const [query, setQuery] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);

  const messageRevision = useSyncExternalStore(
    open && messageCache ? messageCache.subscribe : noSubscription,
    messageCache?.getRevision ?? noRevision,
  );
  const search = useHistorySearchInput(query);
  const { normalizedQuery, query: searchQuery } = search;
  const parsed = useMemo(() => parseSessionSearchQuery(searchQuery), [searchQuery]);
  const effectiveStatus = parsed.status ?? (includeArchived ? "all" : "active");
  const highlightTerms = parsed.terms;
  const searchRevision = useDeferredValue(messageRevision);
  const searchPending = search.pending || searchRevision !== messageRevision;

  const candidates = useMemo(() => {
    const candidates = [];
    for (const entry of enrichedSessions) {
      if (effectiveStatus === "live" && entry.attention === "idle") continue;
      if (effectiveStatus === "running" && entry.attention !== "running") continue;
      if (effectiveStatus === "active" && entry.archived) continue;
      if (effectiveStatus === "archived" && !entry.archived) continue;
      if (!parsed.projects.every(needle => entry.projectText.includes(needle))) continue;
      candidates.push({ entry, rank: parsed.rank(entry.title.toLowerCase(), entry.text) });
    }
    return candidates.sort((a, b) => a.rank - b.rank || b.entry.updatedMs - a.entry.updatedMs);
  }, [effectiveStatus, enrichedSessions, parsed]);

  const chatIds = useMemo(() => candidates.filter(c => c.rank === 3 && !c.entry.temporary)
    .map(c => c.entry.session.chatId), [candidates]);
  const history = useHistorySearch(open && !search.pending ? getToken : undefined, parsed.textQuery, chatIds);

  const sessionResults = useMemo<SessionSearchResult[]>(() => {
    const matches = new Map(history.matches?.map(hit => [hit.chatId, hit]));
    const results: SessionSearchResult[] = [];
    for (const { entry, rank } of candidates) {
      if (rank < 3) {
        results.push(entry);
        continue;
      }
      const { key, chatId, kind } = entry.session;
      const cacheKey = entry.temporary ? chatId : key;
      const hit = matches.get(chatId)
        ?? (kind !== "channel" && messageCache ? findLoadedMessage(messageCache.readLoadedMessages(cacheKey), parsed.textQuery) : undefined);
      if (hit) results.push({ ...entry, preview: hit.preview, target: hit });
      else if ((entry.temporary || !history.pending) && parsed.matches(entry.summaryText)) results.push(entry);
    }
    return results;
  }, [candidates, history.pending, history.matches, messageCache, parsed, searchRevision]);

  const highlightedIndex = highlightedKey === null ? 0 : sessionResults.findIndex(row => row.session.key === highlightedKey);
  const itemCount = sessionResults.length;
  const rowHeight = 62;
  const windowStart = Math.max(0, Math.min(itemCount - 1, Math.floor(scrollTop / rowHeight) - 4));
  const windowEnd = Math.min(itemCount, windowStart + 24);
  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const activeOptionId = highlightedIndex >= windowStart && highlightedIndex < windowEnd
    ? optionId(highlightedIndex)
    : undefined;

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setIncludeArchived(false);
    setHighlightedKey(null);
  }, [open]);

  useEffect(() => {
    setHighlightedKey(null);
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [normalizedQuery]);

  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const scroller = scrollRef.current;
    if (scroller) {
      const top = highlightedIndex * rowHeight;
      if (top < scroller.scrollTop || top + rowHeight > scroller.scrollTop + scroller.clientHeight) {
        scroller.scrollTop = top;
        setScrollTop(top);
      }
    }
    visibleRows.current.get(highlightedIndex)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [highlightedIndex, open]);

  const handleSelect = ({ session, target }: SessionSearchResult) => {
    if (searchPending) return;
    onOpenChange(false);
    if (!target) return onSelect(session.key);
    const { messageId, cursor, generation } = target;
    onSelect(session.key, { messageId, cursor, generation, query: parsed.textQuery });
  };

  const clearSearch = (focusInput: boolean) => {
    setQuery("");
    setIncludeArchived(false);
    if (focusInput) inputRef.current?.focus({ preventScroll: true });
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === ">" && !query && onModeChange && event.target === inputRef.current) {
      event.preventDefault();
      return onModeChange("commands");
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const focused = [...visibleRows.current].find(([, button]) => button === event.target);
      const index = focused?.[0] ?? highlightedIndex;
      const step = event.key === "ArrowDown" ? 1 : -1;
      inputRef.current?.focus({ preventScroll: true });
      if (itemCount) {
        const next = index < 0 ? (step > 0 ? 0 : itemCount - 1) : (index + step + itemCount) % itemCount;
        setHighlightedKey(sessionResults[next].session.key);
      }
      return;
    }
    if (event.key === "Enter" && event.target === inputRef.current) {
      event.preventDefault();
      const highlighted = sessionResults[highlightedIndex];
      if (highlighted) handleSelect(highlighted);
    }
  };

  const searching = history.pending || (search.pending && !!normalizedQuery);
  const emptyLabel = searching ? t("message.activityLive.searching") : searchQuery
    ? t("sidebar.noSearchResults")
    : t("chat.noSessions");

  const narrow = useMediaQuery("(max-width: 639px)");
  const placeholderText = t("sidebar.searchFilterPlaceholder", {
    defaultValue: "in:project is:archived is:live @handle",
  });
  const canOfferArchivedToggle = !searching
    && history.error === undefined
    && effectiveStatus === "active"
    && !itemCount
    && enrichedSessions.some(entry => entry.archived);

  return (
    <div className="contents" onKeyDown={handleDialogKeyDown}>
        <DialogTitle className="sr-only">{t("sidebar.searchAria")}</DialogTitle>
        <DialogDescription className="sr-only">
          {placeholderText}
        </DialogDescription>

        <DialogSearchRow label={t("sidebar.searchAria")} inputRef={inputRef} placeholder={narrow ? undefined : placeholderText} maxLength={256}
          role="combobox" aria-expanded={itemCount > 0} aria-controls={listboxId}
          aria-autocomplete="list" aria-activedescendant={activeOptionId}
          value={query} onChange={event => setQuery(event.target.value)} {...search.inputProps}
          leading={searching ? <LoadingRing className="size-4 shrink-0 text-muted-foreground" /> : undefined}
          trailing={!query && onModeChange && <CommandsButton onClick={() => onModeChange("commands")} />}
          hasResults={itemCount > 0} onClear={event => clearSearch(event.detail === 0 || !isCoarsePointer())} />
        <SearchSummary query={searchQuery} pending={searchPending || history.pending || history.error !== undefined || loading} count={itemCount} />

        <ToastViewport surface="catalog">
          {history.error !== undefined && (
            <PersistentToast
              tone="error"
              message={t("message.agentActivity.searchFailedPlain")}
              detail={history.error}
              action={{ label: t("common.retry"), run: () => { inputRef.current?.focus(); history.retry(); } }}
            />
          )}
        </ToastViewport>

        <div
          ref={scrollRef}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
          data-testid="session-search-scroll"
          aria-busy={searchPending || history.pending}
          className={cn(
            "min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2.5 pt-2",
            itemCount > 6 && "[mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)]",
          )}
        >
          <Scrollbar compact />
          <section>
            {loading && enrichedSessions.length === 0 ? (
              <div className="px-2 py-7 text-center text-ui text-muted-foreground">
                {t("chat.loading")}
              </div>
            ) : sessionResults.length === 0 ? (
              history.error === undefined && (
                <div className="flex flex-col items-center gap-2.5 px-2 py-7 text-center">
                  <p className="text-ui text-muted-foreground">{emptyLabel}</p>
                  {canOfferArchivedToggle ? (
                    <button
                      type="button"
                      onClick={() => {
                        setIncludeArchived(true);
                        inputRef.current?.focus({ preventScroll: true });
                      }}
                      className="inline-flex h-8 items-center rounded-full border border-border/60 bg-foreground/[0.03] px-3.5 text-caption font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-white/[0.1] dark:bg-white/[0.04] dark:hover:bg-white/[0.08]"
                    >
                      {t("sidebar.includeArchived")}
                    </button>
                  ) : null}
                </div>
              )
            ) : null}
            <ul id={listboxId} role="listbox" aria-label={t("sidebar.searchAria")} hidden={!itemCount}
              className={cn(itemCount > 6 && "pb-3")}>
              <li aria-hidden style={{ height: windowStart * rowHeight }} />
              {sessionResults.slice(windowStart, windowEnd)
                .map((result, offset) => {
                  const index = windowStart + offset;
                  const { session, title, preview } = result;
                  const showPreview =
                    preview.length > 0
                    && preview.toLowerCase() !== title.trim().toLowerCase();
                  const highlighted = index === highlightedIndex;
                  const active = session.key === activeKey;

                  return (
                    <li key={session.key} role="presentation" style={{ height: rowHeight }}>
                      <button
                        ref={(node) => {
                          if (node) visibleRows.current.set(index, node);
                          else visibleRows.current.delete(index);
                        }}
                        id={optionId(index)}
                        type="button"
                        role="option"
                        aria-selected={highlighted}
                        aria-setsize={itemCount}
                        aria-posinset={index + 1}
                        disabled={searchPending}
                        onFocus={() => setHighlightedKey(session.key)}
                        onMouseEnter={() => setHighlightedKey(session.key)}
                        onClick={() => handleSelect(result)}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "group flex h-full w-full min-w-0 flex-col justify-center rounded-xl px-2 text-left transition-colors focus-visible:outline-none",
                          highlighted
                            ? "bg-foreground/[0.055] text-foreground dark:bg-white/[0.07]"
                            : "text-foreground hover:bg-foreground/[0.035] dark:hover:bg-white/[0.04]",
                        )}
                      >
                        <div className="flex w-full min-w-0 items-baseline justify-between gap-3">
                          <div className="flex min-w-0 flex-1 items-baseline gap-2">
                            {result.attention !== "idle" ? (
                              <SessionStatusDot state={result.attention} className="self-center" />
                            ) : result.temporary ? (
                              <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full bg-amber-500/75" aria-hidden />
                            ) : null}
                            <span className={cn("min-w-0 truncate text-control-label", result.archived && "text-muted-foreground/75")}>
                              <SearchMark text={title} query={highlightTerms} />
                            </span>
                            <span className="max-w-[7rem] shrink-0 truncate text-caption text-muted-foreground/60">
                              <SearchMark text={result.projectName} query={highlightTerms} />
                            </span>
                            <MutedHandleBadge handle={session.handle} className="hidden sm:inline" />
                            {result.automationCount > 0 ? (
                              <span className="inline-flex shrink-0 self-center">
                                <AutomationProtectedBadge count={result.automationCount} compact />
                              </span>
                            ) : null}
                            {result.archived || (result.temporary && title !== t("temporaryChat.title")) ? (
                              <span className="shrink-0 text-caption text-muted-foreground/60">
                                {result.temporary ? t("temporaryChat.title") : t("chat.groups.archived")}
                              </span>
                            ) : null}
                          </div>

                          <div className="shrink-0">
                            {active ? (
                              <span className="rounded-full bg-foreground/[0.07] px-2.5 py-0.5 text-ui-label text-muted-foreground dark:bg-white/[0.10]">
                                {t("chat.activity.viewing")}
                              </span>
                            ) : (
                              <span className="text-caption tabular-nums text-muted-foreground/70">
                                {formatCompactRelativeTime(result.updatedMs, i18n.resolvedLanguage)}
                              </span>
                            )}
                          </div>
                        </div>

                        {showPreview ? (
                          <span className="mt-0.5 block w-full truncate text-caption text-muted-foreground/75">
                            <SearchMark text={preview} query={highlightTerms} />
                          </span>
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              <li aria-hidden style={{ height: (itemCount - windowEnd) * rowHeight }} />
            </ul>
          </section>
        </div>
        {history.matches?.length === HISTORY_SEARCH_LIMIT && (
          <p className="px-4 pb-2 text-caption text-muted-foreground">{t("sidebar.searchLimit", { count: HISTORY_SEARCH_LIMIT })}</p>
        )}
    </div>
  );
}

import { type KeyboardEvent, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
import {
  formatCompactRelativeTime,
  resolveProjectIdentity,
  type SessionAttentionState,
} from "@/lib/session-intelligence";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";
import type { ChatSummary } from "@/lib/types";

type Status = "all" | "live" | "running" | "active" | "archived";
const statusAliases: [Status, string[]][] = [
  ["archived", [
    "done", "已归档", "归档", "已封存", "封存", "archivado", "archivé", "archive", "ארכיון", "arsip",
    "アーカイブ", "보관됨", "arquivado", "архив", "lưu-trữ", "arkiverad", "arkiv", "arhivēts", "zarchiwizowany",
  ]],
  ["active", ["open", "当前", "當前"]],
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
  "in:", "project:", "项目:", "專案:", "proyecto:", "projet:",
  "פרויקט:", "proyek:", "プロジェクト:", "프로젝트:", "projeto:", "проект:", "dự-án:", "projekt:", "projekts:",
];

function isFilterPrefix(value: string): boolean {
  const normalized = value.replace("：", ":");
  return normalized === "is:" || PROJECT_PREFIXES.includes(normalized);
}

function tokenizeSessionSearchQuery(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let closeQuote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (closeQuote) {
      if (ch === "\\" && i + 1 < raw.length && raw[i + 1] === closeQuote) {
        current += raw[++i];
      } else if (ch === closeQuote) {
        closeQuote = null;
      } else {
        current += ch;
      }
      continue;
    }
    const isQuote = ch === '"' || ch === "'" || ch === "“";
    if (isQuote && (current.length === 0 || isFilterPrefix(current))) {
      closeQuote = ch === "“" ? "”" : ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function parseSessionSearchQuery(raw: string) {
  let status: Status | undefined;
  const projects: string[] = [];
  const terms: string[] = [];
  for (const rawToken of tokenizeSessionSearchQuery(raw)) {
    const token = rawToken.replace("：", ":");
    const match = statuses.get(token);
    const prefix = PROJECT_PREFIXES.find(value => token.startsWith(value));
    if (match) status = match;
    else if (prefix) {
      const value = token.slice(prefix.length).trim();
      if (value) projects.push(value);
      else terms.push(rawToken);
    } else terms.push(rawToken);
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
    const general = t("chat.groups.all");
    const fallback = t("chat.newChat");
    const temporaryFallback = t("temporaryChat.title");
    const titles = titleOverrides ?? {};
    const projects = projectNameOverrides ?? {};
    const entries: Array<{ session: ChatSummary; temporary: boolean }> = [];
    const seen = new Set<string>();
    for (const session of temporarySessions ?? []) {
      if (seen.has(session.key)) continue;
      seen.add(session.key);
      entries.push({ session, temporary: true });
    }
    for (const session of sessions) {
      if (seen.has(session.key)) continue;
      seen.add(session.key);
      entries.push({ session, temporary: false });
    }
    return entries.map(({ session, temporary }) => {
      const { key, chatId, handle } = session;
      const title = temporary
        ? (session.title?.trim() || deriveTemporaryChatTitle(session.preview, temporaryFallback))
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
        archived: !temporary && archived.has(key),
        automationCount: temporary ? 0 : (automationCountsByKey?.get(key) ?? 0),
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
  const { open, activeKey, loading, messageCache, getToken, onOpenChange, onPresenceChange, onSelect } = props;
  const { t, i18n } = useTranslation();
  const listboxId = useId();
  const enrichedSessions = useSessionIndex(props);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const contentRef = useCallback((node: HTMLDivElement | null) => onPresenceChange?.(!!node), [onPresenceChange]);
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
      const hit = matches.get(chatId)
        ?? (kind !== "channel" && messageCache
          ? findLoadedMessage(
              entry.temporary
                ? [...messageCache.readLoadedMessages(key), ...messageCache.readLoadedMessages(chatId)]
                : messageCache.readLoadedMessages(key),
              parsed.textQuery,
            )
          : undefined);
      if (hit) results.push({ ...entry, preview: hit.preview, target: hit });
      else if ((entry.temporary || !history.pending) && parsed.matches(entry.summaryText)) results.push(entry);
    }
    return results;
  }, [candidates, history.pending, history.matches, messageCache, parsed, searchRevision]);

  const itemCount = sessionResults.length;
  const matchedHighlight = highlightedKey === null ? -1 : sessionResults.findIndex(row => row.session.key === highlightedKey);
  const highlightedIndex = itemCount === 0 ? -1 : matchedHighlight >= 0 ? matchedHighlight : 0;
  const rowHeight = 62;
  const windowStart = Math.max(0, Math.min(itemCount - 1, Math.floor(scrollTop / rowHeight) - 4));
  const windowEnd = Math.min(itemCount, windowStart + 24);
  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const activeOptionId = highlightedIndex >= windowStart && highlightedIndex < windowEnd
    ? optionId(highlightedIndex)
    : undefined;

  const latestRef = useRef({ sessionResults, highlightedIndex, itemCount, textQuery: parsed.textQuery });
  latestRef.current = { sessionResults, highlightedIndex, itemCount, textQuery: parsed.textQuery };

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

  const handleSelect = ({ session, target }: SessionSearchResult, textQuery = latestRef.current.textQuery) => {
    returnFocus.current = null;
    onOpenChange(false);
    if (!target) return onSelect(session.key);
    const { messageId, cursor, generation } = target;
    onSelect(session.key, { messageId, cursor, generation, query: textQuery });
  };

  const clearSearch = (focusInput: boolean) => {
    setQuery("");
    setIncludeArchived(false);
    if (focusInput) inputRef.current?.focus({ preventScroll: true });
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const { sessionResults: currentResults, highlightedIndex: currentIndex, itemCount: currentCount, textQuery } = latestRef.current;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const focused = [...visibleRows.current].find(([, button]) => button === event.target);
      const index = focused?.[0] ?? currentIndex;
      const step = event.key === "ArrowDown" ? 1 : -1;
      inputRef.current?.focus({ preventScroll: true });
      if (currentCount) {
        const next = index < 0 ? (step > 0 ? 0 : currentCount - 1) : (index + step + currentCount) % currentCount;
        setHighlightedKey(currentResults[next].session.key);
      }
      return;
    }
    if (event.key === "Enter" && event.target === inputRef.current) {
      event.preventDefault();
      const highlighted = currentResults[currentIndex];
      if (highlighted) handleSelect(highlighted, textQuery);
    }
  };

  const emptyLabel = history.pending ? t("message.agentActivity.searchingPlain") : searchQuery
    ? t("sidebar.noSearchResults")
    : t("chat.noSessions");

  const placeholderText = t("sidebar.searchFilterPlaceholder", {
    defaultValue: "in:project is:archived is:live @handle",
  });
  const canOfferArchivedToggle = !history.pending
    && history.error === undefined
    && effectiveStatus === "active"
    && !itemCount
    && enrichedSessions.some(entry => entry.archived);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={contentRef}
        placement="top"
        showCloseButton={false}
        {...(!open ? { inert: "" } : {})}
        onEscapeKeyDown={event => { if (event.isComposing) event.preventDefault(); }}
        overlayClassName="bg-black/20 backdrop-blur-[2px] dark:bg-black/45"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          inputRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
        }}
        onKeyDown={handleDialogKeyDown}
        className={cn(
          "session-search-dialog flex max-h-[min(36rem,calc(100dvh-min(11vh,5.5rem)-2rem))] w-[calc(100vw-2rem)] max-w-[40rem] flex-col gap-0 overflow-hidden border border-border/55 p-0 shadow-[0_24px_70px_-12px_rgba(15,23,42,0.22)] dark:border-white/[0.09] dark:shadow-[0_24px_70px_-12px_rgba(0,0,0,0.6)]",
        )}
      >
        <DialogTitle className="sr-only">{t("sidebar.searchAria")}</DialogTitle>
        <DialogDescription className="sr-only">
          {placeholderText}
        </DialogDescription>

        <DialogSearchRow label={t("sidebar.searchAria")} inputRef={inputRef} placeholder={placeholderText} maxLength={256}
          role="combobox" aria-expanded={itemCount > 0} aria-controls={listboxId}
          aria-autocomplete="list" aria-activedescendant={activeOptionId}
          value={query} onChange={event => setQuery(event.target.value)} {...search.inputProps}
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
            <ul
              id={listboxId}
              role="listbox"
              aria-label={t("sidebar.searchAria")}
              hidden={itemCount === 0}
              className={cn(itemCount > 6 && "pb-3")}
            >
              {itemCount > 0 ? (
                <>
                  <li aria-hidden="true" role="presentation" style={{ height: windowStart * rowHeight }} />
                  {sessionResults.slice(windowStart, windowEnd).map((result, offset) => {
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
                          onFocus={() => setHighlightedKey(session.key)}
                          onMouseEnter={() => setHighlightedKey(session.key)}
                          onClick={() => handleSelect(result, parsed.textQuery)}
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
                              {result.temporary && title !== t("temporaryChat.title") ? (
                                <span className="shrink-0 text-caption text-muted-foreground/60">
                                  {t("temporaryChat.title")}
                                </span>
                              ) : null}
                              {result.archived ? (
                                <span className="shrink-0 text-caption text-muted-foreground/60">
                                  {t("chat.groups.archived")}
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
                  <li aria-hidden="true" role="presentation" style={{ height: (itemCount - windowEnd) * rowHeight }} />
                </>
              ) : null}
            </ul>
          </section>
        </div>
        {history.matches?.length === HISTORY_SEARCH_LIMIT && (
          <p className="px-4 pb-2 text-caption text-muted-foreground">{t("sidebar.searchLimit", { count: HISTORY_SEARCH_LIMIT })}</p>
        )}
      </DialogContent>
    </Dialog>
  );
}

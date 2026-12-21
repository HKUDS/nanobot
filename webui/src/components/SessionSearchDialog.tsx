import { type KeyboardEvent, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
import { deriveTitle, visibleSessionPreview } from "@/lib/format";
import { findLoadedMessage } from "@/lib/loaded-message-search";
import { HISTORY_SEARCH_LIMIT, type SearchMessageTarget } from "@/lib/api";
import { useHistorySearch, useHistorySearchInput } from "@/hooks/useHistorySearch";
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
import {
  formatCompactRelativeTime,
  resolveProjectIdentity,
  type SessionAttentionState,
} from "@/lib/session-intelligence";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import { Scrollbar } from "@/components/ui/scrollbar";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";
import type { ChatSummary } from "@/lib/types";

interface ParsedSearchQuery {
  status: "all" | "live" | "running" | "active" | "archived";
  explicitStatus: boolean;
  projects: string[];
  terms: string[];
  textQuery: string;
}

const ARCHIVED_STATUS_ALIASES = new Set([
  "archived", "done", "已归档", "归档", "已封存", "封存",
  "archivado", "archivé", "archive", "ארכיון", "arsip",
  "アーカイブ", "보관됨", "arquivado", "архив", "lưu-trữ",
]);

const ACTIVE_STATUS_ALIASES = new Set([
  "active", "open", "当前", "當前",
]);

const RUNNING_STATUS_ALIASES = new Set([
  "running", "运行中", "執行中", "実行中", "실행중",
]);

const LIVE_STATUS_ALIASES = new Set([
  "live", "活跃", "活躍", "实时", "即時", "进行中", "進行中",
  "activo", "actif", "פעיל", "aktif", "진행중", "активный", "đang-mở",
]);

const ALL_STATUS_ALIASES = new Set([
  "all", "全部", "todos", "tous", "הכל", "semua", "すべて", "전체", "все", "tất-cả",
]);

const PROJECT_PREFIXES = [
  "in:", "project:", "项目:", "專案:", "proyecto:", "projet:",
  "פרויקט:", "proyek:", "プロジェクト:", "프로젝트:", "projeto:", "проект:", "dự-án:",
];

function parseSessionSearchQuery(raw: string): ParsedSearchQuery {
  let status: ParsedSearchQuery["status"] = "active";
  let explicitStatus = false;
  const projects: string[] = [];
  const terms: string[] = [];
  for (const rawToken of raw.split(/\s+/).filter(Boolean)) {
    const token = rawToken.replace("：", ":");
    if (token.startsWith("is:")) {
      const value = token.slice(3);
      if (ARCHIVED_STATUS_ALIASES.has(value)) {
        status = "archived";
        explicitStatus = true;
        continue;
      }
      if (ACTIVE_STATUS_ALIASES.has(value)) {
        status = "active";
        explicitStatus = true;
        continue;
      }
      if (RUNNING_STATUS_ALIASES.has(value)) {
        status = "running";
        explicitStatus = true;
        continue;
      }
      if (LIVE_STATUS_ALIASES.has(value)) {
        status = "live";
        explicitStatus = true;
        continue;
      }
      if (ALL_STATUS_ALIASES.has(value)) {
        status = "all";
        explicitStatus = true;
        continue;
      }
    }
    const projectPrefix = PROJECT_PREFIXES.find((prefix) => token.startsWith(prefix));
    if (projectPrefix) {
      const value = token.slice(projectPrefix.length);
      if (value) {
        projects.push(value);
        continue;
      }
    }
    terms.push(rawToken);
  }
  return { status, explicitStatus, projects, terms, textQuery: terms.join(" ") };
}

interface SessionSearchDialogProps {
  open: boolean;
  sessions: readonly ChatSummary[];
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

interface SessionSearchResult {
  session: ChatSummary;
  title: string;
  preview?: string;
  target?: SearchMessageTarget;
  attention: SessionAttentionState;
  archived: boolean;
  projectName: string;
  automationCount: number;
  updatedMs: number;
}

const EMPTY_TITLE_OVERRIDES: Record<string, string> = {};
const EMPTY_STRING_LIST: readonly string[] = [];
const noSubscription = () => () => {};
const noRevision = () => 0;

function isCoarsePointer(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
}

export function SessionSearchDialog({
  open,
  sessions,
  activeKey,
  loading,
  titleOverrides = EMPTY_TITLE_OVERRIDES,
  projectNameOverrides = EMPTY_TITLE_OVERRIDES,
  archivedKeys = EMPTY_STRING_LIST,
  runningChatIds = EMPTY_STRING_LIST,
  updatedChatIds = EMPTY_STRING_LIST,
  recoveryChatIds = EMPTY_STRING_LIST,
  automationCountsByKey,
  defaultWorkspacePath = null,
  messageCache,
  getToken,
  onOpenChange,
  onPresenceChange,
  onSelect,
}: SessionSearchDialogProps) {
  const { t, i18n } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const contentRef = useCallback((node: HTMLDivElement | null) => onPresenceChange?.(!!node), [onPresenceChange]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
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
  const effectiveStatus = !parsed.explicitStatus && includeArchived ? "all" : parsed.status;
  const highlightTerms = parsed.terms;
  const searchRevision = useDeferredValue(messageRevision);
  const searchPending = search.pending || searchRevision !== messageRevision;

  const archivedSet = useMemo(() => new Set(archivedKeys), [archivedKeys]);
  const runningSet = useMemo(() => new Set(runningChatIds), [runningChatIds]);
  const updatedSet = useMemo(() => new Set(updatedChatIds), [updatedChatIds]);
  const recoverySet = useMemo(() => new Set(recoveryChatIds), [recoveryChatIds]);

  const enrichedSessions = useMemo(() => {
    const generalLabel = t("chat.groups.all");
    return sessions.map((session) => {
      const title = titleOverrides[session.key]?.trim()
        || session.title?.trim()
        || deriveTitle(session.preview, t("chat.newChat"));
      const project = resolveProjectIdentity(
        session,
        projectNameOverrides,
        defaultWorkspacePath,
        generalLabel,
        platform => channelPlatformLabel(t, platform),
      );
      const attention: SessionAttentionState = recoverySet.has(session.chatId)
        ? "recovery"
        : runningSet.has(session.chatId)
          ? "running"
          : updatedSet.has(session.chatId) && session.key !== activeKey
            ? "updated"
            : "idle";
      const updatedMs = Date.parse(session.updatedAt ?? session.createdAt ?? "") || 0;
      const text = [
        title,
        project.name,
        project.path ?? undefined,
        session.handle ? `@${session.handle.name}` : undefined,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return {
        session,
        title,
        project,
        attention,
        archived: archivedSet.has(session.key),
        automationCount: automationCountsByKey?.get(session.key) ?? 0,
        updatedMs,
        text,
        summaryText: `${text} ${visibleSessionPreview(session.preview).toLowerCase()}`,
      };
    });
  }, [
    activeKey,
    archivedSet,
    automationCountsByKey,
    defaultWorkspacePath,
    projectNameOverrides,
    recoverySet,
    runningSet,
    sessions,
    t,
    titleOverrides,
    updatedSet,
  ]);

  const candidates = useMemo(() => {
    const candidates = [];
    for (const entry of enrichedSessions) {
      if (effectiveStatus === "live" && entry.attention === "idle") continue;
      if (effectiveStatus === "running" && entry.attention !== "running") continue;
      if (effectiveStatus === "active" && entry.archived) continue;
      if (effectiveStatus === "archived" && !entry.archived) continue;
      if (parsed.projects.length > 0) {
        const projectHaystack = `${entry.project.name} ${entry.project.path ?? ""}`.toLowerCase();
        if (!parsed.projects.every((needle) => projectHaystack.includes(needle))) continue;
      }

      const title = entry.title.toLowerCase();
      const rank = !parsed.textQuery || title === parsed.textQuery ? 0
        : parsed.terms.every(term => title.includes(term)) ? 1
        : parsed.terms.every(term => entry.text.includes(term)) ? 2 : 3;
      candidates.push({ entry, rank });
    }
    return candidates.sort((a, b) => a.rank - b.rank || b.entry.updatedMs - a.entry.updatedMs);
  }, [effectiveStatus, enrichedSessions, parsed]);

  const chatIds = useMemo(() => candidates.filter(c => c.rank === 3)
    .map(c => c.entry.session.chatId), [candidates]);
  const history = useHistorySearch(open && !search.pending ? getToken : undefined, parsed.textQuery, chatIds);

  const sessionResults = useMemo<SessionSearchResult[]>(() => {
    const matches = new Map(history.matches?.map(hit => [hit.chatId, hit]));
    const results: SessionSearchResult[] = [];
    for (const { entry, rank } of candidates) {
      const hit: ({ preview: string } & SearchMessageTarget) | undefined = rank === 3 ? matches.get(entry.session.chatId) ?? (
        entry.session.kind !== "channel" && messageCache
          ? findLoadedMessage(messageCache.readLoadedMessages(entry.session.key), parsed.textQuery) : undefined) : undefined;
      if (rank === 3 && !hit && (history.pending || !parsed.terms.every(term => entry.summaryText.includes(term)))) continue;
      results.push({
        session: entry.session,
        title: entry.title,
        preview: hit?.preview,
        target: hit && { messageId: hit.messageId, cursor: hit.cursor, generation: hit.generation },
        attention: entry.attention,
        archived: entry.archived,
        projectName: entry.project.name,
        automationCount: entry.automationCount,
        updatedMs: entry.updatedMs,
      });
    }
    return results;
  }, [
    candidates,
    history.pending,
    history.matches,
    messageCache,
    parsed,
    searchRevision,
  ]);

  const highlightedIndex = highlightedKey === null ? 0 : sessionResults.findIndex(row => row.session.key === highlightedKey);
  const itemCount = sessionResults.length;
  const rowHeight = 62;
  const windowStart = Math.max(0, Math.min(itemCount - 1, Math.floor(scrollTop / rowHeight) - 4));
  const windowEnd = Math.min(itemCount, windowStart + 24);

  const motionAllowed = useMotionAllowed();
  const contentSectionRef = useRef<HTMLElement>(null);
  const [measuredScrollHeight, setMeasuredScrollHeight] = useState<number | null>(null);
  const [animateScrollHeight, setAnimateScrollHeight] = useState(false);

  useEffect(() => {
    if (!open || !motionAllowed) {
      setMeasuredScrollHeight(null);
      setAnimateScrollHeight(false);
      return;
    }
    const section = contentSectionRef.current;
    if (!section || typeof ResizeObserver === "undefined") return;
    let settled = false;
    let rafId = 0;
    const measure = () => {
      const next = Math.min(Math.ceil(section.getBoundingClientRect().height) + 18, 440);
      if (next <= 0) return;
      setMeasuredScrollHeight(next);
      if (!settled) {
        settled = true;
        rafId = window.requestAnimationFrame(() => setAnimateScrollHeight(true));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(section);
    return () => {
      observer.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [open, motionAllowed]);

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
    itemRefs.current = itemRefs.current.slice(0, itemCount);
  }, [itemCount]);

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
    itemRefs.current[highlightedIndex]?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [highlightedIndex, open]);

  const handleSelect = ({ session, target }: SessionSearchResult) => {
    if (searchPending) return;
    returnFocus.current = null;
    onOpenChange(false);
    if (target) onSelect(session.key, target);
    else onSelect(session.key);
  };

  const clearSearch = (focusInput: boolean) => {
    setQuery("");
    setIncludeArchived(false);
    if (focusInput) inputRef.current?.focus({ preventScroll: true });
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const focusedRow = itemRefs.current.indexOf(event.target as HTMLButtonElement);
      const index = focusedRow >= 0 ? focusedRow : highlightedIndex;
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
      if (searchPending) return;
      const highlighted = sessionResults[highlightedIndex];
      if (!highlighted) return;
      handleSelect(highlighted);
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
    && archivedSet.size > 0
    && sessions.some((session) => archivedSet.has(session.key));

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
          style={motionAllowed && measuredScrollHeight !== null ? { height: measuredScrollHeight } : undefined}
          className={cn(
            "min-h-0 flex-initial overflow-y-auto overscroll-contain px-2 pb-2.5 pt-2",
            motionAllowed && animateScrollHeight && "transition-[height] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
            itemCount > 6 && "[mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)]",
          )}
        >
          <Scrollbar compact />
          <section ref={contentSectionRef}>
            {loading && sessions.length === 0 ? (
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
            ) : (
              <ul className={cn(itemCount > 6 && "pb-3")}>
                <li aria-hidden style={{ height: windowStart * rowHeight }} />
                {sessionResults.slice(windowStart, windowEnd).map((result, offset) => {
                  const index = windowStart + offset;
                  const { session, title } = result;
                  const preview = result.preview ?? visibleSessionPreview(session.preview);
                  const showPreview =
                    preview.length > 0
                    && preview.toLowerCase() !== title.trim().toLowerCase();
                  const highlighted = index === highlightedIndex;
                  const active = session.key === activeKey;

                  return (
                    <li key={session.key} style={{ height: rowHeight }}>
                      <button
                        ref={(node) => {
                          itemRefs.current[index] = node;
                        }}
                        type="button"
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
                <li aria-hidden style={{ height: (itemCount - windowEnd) * rowHeight }} />
              </ul>
            )}
          </section>
        </div>
        {history.matches?.length === HISTORY_SEARCH_LIMIT && (
          <p className="px-4 pb-2 text-caption text-muted-foreground">{t("sidebar.searchLimit", { count: HISTORY_SEARCH_LIMIT })}</p>
        )}
      </DialogContent>
    </Dialog>
  );
}

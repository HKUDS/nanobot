import { type KeyboardEvent, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Search, X } from "@/icons";
import { useTranslation } from "react-i18next";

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
import { findLoadedMessagePreview } from "@/lib/loaded-message-search";
import {
  formatCompactRelativeTime,
  resolveProjectIdentity,
  type SessionAttentionState,
} from "@/lib/session-intelligence";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import { cn } from "@/lib/utils";
import type { ChatSummary } from "@/lib/types";

interface ParsedSearchQuery {
  status: "all" | "live" | "running" | "active" | "archived";
  projects: string[];
  terms: string[];
  textQuery: string;
}

function parseSessionSearchQuery(raw: string): ParsedSearchQuery {
  let status: ParsedSearchQuery["status"] = "active";
  const projects: string[] = [];
  const terms: string[] = [];
  for (const token of raw.split(/\s+/).filter(Boolean)) {
    if (token.startsWith("is:")) {
      const value = token.slice(3);
      if (value === "archived" || value === "done" || value === "已归档") {
        status = "archived";
        continue;
      }
      if (value === "active" || value === "open" || value === "当前") {
        status = "active";
        continue;
      }
      if (value === "running" || value === "运行中") {
        status = "running";
        continue;
      }
      if (value === "live") {
        status = "live";
        continue;
      }
      if (value === "all" || value === "全部") {
        status = "all";
        continue;
      }
    }
    if (token.startsWith("in:") || token.startsWith("project:")) {
      const value = token.slice(token.indexOf(":") + 1);
      if (value) {
        projects.push(value);
        continue;
      }
    }
    terms.push(token);
  }
  return { status, projects, terms, textQuery: terms.join(" ") };
}

interface SessionSearchDialogProps {
  open: boolean;
  sessions: ChatSummary[];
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
  onSelect: (key: string) => void;
}

interface SessionSearchResult {
  session: ChatSummary;
  title: string;
  preview?: string;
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
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const messageRevision = useSyncExternalStore(
    open && messageCache ? messageCache.subscribe : noSubscription,
    messageCache?.getRevision ?? noRevision,
  );
  const normalizedQuery = query.trim().toLowerCase();
  const searchQuery = useDeferredValue(normalizedQuery);
  const searchRevision = useDeferredValue(messageRevision);
  const searchPending = searchQuery !== normalizedQuery || searchRevision !== messageRevision;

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
        visibleSessionPreview(session.preview),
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

  const sessionResults = useMemo<SessionSearchResult[]>(() => {
    const parsed = parseSessionSearchQuery(searchQuery);
    const results: SessionSearchResult[] = [];
    for (const entry of enrichedSessions) {
      if (parsed.status === "live" && entry.attention === "idle") continue;
      if (parsed.status === "running" && entry.attention !== "running") continue;
      if (parsed.status === "active" && entry.archived) continue;
      if (parsed.status === "archived" && !entry.archived) continue;
      if (parsed.projects.length > 0) {
        const projectHaystack = `${entry.project.name} ${entry.project.path ?? ""}`.toLowerCase();
        if (!parsed.projects.every((needle) => projectHaystack.includes(needle))) continue;
      }

      let matchPreview: string | undefined;
      if (parsed.terms.length > 0) {
        const directMatch = parsed.terms.every((term) => entry.text.includes(term));
        if (!directMatch) {
          matchPreview = messageCache
            ? findLoadedMessagePreview(
                messageCache.readLoadedMessages(entry.session.chatId),
                parsed.textQuery,
              )
            : undefined;
          if (matchPreview === undefined) continue;
        }
      }

      results.push({
        session: entry.session,
        title: entry.title,
        preview: matchPreview,
        attention: entry.attention,
        archived: entry.archived,
        projectName: entry.project.name,
        automationCount: entry.automationCount,
        updatedMs: entry.updatedMs,
      });
    }
    return results;
  }, [
    enrichedSessions,
    messageCache,
    searchQuery,
    searchRevision,
  ]);

  const itemCount = sessionResults.length;
  const rowHeight = 62;
  const windowStart = Math.max(0, Math.min(itemCount - 1, Math.floor(scrollTop / rowHeight) - 4));
  const windowEnd = Math.min(itemCount, windowStart + 24);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHighlightedIndex(0);
  }, [open]);

  useEffect(() => {
    setHighlightedIndex(0);
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [normalizedQuery]);

  useEffect(() => {
    setHighlightedIndex((index) =>
      itemCount === 0 ? 0 : Math.min(index, itemCount - 1),
    );
  }, [itemCount]);

  useEffect(() => {
    itemRefs.current = itemRefs.current.slice(0, itemCount);
  }, [itemCount]);

  useEffect(() => {
    if (!open) return;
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

  const handleSelect = (key: string) => {
    if (searchPending) return;
    returnFocus.current = null; // Navigation owns focus after a selection.
    onOpenChange(false);
    onSelect(key);
  };

  const clearSearch = (focusInput: boolean) => {
    setQuery("");
    if (focusInput) inputRef.current?.focus({ preventScroll: true });
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const focusedRow = itemRefs.current.indexOf(event.target as HTMLButtonElement);
      const index = focusedRow >= 0 ? focusedRow : highlightedIndex;
      const step = event.key === "ArrowDown" ? 1 : -1;
      // Once navigating by arrow, keep Enter and typing with the search field.
      inputRef.current?.focus({ preventScroll: true });
      setHighlightedIndex(itemCount === 0 ? 0 : (index + step + itemCount) % itemCount);
      return;
    }
    if (event.key === "Enter" && event.target === inputRef.current) {
      event.preventDefault();
      if (searchPending) return;
      const highlighted = sessionResults[highlightedIndex];
      if (!highlighted) return;
      handleSelect(highlighted.session.key);
    }
  };

  const emptyLabel = normalizedQuery
    ? t("sidebar.noSearchResults")
    : t("chat.noSessions");

  const placeholderText = "in:project is:archived is:live @handle";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={contentRef}
        placement="top"
        {...(!open ? { inert: "" } : {})}
        showCloseButton={false}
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

        {/* Search Input */}
        <div className="session-search-input flex h-[52px] shrink-0 items-center gap-3 border-b border-border/45 px-4 dark:border-white/[0.07]">
          <Search
            className="h-4 w-4 shrink-0 text-muted-foreground/70"
            aria-hidden
          />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={placeholderText}
            aria-label={t("sidebar.searchAria")}
            className="h-full min-w-0 flex-1 bg-transparent text-reading text-foreground outline-none placeholder:text-foreground"
          />
          {query ? (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t("common.clearSearch")}
              onClick={() => clearSearch(!isCoarsePointer())}
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground/65 transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          ) : null}
        </div>

        {/* Virtualized Results */}
        <div
          ref={scrollRef}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
          data-testid="session-search-scroll"
          aria-busy={searchPending}
          className={cn(
            "zen-no-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2.5 pt-2",
            itemCount > 6 && "[mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)]",
          )}
        >
          <section>
            {loading && sessions.length === 0 ? (
              <div className="px-2 py-7 text-ui text-muted-foreground">
                {t("chat.loading")}
              </div>
            ) : sessionResults.length === 0 ? (
              <div className="px-2 py-7 text-ui text-muted-foreground">
                <p>{emptyLabel}</p>
                {normalizedQuery && (
                  <button
                    type="button"
                    onClick={() => clearSearch(true)}
                    className="mt-1 inline-flex min-h-11 items-center rounded-md text-foreground underline underline-offset-4"
                  >
                    {t("common.clearSearch")}
                  </button>
                )}
              </div>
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
                        onFocus={() => setHighlightedIndex(index)}
                        onMouseEnter={() => setHighlightedIndex(index)}
                        onClick={() => handleSelect(session.key)}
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
                              {title}
                            </span>
                            <span className="max-w-[7rem] shrink-0 truncate text-caption text-muted-foreground/60">
                              {result.projectName}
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
                              <span className="rounded-full bg-foreground/[0.07] px-2 py-0.5 text-ui-label text-muted-foreground dark:bg-white/[0.10]">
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
                            {preview}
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
      </DialogContent>
    </Dialog>
  );
}

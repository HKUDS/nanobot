import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useClient } from "@/providers/ClientProvider";
import { fetchPromptIndex, fetchWebuiThread, type SearchMessageTarget } from "@/lib/api";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import { historyContentSnapshot, projectWebuiThreadMessages, sameHistoryContent } from "@/lib/thread-display-projection";
import { joinThreadFragments } from "@/lib/thread-page-fragments";
import { isSystemCommandTurnId } from "@/lib/nanobot-client";
import type { PromptIndex, ThreadProjectionEvent, UIMessage, WebuiThreadPersistedPayload } from "@/lib/types";
import {
  cachedUserPromptAnchors,
  samePromptUserMessage,
  type PromptAnchor,
  type PromptAnchorCache,
  userPromptAnchors,
} from "@/components/thread/promptNavigation";

interface HistoryPage {
  messages: UIMessage[];
  body: WebuiThreadPersistedPayload;
  details: Map<string, UIMessage[]>;
  /** One terminal record per raw turn, retained when its page leaves the bounded cache. */
  completion?: Extract<ThreadProjectionEvent, { event: "turn_end" }>;
  /** A crossed marker can precede all visible rows until an older page arrives. */
  forkBoundaryBefore?: boolean;
}

function projectionBody(page: HistoryPage): WebuiThreadPersistedPayload {
  return page.forkBoundaryBefore ? { ...page.body, fork_boundary_event_index: 0 } : page.body;
}

function retainFragmentCompletion(pages: HistoryPage[], page: HistoryPage): HistoryPage[] {
  const turn = page.body.page?.record_range?.turn;
  if (turn === undefined || !page.completion
    || !pages.some((saved) => saved.body.page?.record_range?.turn === turn && saved.completion !== page.completion)) return pages;
  return pages.map((saved) => saved.body.page?.record_range?.turn === turn && saved.completion !== page.completion
    ? { ...saved, completion: page.completion } : saved);
}

function expandDetails(messages: UIMessage[], details: ReadonlyMap<string, UIMessage[]>): UIMessage[] {
  return messages.flatMap((message) => {
    const rows = message.traceDetail && details.get(message.traceDetail.ref);
    return rows ? rows.map((row) => ({ ...row, activitySegmentId: message.activitySegmentId })) : [message];
  });
}

const HISTORY_PAGE_LIMIT = 3;

type HistoryErrorKey = "changed" | "unavailable" | "cursorStalled";
type HistoryErrorState = { key: HistoryErrorKey } | { message: string } | null;

class HistoryError extends Error {
  readonly key: HistoryErrorKey;
  constructor(key: HistoryErrorKey) {
    super(key);
    this.key = key;
  }
}

export interface PromptHistoryNavigation {
  prompts: PromptAnchor[];
  window: {
    messages: UIMessage[];
    userMessageOffset: number;
    hasMoreBefore: boolean;
    hasMoreAfter: boolean;
    forkBoundaryMessageCount: number | null;
  } | null;
  target: { id: string; sequence: number; search?: boolean } | null;
  /** Pending or failed page read; index errors have no page operation. */
  operation: "jump" | "search" | "older" | "newer" | null;
  loading: boolean;
  error: string | null;
  searchRetryable?: boolean;
  jump: (id: string) => void;
  older: () => void;
  newer: () => void;
  cancel: () => void;
  latest: () => void;
  retry: () => void;
  expandTraceDetail: (ref: string, rows: UIMessage[]) => void;
}

// Pages and detail maps are replaced, never mutated. Cache by the immutable raw window,
// so admission and the rendered window share one projection without retaining evicted pages.
const projectedWindows = new WeakMap<HistoryPage[], NonNullable<PromptHistoryNavigation["window"]>>();

function projectHistoryWindow(pages: HistoryPage[]): NonNullable<PromptHistoryNavigation["window"]> {
  const cached = projectedWindows.get(pages);
  if (cached) return cached;
  const messages: UIMessage[] = [];
  let boundary: number | null = null;
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index];
    let body = projectionBody(page);
    let rows = page.messages;
    const range = body.page?.record_range;
    if (range) {
      let joined = joinThreadFragments([], body);
      const details = new Map(page.details);
      let completion = page.completion;
      while (pages[index + 1]?.body.page?.record_range?.turn === range.turn) {
        const next = pages[++index];
        joined = joinThreadFragments(joined.pages, projectionBody(next));
        completion = next.completion ?? completion;
        for (const [ref, detail] of next.details) details.set(ref, detail);
      }
      body = joined.body;
      // Completion is data, not a content-ready signal. Replay it through the same
      // reducer even when intervening telemetry or the terminal page was evicted.
      const events = completion && !body.events.some((event) => event.event === "turn_end")
        ? [...body.events, completion] : body.events;
      rows = expandDetails(projectWebuiThreadMessages(projectThreadEvents(events)), details);
    }
    const eventIndex = body.fork_boundary_event_index;
    if (eventIndex !== undefined) boundary = messages.length + projectWebuiThreadMessages(projectThreadEvents(body.events.slice(0, eventIndex))).length;
    messages.push(...rows);
  }
  const window = { messages, userMessageOffset: pages[0]?.body.page?.user_message_offset ?? 0,
    hasMoreBefore: pages[0]?.body.page?.has_more_before === true,
    hasMoreAfter: pages.at(-1)?.body.page?.has_more_after === true,
    forkBoundaryMessageCount: boundary };
  projectedWindows.set(pages, window);
  return window;
}

/** Browsing pages never replace the canonical latest page or live turn state. */
export function usePromptHistory(key: string | null, version: number, messages: UIMessage[], generation?: string | null,
  selection?: SearchMessageTarget): PromptHistoryNavigation & { openSearch: (hit: SearchMessageTarget) => void } {
  const { t, i18n } = useTranslation();
  const { client, getToken, webuiCapabilities } = useClient();
  const enabled = !!key && webuiCapabilities.includes("webui.prompt-navigation.v1");
  const [index, setIndex] = useState<{ key: string; prompts: Omit<PromptAnchor, "index" | "label">[] } | null>(null);
  const indexSnapshot = useRef<PromptIndex>();
  const [pages, setPages] = useState<HistoryPage[]>([]);
  const pagesRef = useRef(pages);
  const publishPages = useCallback((next: HistoryPage[]) => {
    // Reads and detail expansion share the latest window even within one React batch.
    pagesRef.current = next;
    setPages(next);
  }, []);
  const [target, setTarget] = useState<PromptHistoryNavigation["target"]>(null);
  const [operation, setOperation] = useState<PromptHistoryNavigation["operation"]>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<HistoryErrorState>(null);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const request = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const retry = useRef<(() => void) | null>(null);
  const activeSearch = useRef<{ target: SearchMessageTarget; open: () => void } | null>(null);
  const scope = useRef({ key, client, generation });
  const currentScope = scope.current.key === key && scope.current.client === client && scope.current.generation === generation;

  const cancel = useCallback(() => {
    activeSearch.current = null;
    request.current?.abort();
    request.current = null;
    retry.current = null;
    setTarget(null);
    setLoading(false);
    setError(null);
  }, []);

  const latest = useCallback(() => {
    cancel();
    publishPages([]);
  }, [cancel, publishPages]);

  useEffect(() => {
    const previous = scope.current;
    const recheck = previous.key === key && previous.client === client && previous.generation !== generation
      ? activeSearch.current : null;
    scope.current = { key, client, generation };
    latest();
    if (recheck) {
      if (generation && generation === recheck.target.generation) recheck.open();
      else {
        activeSearch.current = recheck;
        setOperation("search");
        setError({ key: "changed" });
      }
    }
    setIndex(null);
    indexSnapshot.current = undefined;
    setIndexError(null);
    return () => request.current?.abort();
  }, [key, client, enabled, latest, generation]);

  useEffect(() => {
    if (!enabled || !key) return;
    const controller = new AbortController();
    void fetchPromptIndex(getToken(), key, controller.signal, indexSnapshot.current).then((snapshot) => {
      if (controller.signal.aborted) return;
      if (snapshot === indexSnapshot.current) { setIndexError(null); return; }
      indexSnapshot.current = snapshot;
      setIndex({ key, prompts: snapshot.prompts.filter((item) => !isSystemCommandTurnId(item.turnId)) });
      setIndexError(null);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setIndexError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => controller.abort();
  }, [client, enabled, getToken, key, version, refresh, generation]);

  const indexedPrompts = useMemo<PromptAnchor[]>(() => {
    if (!index) return [];
    return index.prompts.map((item, position) => ({
      ...item,
      index: position,
      label: item.preview.replace(/\s+/g, " ").trim().slice(0, 80)
        || t("thread.promptNavigator.promptFallback", { index: position + 1 }),
    }));
  }, [index, t]);

  const indexed = useMemo(() => {
    const ids = new Set<string>();
    const inputIds = new Set<string>();
    const turns = new Map<string, PromptAnchor | null>();
    for (const prompt of indexedPrompts) {
      ids.add(prompt.id);
      if (prompt.inputId) inputIds.add(prompt.inputId);
      if (prompt.turnId) turns.set(prompt.turnId, turns.has(prompt.turnId) ? null : prompt);
    }
    return { ids, inputIds, turns };
  }, [indexedPrompts]);
  const disabledCache = useRef<PromptAnchorCache | null>(null);
  const localCache = useRef<{ index: PromptAnchor[]; locale: string; users: UIMessage[]; responses: string; prompts: PromptAnchor[] }>();
  const locale = i18n.resolvedLanguage || i18n.language;
  const prompts = useMemo(() => {
    if (!enabled) return cachedUserPromptAnchors(disabledCache, messages, locale);
    if (!currentScope || index?.key !== key) return [];
    // Live rows can still have optimistic render ids after admission. Match the
    // host's unambiguous original transport id and content, not text alone.
    const users = messages.filter((message) => {
      if (message.role !== "user" || indexed.ids.has(message.id)
        || (message.inputId && indexed.inputIds.has(message.inputId))) return false;
      const admitted = message.turnId ? indexed.turns.get(message.turnId) : null;
      return !admitted || admitted.preview !== message.content.trim().slice(0, 320);
    });
    if (!users.length) return indexedPrompts;
    // Refresh consumed-input previews at response boundaries, not on every token.
    let responses = "";
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i];
      if (message.responseInputIds === undefined) continue;
      responses += `${message.id}\0${message.responseInputIds.join(",")}\0${message.isStreaming ? "" : message.content.slice(0, 240)}\x01`;
    }
    const cached = localCache.current;
    if (cached?.index === indexedPrompts && cached.locale === locale && cached.responses === responses && users.length === cached.users.length
      && users.every((user, position) => samePromptUserMessage(user, cached.users[position]))) return cached.prompts;
    const localIds = new Set(users.map((message) => message.id));
    const local = userPromptAnchors(messages).filter((prompt) => localIds.has(prompt.id));
    // Directory order is logical admission order. Unknown legacy times are zero,
    // not a reason to move an old prompt ahead of its preceding inputs.
    const merged = [...indexedPrompts, ...local].map((prompt, position) => ({ ...prompt, index: position }));
    localCache.current = { index: indexedPrompts, locale, users, responses, prompts: merged };
    return merged;
  }, [currentScope, enabled, index?.key, indexed, indexedPrompts, key, locale, messages]);

  const expandTraceDetail = useCallback((ref: string, rows: UIMessage[]) => {
    publishPages(pagesRef.current.map((page) => {
      if (!page.messages.some((message) => message.traceDetail?.ref === ref)) return page;
      const details = new Map(page.details).set(ref, rows);
      return { ...page, messages: expandDetails(page.messages, details), details };
    }));
  }, [publishPages]);

  const read = useCallback(async (cursor: string, direction: "before" | "after",
    destination?: { id: string; search?: SearchMessageTarget }, resume?: HistoryPage[]) => {
    const { id, search } = destination ?? {};
    // Boundary inputs can arrive before loading renders; only a new jump supersedes a read.
    if (!key || (!id && request.current)) return;
    if (!search) activeSearch.current = null;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setOperation(search ? "search" : id ? "jump" : direction === "before" ? "older" : "newer");
    setLoading(true);
    setError(null);
    retry.current = null;
    let staged = resume ?? pagesRef.current;
    let retryRead: (() => void) | null = null;
    try {
      while (true) {
        const requestedCursor = cursor;
        const retryPages = staged;
        retryRead = () => { void read(requestedCursor, direction, destination, retryPages); };
        const body = await fetchWebuiThread(getToken(), key, {
          [direction]: cursor, limit: 24, signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!body) throw new HistoryError(search ? "changed" : "unavailable");
        const pageGeneration = body.page?.history_generation;
        const expectedGeneration = search ? generation : !id ? staged[0]?.body.page?.history_generation : null;
        if ((search?.generation && search.generation !== pageGeneration)
          || (pageGeneration && expectedGeneration && pageGeneration !== expectedGeneration)) {
          throw new HistoryError("changed");
        }
        const turn = body.page?.record_range?.turn;
        const page: HistoryPage = { body, messages: projectWebuiThreadMessages(projectThreadEvents(body.events)), details: new Map(),
          completion: body.events.find((event) => event.event === "turn_end")
            ?? (!id && turn !== undefined ? staged.find((saved) => saved.body.page?.record_range?.turn === turn)?.completion : undefined) };
        if (id && !page.messages.some((message) => message.id === id)) {
          if (!search) setRefresh((value) => value + 1);
          throw new HistoryError("changed");
        }
        // Trace details can finish while this read is pending; preserve those visible updates.
        const updated = staged.map((saved) => pagesRef.current.find((current) => current.body === saved.body) ?? saved);
        if (updated.some((saved, index) => saved !== staged[index])) staged = updated;
        if (!id && page.completion) {
          staged = retainFragmentCompletion(staged, page);
          const retained = retainFragmentCompletion(pagesRef.current, page);
          if (retained.some((saved, index) => saved !== pagesRef.current[index])) {
            publishPages(retained);
          }
        }
        // Only fragments need the staged raw context. Self-contained pages extend
        // the readable window, not the bookkeeping pages traversed on the way here.
        const source = body.page?.record_range ? staged : pagesRef.current;
        const expanded = id ? [page] : direction === "before" ? [page, ...source] : [...source, page];
        // Compare before eviction: a full window can gain content without growing.
        const previous = projectHistoryWindow(source);
        const prepared = projectHistoryWindow(expanded);
        const ready = id || !sameHistoryContent(
          historyContentSnapshot(previous.messages, previous.forkBoundaryMessageCount),
          historyContentSnapshot(prepared.messages, prepared.forkBoundaryMessageCount),
        );
        const nextCursor = direction === "before" ? body.page?.before_cursor : body.page?.after_cursor;
        const more = direction === "before" ? body.page?.has_more_before : body.page?.has_more_after;
        if (!id && more && (!nextCursor || nextCursor === cursor)) throw new HistoryError("cursorStalled");
        if (!ready && direction === "before" && body.fork_boundary_event_index !== undefined) {
          // Admit the crossed boundary without ending a pull that still has no
          // visible content before it. It must survive discarded staging pages.
          publishPages(pagesRef.current.map((saved, index) => index === 0 ? { ...saved, forkBoundaryBefore: true } : saved));
        }
        // At most three bounded server pages; intermediate pages do not complete the operation.
        staged = expanded.length <= HISTORY_PAGE_LIMIT ? expanded
          : direction === "before" ? expanded.slice(0, HISTORY_PAGE_LIMIT) : expanded.slice(-HISTORY_PAGE_LIMIT);
        if (ready || !more) {
          // Reaching the end through bookkeeping must not evict the readable window.
          if (!ready) staged = pagesRef.current.map((saved, index, current) => {
            if (index !== (direction === "before" ? 0 : current.length - 1)) return saved;
            const boundary = direction === "before"
              ? { before_cursor: nextCursor ?? null, has_more_before: false }
              : { after_cursor: nextCursor ?? null, has_more_after: false };
            return { ...saved, body: { ...saved.body, page: { ...saved.body.page, ...boundary } } };
          });
          publishPages(staged);
          if (id) setTarget({ id, sequence: ++sequence.current, ...(search && { search: true }) });
          break;
        }
        cursor = nextCursor!;
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        retry.current = retryRead;
        setError(cause instanceof HistoryError ? { key: cause.key } : { message: cause instanceof Error ? cause.message : String(cause) });
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }, [generation, getToken, key, publishPages]);

  // A selection is an intent, not a subscription: later live tokens and index
  // refreshes must not replay it or steal the viewport from the reader.
  const searchContext = useRef({ messages, read, generation });
  searchContext.current = { messages, read, generation };
  const openSearch = useCallback((searchTarget: SearchMessageTarget) => {
    cancel();
    const open = () => {
      activeSearch.current = { target: searchTarget, open };
      const { messageId: id, cursor, generation: hitGeneration } = searchTarget;
      const context = searchContext.current;
      const currentPages = pagesRef.current;
      // A positional id may be reused after a history rewrite. Never trust a
      // persisted anchor against an unversioned cache, even if the id exists.
      const validCache = (version?: string | null) => !cursor || (!!hitGeneration && hitGeneration === version);
      const stale = !!hitGeneration && !!context.generation && hitGeneration !== context.generation;
      const inWindow = !stale && currentPages.length > 0 && validCache(currentPages[0].body.page?.history_generation)
        && projectHistoryWindow(currentPages).messages.some((row) => row.id === id);
      if (inWindow || (!stale && validCache(context.generation) && context.messages.some((row) => row.id === id))) {
        if (!inWindow) publishPages([]);
        setError(null);
        setTarget({ id, sequence: ++sequence.current, search: true });
      } else if (!stale && key && cursor) {
        void context.read(cursor, "after", { id, search: searchTarget });
      } else {
        setOperation("search");
        setError({ key: "changed" });
      }
    };
    open();
  }, [key, cancel, publishPages]);

  useEffect(() => {
    if (!selection) return;
    openSearch(selection);
    return () => {
      if (activeSearch.current?.target === selection) cancel();
      else if (!activeSearch.current) setTarget(current => current?.search ? null : current);
    };
  }, [client, selection, cancel, openSearch]);

  const first = pages[0]?.body.page;
  const last = pages[pages.length - 1]?.body.page;
  const window = useMemo(() => currentScope && pages.length ? projectHistoryWindow(pages) : null,
    [currentScope, pages]);

  const boundaryRef = useRef({
    error,
    operation,
    first,
    last,
    prompts,
    enabled,
    read,
  });
  boundaryRef.current = {
    error,
    operation,
    first,
    last,
    prompts,
    enabled,
    read,
  };

  const retryAction = useCallback(() => {
    if (boundaryRef.current.error) retry.current?.();
    else setRefresh((value) => value + 1);
  }, []);

  const jumpAction = useCallback((id: string) => {
    const { prompts: currentPrompts, enabled: isEnabled, read: readPage } = boundaryRef.current;
    const prompt = currentPrompts.find((item) => item.id === id);
    if (isEnabled && prompt?.cursor) void readPage(prompt.cursor, "after", { id });
  }, []);

  const olderAction = useCallback(() => {
    const { error: curError, operation: curOp, first: curFirst, read: readPage } = boundaryRef.current;
    if (curError && curOp === "older") {
      retry.current?.();
      return;
    }
    const cursor = curFirst?.before_cursor;
    if (cursor) void readPage(cursor, "before");
  }, []);

  const newerAction = useCallback(() => {
    const { error: curError, operation: curOp, last: curLast, read: readPage } = boundaryRef.current;
    if (curError && curOp === "newer") {
      retry.current?.();
      return;
    }
    const cursor = curLast?.after_cursor;
    if (cursor) void readPage(cursor, "after");
  }, []);

  const resolvedTarget = currentScope ? target : null;
  const resolvedLoading = currentScope && loading;
  const resolvedOperation = currentScope && (loading || error) ? operation : null;
  const resolvedPageError = error
    ? ("key" in error ? t(`thread.history.errors.${error.key}`) : error.message)
    : null;
  const resolvedError = currentScope ? resolvedPageError ?? (loading ? null : indexError) : null;
  const searchRetryable = resolvedOperation === "search" && !(error && "key" in error && error.key === "changed");

  return useMemo(() => ({
    prompts,
    window,
    target: resolvedTarget,
    loading: resolvedLoading,
    operation: resolvedOperation,
    error: resolvedError,
    searchRetryable,
    openSearch,
    cancel,
    latest,
    expandTraceDetail,
    retry: retryAction,
    jump: jumpAction,
    older: olderAction,
    newer: newerAction,
  }), [
    prompts,
    window,
    resolvedTarget,
    resolvedLoading,
    resolvedOperation,
    resolvedError,
    searchRetryable,
    openSearch,
    cancel,
    latest,
    expandTraceDetail,
    retryAction,
    jumpAction,
    olderAction,
    newerAction,
  ]);
}

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PromptTarget } from "@/application/viewport/history-window";
import { cachedUserPromptAnchors, promptDirectory, type PromptAnchor, type PromptAnchorCache } from "@/components/thread/promptNavigation";
import { fetchPromptIndex, fetchWebuiThread, type SearchMessageTarget } from "@/lib/api";
import { isSystemCommandTurnId } from "@/lib/nanobot-client";
import { historyContentSnapshot, projectWebuiThreadMessages, sameHistoryContent } from "@/lib/thread-display-projection";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import { joinThreadFragments } from "@/lib/thread-page-fragments";
import type { PromptIndex, ThreadProjectionEvent, UIMessage, WebuiThreadPersistedPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
export interface PromptHistoryNavigation {
  prompts: PromptAnchor[];
  window: { messages: UIMessage[]; userMessageOffset: number; hasMoreBefore: boolean; hasMoreAfter: boolean; forkBoundaryMessageCount: number | null } | null;
  target: (PromptTarget & { sequence: number }) | null; operation: "jump" | "search" | "older" | "newer" | null;
  loading: boolean; error: string | null; searchRetryable?: boolean; jump: (id: string) => void; older: () => void;
  newer: () => void; cancel: () => void; latest: () => void; retry: () => void;
  expandTraceDetail: (ref: string, rows: UIMessage[]) => void;
}
interface HistoryPage {
  messages: UIMessage[]; body: WebuiThreadPersistedPayload; details: Map<string, UIMessage[]>;
  completion?: Extract<ThreadProjectionEvent, { event: "turn_end" }>; forkBoundaryBefore?: boolean;
}
class HistoryError extends Error {
  constructor(readonly key: "changed" | "unavailable" | "cursorStalled") { super(key); }
}
type Load = { operation: NonNullable<PromptHistoryNavigation["operation"]>; error?: Error; retry?: () => void };
type Destination = { id: string; search?: SearchMessageTarget };
const HISTORY_PAGE_LIMIT = 3;
const project = (events: ThreadProjectionEvent[]) => projectWebuiThreadMessages(projectThreadEvents(events));
const fragmentTurn = (page: HistoryPage) => page.body.page?.record_range?.turn;
const projectedWindows = new WeakMap<HistoryPage[], NonNullable<PromptHistoryNavigation["window"]>>();
function retainFragmentCompletion(pages: HistoryPage[], page: HistoryPage) {
  const turn = fragmentTurn(page);
  const missing = (saved: HistoryPage) => fragmentTurn(saved) === turn && saved.completion !== page.completion;
  return turn === undefined || !page.completion || !pages.some(missing) ? pages
    : pages.map(saved => missing(saved) ? { ...saved, completion: page.completion } : saved);
}
const expandDetails = (messages: UIMessage[], details: ReadonlyMap<string, UIMessage[]>): UIMessage[] =>
  messages.flatMap(m => {
    const rows = m.traceDetail && details.get(m.traceDetail.ref);
    return rows ? rows.map(row => ({ ...row, activitySegmentId: m.activitySegmentId })) : [m];
  });
function projectHistoryWindow(pages: HistoryPage[]) {
  const cached = projectedWindows.get(pages);
  if (cached) return cached;
  const messages: UIMessage[] = [];
  let boundary: number | null = null;
  const projectionBody = (p: HistoryPage) => p.forkBoundaryBefore ? { ...p.body, fork_boundary_event_index: 0 } : p.body;
  for (let idx = 0; idx < pages.length; idx++) {
    const page = pages[idx], turn = fragmentTurn(page);
    let body = projectionBody(page), rows = page.messages;
    if (turn !== undefined) {
      let joined = joinThreadFragments([], body), completion = page.completion;
      const details = new Map(page.details);
      while (idx + 1 < pages.length && fragmentTurn(pages[idx + 1]) === turn) {
        const next = pages[++idx];
        joined = joinThreadFragments(joined.pages, projectionBody(next));
        completion = next.completion ?? completion;
        for (const [ref, detail] of next.details) details.set(ref, detail);
      }
      body = joined.body;
      const events = completion && !body.events.some(e => e.event === "turn_end") ? [...body.events, completion] : body.events;
      rows = expandDetails(project(events), details);
    }
    const eventIndex = body.fork_boundary_event_index;
    if (eventIndex !== undefined) boundary = messages.length + project(body.events.slice(0, eventIndex)).length;
    messages.push(...rows);
  }
  const first = pages[0]?.body.page;
  const window = {
    messages, userMessageOffset: first?.user_message_offset ?? 0, forkBoundaryMessageCount: boundary,
    hasMoreBefore: first?.has_more_before === true, hasMoreAfter: pages.at(-1)?.body.page?.has_more_after === true,
  };
  projectedWindows.set(pages, window);
  return window;
}
const content = (pages: HistoryPage[]) => {
  const { messages, forkBoundaryMessageCount } = projectHistoryWindow(pages);
  return historyContentSnapshot(messages, forkBoundaryMessageCount);
};
export function usePromptHistory(
  key: string | null, version: number, messages: UIMessage[], generation?: string | null, selection?: SearchMessageTarget,
): PromptHistoryNavigation & { openSearch: (hit: SearchMessageTarget) => void } {
  const { t, i18n } = useTranslation();
  const { client, getToken, webuiCapabilities } = useClient();
  const enabled = !!key && webuiCapabilities.includes("webui.prompt-navigation.v1");
  const scope = useRef({ key, client, generation, index: undefined as PromptIndex | undefined });
  const currentScope = scope.current.key === key && scope.current.client === client && scope.current.generation === generation;
  const [index, setIndex] = useState<PromptIndex>();
  const [indexError, setIndexError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [pages, setPages] = useState<HistoryPage[]>([]);
  const [target, setTarget] = useState<PromptHistoryNavigation["target"]>(null);
  const [load, setLoad] = useState<Load | null>(null);
  const directory = useMemo(() => index && promptDirectory(index.prompts
    .filter(item => !isSystemCommandTurnId(item.turnId))
    .map((item, pos) => ({
      ...item, label: item.preview.replace(/\s+/g, " ").trim().slice(0, 80) || t("thread.promptNavigator.promptFallback", { index: pos + 1 }),
    }))), [index, t]);
  const cache = useRef<PromptAnchorCache | null>(null);
  const locale = i18n.resolvedLanguage || i18n.language;
  const prompts = useMemo(() => enabled && (!currentScope || !directory) ? []
    : cachedUserPromptAnchors(cache, messages, locale, enabled ? directory : undefined),
  [currentScope, enabled, directory, locale, messages]);
  // Commands stay stable across stream frames. Reads own their cursor and staged pages;
  // only the published pages are shared with trace expansions and subsequent commands.
  const live = useRef({ key, generation, getToken, enabled, messages, prompts, load, pages });
  live.current = { key, generation, getToken, enabled, messages, prompts, load, pages };
  const [session] = useState(() => {
    let request: AbortController | null = null, searchTarget: SearchMessageTarget | null = null;
    let published: HistoryPage[] = [], sequence = 0;
    const publish = (next: HistoryPage[]) => { published = next; setPages(next); };
    const refreshIndex = () => setRefresh(v => v + 1);
    const select = ({ id, search }: Destination) => setTarget({ id, sequence: ++sequence, query: search?.query });
    const cancel = () => { searchTarget = null; request?.abort(); request = null; setTarget(null); setLoad(null); };
    const latest = () => { cancel(); publish([]); };
    async function read(cursor: string, direction: "before" | "after", destination?: Destination, staged = published) {
      const { key, generation, getToken } = live.current, { id, search } = destination ?? {};
      if (!key || (!id && request)) return;
      if (!search) searchTarget = null;
      request?.abort();
      const controller = request = new AbortController(), before = direction === "before";
      const operation = search ? "search" : id ? "jump" : before ? "older" : "newer";
      setLoad({ operation });
      let attempt = staged;
      try {
        while (true) {
          attempt = staged;
          const body = await fetchWebuiThread(getToken(), key, { [direction]: cursor, limit: 24, signal: controller.signal });
          if (controller.signal.aborted) return;
          if (!body) throw new HistoryError(search ? "changed" : "unavailable");
          const pageGeneration = body.page?.history_generation;
          const expected = search ? generation : !id ? staged[0]?.body.page?.history_generation : null;
          if ((search?.generation && search.generation !== pageGeneration)
            || (pageGeneration && expected && pageGeneration !== expected)) throw new HistoryError("changed");
          const turn = body.page?.record_range?.turn;
          const page: HistoryPage = {
            body, messages: project(body.events), details: new Map(),
            completion: body.events.find(e => e.event === "turn_end")
              ?? (!id && turn !== undefined ? staged.find(s => fragmentTurn(s) === turn)?.completion : undefined),
          };
          if (destination && id) {
            if (!page.messages.some(m => m.id === id)) { if (!search) refreshIndex(); throw new HistoryError("changed"); }
            const result = [page];
            projectHistoryWindow(result); // Validate joined fragments before replacing the current window.
            publish(result);
            select(destination);
            break;
          }
          // Preserve details expanded while fetching, even across invisible fragment scans.
          const updated = staged.map(saved => published.find(cur => cur.body === saved.body) ?? saved);
          if (updated.some((saved, idx) => saved !== staged[idx])) staged = updated;
          const retained = retainFragmentCompletion(published, page);
          if (retained !== published) publish(retained);
          const source = turn === undefined ? published : retainFragmentCompletion(staged, page);
          const expanded = before ? [page, ...source] : [...source, page];
          const ready = !sameHistoryContent(content(source), content(expanded));
          const next = before ? body.page?.before_cursor : body.page?.after_cursor;
          const more = before ? body.page?.has_more_before : body.page?.has_more_after;
          if (more && (!next || next === cursor)) throw new HistoryError("cursorStalled");
          staged = expanded.length <= HISTORY_PAGE_LIMIT ? expanded
            : before ? expanded.slice(0, HISTORY_PAGE_LIMIT) : expanded.slice(-HISTORY_PAGE_LIMIT);
          if (ready) { publish(staged); break; }
          if (before && body.fork_boundary_event_index !== undefined) {
            publish(published.map((saved, idx) => idx === 0 ? { ...saved, forkBoundaryBefore: true } : saved));
          }
          if (!more) {
            const boundary = before ? { before_cursor: next ?? null, has_more_before: false }
              : { after_cursor: next ?? null, has_more_after: false };
            publish(published.map((saved, idx) => idx !== (before ? 0 : published.length - 1) ? saved
              : { ...saved, body: { ...saved.body, page: { ...saved.body.page, ...boundary } } }));
            break;
          }
          cursor = next!;
        }
        setLoad(null);
      } catch (cause) {
        if (!controller.signal.aborted) setLoad({
          operation, error: cause instanceof Error ? cause : new Error(String(cause)),
          retry: () => { void read(cursor, direction, destination, attempt); },
        });
      } finally { if (request === controller) request = null; }
    }
    const page = (before: boolean) => {
      const { load, pages } = live.current;
      if (load?.error && load.operation === (before ? "older" : "newer")) return load.retry?.();
      const cursor = before ? pages[0]?.body.page?.before_cursor : pages.at(-1)?.body.page?.after_cursor;
      if (cursor) void read(cursor, before ? "before" : "after");
    };
    function openSearch(hit: SearchMessageTarget, recheck = false) {
      cancel();
      searchTarget = hit;
      const { key, generation, messages } = live.current, { messageId: id, cursor, generation: hitGen } = hit;
      const stale = recheck ? !generation || hitGen !== generation : !!hitGen && !!generation && hitGen !== generation;
      const valid = (v?: string | null) => !stale && (!cursor || (!!hitGen && hitGen === v));
      const matches = (row: UIMessage) => row.id === id;
      const inWindow = published.length && valid(published[0].body.page?.history_generation)
        && projectHistoryWindow(published).messages.some(matches);
      const destination = { id, search: hit };
      if (inWindow || (valid(generation) && messages.some(matches))) { if (!inWindow) publish([]); select(destination); }
      else if (!stale && key && cursor) void read(cursor, "after", destination);
      else setLoad({ operation: "search", error: new HistoryError("changed") });
    }
    const actions = {
      cancel, latest, openSearch, older: () => page(true), newer: () => page(false),
      retry: () => { const { load } = live.current; if (load?.error) load.retry?.(); else refreshIndex(); },
      jump: (id: string) => {
        const cursor = live.current.enabled && live.current.prompts.find(item => item.id === id)?.cursor;
        if (cursor) void read(cursor, "after", { id });
      },
      expandTraceDetail: (ref: string, rows: UIMessage[]) => publish(published.map(p => {
        if (!p.messages.some(m => m.traceDetail?.ref === ref)) return p;
        const details = new Map(p.details).set(ref, rows);
        return { ...p, messages: expandDetails(p.messages, details), details };
      })),
    };
    return {
      actions, abort: () => request?.abort(),
      reset(recheck: boolean) { const hit = recheck && searchTarget; latest(); if (hit) openSearch(hit, true); },
      deselect(hit: SearchMessageTarget) {
        if (searchTarget === hit) cancel();
        else if (!searchTarget) setTarget(cur => cur?.query ? null : cur);
      },
    };
  });
  useEffect(() => {
    const prev = scope.current;
    scope.current = { key, client, generation, index: undefined };
    session.reset(prev.key === key && prev.client === client && prev.generation !== generation);
    setIndex(undefined);
    setIndexError(null);
    return session.abort;
  }, [key, client, enabled, session, generation]);
  useEffect(() => {
    if (!enabled || !key) return;
    const controller = new AbortController();
    void fetchPromptIndex(getToken(), key, controller.signal, scope.current.index).then(snapshot => {
      if (controller.signal.aborted) return;
      scope.current.index = snapshot;
      setIndex(snapshot);
      setIndexError(null);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setIndexError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => controller.abort();
  }, [client, enabled, getToken, key, version, refresh, generation]);
  useEffect(() => {
    if (!selection) return;
    session.actions.openSearch(selection);
    return () => session.deselect(selection);
  }, [client, key, selection, session]);
  const operation = currentScope ? load?.operation ?? null : null;
  const loading = !!operation && !load?.error;
  const failure = load?.error;
  const pageError = failure instanceof HistoryError ? t(`thread.history.errors.${failure.key}`) : failure?.message;
  const error = currentScope && !loading ? pageError ?? indexError : null;
  const searchRetryable = operation === "search" && !(failure instanceof HistoryError && failure.key === "changed");
  const window = currentScope && pages.length ? projectHistoryWindow(pages) : null;
  return useMemo(() => ({
    ...session.actions, prompts, window, target: currentScope ? target : null, loading, operation, error, searchRetryable,
  }), [session, prompts, window, currentScope, target, loading, operation, error, searchRetryable]);
}

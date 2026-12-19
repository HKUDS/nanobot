import { useEffect, useMemo, useRef, useState } from "react";

import { useSettledSearch } from "@/components/ui/search";
import { searchSessionHistory, type HistorySearchHit } from "@/lib/api";

export function useHistorySearchInput(value: string) {
  const normalizedQuery = value.trim().toLowerCase();
  return { ...useSettledSearch(normalizedQuery, 120), normalizedQuery };
}

/** A catalog requests one hit per chat; a single chat pages through matching messages. */
export function useHistorySearch(getToken: (() => string) | undefined, query: string, chatIds: string[] | string) {
  // Catalog reordering must not restart a scan. Use the most recent order at launch.
  const scope = useMemo(() => JSON.stringify(Array.isArray(chatIds) ? [...chatIds].sort() : chatIds), [chatIds]);
  const rankedIds = useRef(chatIds);
  useEffect(() => { rankedIds.current = chatIds; }, [chatIds]);
  const [attempt, setAttempt] = useState(0);
  const job = useMemo(() => getToken && query && scope !== "[]" ? { getToken, query, scope, attempt } : null,
    [getToken, query, scope, attempt]);
  const [result, setResult] = useState<{ job: typeof job; pending: boolean; matches: readonly HistorySearchHit[];
    more?: () => void; error?: string }>();
  useEffect(() => {
    if (!job) return;
    const controller = new AbortController();
    const { signal } = controller;
    const ids = rankedIds.current;
    let matches: readonly HistorySearchHit[] = [];
    const read = async (messageCursor?: string) => {
      if (signal.aborted) return;
      if (messageCursor) setResult({ job, pending: true, matches });
      try {
        while (true) {
          const request = typeof ids === "string" ? { chatId: ids, messageCursor } : ids;
          const page = await searchSessionHistory(job.getToken(), job.query, request, signal, hits => {
            matches = hits;
            if (!signal.aborted) setResult({ job, pending: true, matches });
          });
          if (signal.aborted) return;
          if (typeof ids === "string") {
            if (page.matches.some(hit => hit.chatId !== ids) || (page.messageCursor && page.messageCursor === messageCursor)) {
              throw new Error("Invalid message search page");
            }
            matches = [...matches, ...page.matches];
            messageCursor = page.messageCursor;
            // A time slice with no hits is not an empty search result.
            if (messageCursor && !page.matches.length) continue;
          } else {
            matches = page.matches;
          }
          setResult({ job, pending: false, matches, more: messageCursor ? () => void read(messageCursor) : undefined });
          return;
        }
      } catch (error) {
        if (!signal.aborted) setResult({ job, pending: false, matches, error: error instanceof Error ? error.message : String(error) });
      }
    };
    void read();
    return () => controller.abort();
  }, [job]);
  const current = result?.job === job ? result : undefined;
  return { pending: !!job && (current?.pending ?? true), matches: current?.matches, error: current?.error,
    more: current?.more, retry: () => setAttempt(n => n + 1) };
}

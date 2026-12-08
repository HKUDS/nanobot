import { useEffect, useMemo, useRef, useState } from "react";

import { searchSessionHistory, type HistorySearchHit } from "@/lib/api";

/** Cache updates and unrelated catalog changes must not restart a gateway scan. */
export function useHistorySearch(getToken: (() => string) | undefined, query: string, chatIds: string[]) {
  // The request prioritizes the most recent conversations at launch, but a
  // timestamp change during the scan only reorders the rendered results.
  const scope = useMemo(() => JSON.stringify([...chatIds].sort()), [chatIds]);
  const rankedIds = useRef(chatIds);
  useEffect(() => { rankedIds.current = chatIds; }, [chatIds]);
  const [attempt, setAttempt] = useState(0);
  const job = useMemo(() => getToken && query && scope !== "[]" ? { getToken, query, scope, attempt } : null,
    [getToken, query, scope, attempt]);
  const [result, setResult] = useState<{ job: typeof job; matches?: Map<string, HistorySearchHit>; error?: string }>();
  useEffect(() => {
    if (!job) return;
    const controller = new AbortController();
    void searchSessionHistory(job.getToken(), job.query, rankedIds.current, controller.signal).then(({ matches }) => {
      if (!controller.signal.aborted) setResult({ job, matches: new Map(matches.map(hit => [hit.chatId, hit])) });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setResult({ job, error: error instanceof Error ? error.message : String(error) });
    });
    return () => controller.abort();
  }, [job]);
  const current = result?.job === job ? result : undefined;
  return { pending: !!job && !current, matches: current?.matches, error: current?.error,
    retry: () => setAttempt(n => n + 1) };
}

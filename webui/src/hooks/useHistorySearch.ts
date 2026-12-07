import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useToast } from "@/components/ui/toast";
import { searchSessionHistory, type HistorySearchHit } from "@/lib/api";

/** Cache updates and unrelated catalog changes must not restart a gateway scan. */
export function useHistorySearch(getToken: (() => string) | undefined, query: string, chatIds: string[]) {
  const scope = useMemo(() => JSON.stringify(chatIds), [chatIds]);
  const job = useMemo(() => getToken && query && scope !== "[]" ? { getToken, query, scope } : null,
    [getToken, query, scope]);
  const [result, setResult] = useState<{ job: typeof job; matches?: Map<string, HistorySearchHit>; failed?: boolean }>();
  const toast = useToast();
  const { t } = useTranslation();
  useEffect(() => {
    if (!job) return;
    const controller = new AbortController();
    void searchSessionHistory(job.getToken(), job.query, JSON.parse(job.scope), controller.signal).then(({ matches }) => {
      if (!controller.signal.aborted) setResult({ job, matches: new Map(matches.map(hit => [hit.chatId, hit])) });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setResult({ job, failed: true });
      toast?.({ tone: "error", message: t("message.agentActivity.searchFailedPlain"),
        detail: error instanceof Error ? error.message : undefined, dedupeKey: "history-search" });
    });
    return () => controller.abort();
  }, [job, t, toast]);
  return { pending: !!job && result?.job !== job, matches: result?.job === job ? result.matches : undefined,
    failed: result?.job === job && result.failed };
}

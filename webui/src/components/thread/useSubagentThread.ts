import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { usePageVisibility } from "@/hooks/usePageVisibility";
import { fetchSubagentThread, fetchSubagentThreadTraceDetail } from "@/lib/api";
import { isActiveSubagentTask } from "@/lib/subagent-tasks";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import type { SubagentTaskSnapshot, ThreadProjectionEvent, UIMessage, WebuiThreadPersistedPayload } from "@/lib/types";

const LIVE_POLL_INTERVAL_MS = 1500;

export function useSubagentThread({ token, sessionKey, task, historyEnabled }: {
  token: string;
  sessionKey: string;
  task: SubagentTaskSnapshot;
  historyEnabled: boolean;
}) {
  const visible = usePageVisibility() && historyEnabled;
  const [thread, setThread] = useState<WebuiThreadPersistedPayload | null>(null);
  const [expandedDetails, setExpandedDetails] = useState<Record<string, ThreadProjectionEvent[]>>({});
  const [error, setError] = useState<string | null>(null);
  const refreshRef = useRef<() => void>();
  const retry = useCallback(() => { void refreshRef.current?.(); }, []);
  const detailRequests = useRef(new Map<string, Promise<void>>());
  const { task_id: taskId, task_description, created_at, result, completed_at } = task;
  const polling = visible && isActiveSubagentTask(task);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const { signal } = controller;
    let refreshing = false;
    let pending = false;
    refreshRef.current = async () => {
      if (refreshing) { pending = true; return; }
      refreshing = true;
      do {
        pending = false;
        setError(null);
        try {
          const payload = await fetchSubagentThread(token, sessionKey, taskId, signal);
          if (!signal.aborted) setThread(payload);
        } catch (reason) {
          if (!signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
        }
      } while (!signal.aborted && pending);
      refreshing = false;
    };
    return () => { refreshRef.current = undefined; controller.abort(); };
  }, [visible, sessionKey, taskId, token]);

  useEffect(() => { retry(); }, [retry, visible, sessionKey, taskId, task.revision, token]);
  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(retry, LIVE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [polling, retry, sessionKey, taskId]);

  useEffect(() => {
    detailRequests.current = new Map();
    setExpandedDetails({});
  }, [sessionKey, taskId]);

  const loadTraceDetails = useCallback(async (refs: string[]) => {
    if (!historyEnabled || !refs.length) return;
    const requests = detailRequests.current;
    await Promise.all(refs.map(ref => {
      const existing = requests.get(ref);
      if (existing) return existing;
      const request = fetchSubagentThreadTraceDetail(token, sessionKey, taskId, ref).then(({ events }) => {
        if (requests === detailRequests.current) setExpandedDetails(prev => prev[ref] === events ? prev : { ...prev, [ref]: events });
      }).finally(() => requests.delete(ref));
      requests.set(ref, request);
      return request;
    }));
  }, [historyEnabled, sessionKey, taskId, token]);

  const messages = useMemo(() => {
    if (!historyEnabled) {
      const summary: UIMessage[] = [{ id: `${taskId}-description`, role: "user", content: task_description, createdAt: created_at * 1000 }];
      if (result) summary.push({ id: `${taskId}-result`, role: "assistant", content: result, createdAt: (completed_at ?? created_at) * 1000 });
      return summary;
    }
    if (!thread) return [];
    const rows = projectThreadEvents(thread.events);
    if (!Object.keys(expandedDetails).length) return projectWebuiThreadMessages(rows);
    return projectWebuiThreadMessages(rows.flatMap(row => {
      const ref = row.traceDetail?.ref;
      const events = ref && expandedDetails[ref];
      return events ? projectThreadEvents(events).map((replacement, idx) => ({
        ...replacement, id: `detail:${ref}:${idx}`, activitySegmentId: row.activitySegmentId,
      })) : [row];
    }));
  }, [expandedDetails, historyEnabled, taskId, task_description, created_at, completed_at, result, thread]);

  const loading = historyEnabled && thread === null && error === null;
  return { messages, loading, error, activeTurnId: thread?.active_turn_id, retry, thread, loadTraceDetails };
}

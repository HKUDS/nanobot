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
  const pageVisible = usePageVisibility();
  const [thread, setThread] = useState<WebuiThreadPersistedPayload | null>(null);
  const [expandedDetails, setExpandedDetails] = useState<Record<string, ThreadProjectionEvent[]>>({});
  const [error, setError] = useState<string | null>(null);
  const refreshRef = useRef<(() => void) | null>(null);
  const detailRequestsRef = useRef(new Map<string, Promise<void>>());
  const scopeGenerationRef = useRef(0);
  const taskId = task.task_id;
  const active = isActiveSubagentTask(task);

  useEffect(() => {
    scopeGenerationRef.current += 1;
    detailRequestsRef.current.clear();
    setExpandedDetails({});
  }, [sessionKey, taskId]);

  useEffect(() => {
    if (!historyEnabled || !pageVisible) return;
    let cancelled = false;
    let refreshing = false;
    let pending = false;
    const controller = new AbortController();
    const refresh = async () => {
      if (refreshing) { pending = true; return; }
      refreshing = true;
      setError(null);
      try {
        const payload = await fetchSubagentThread(token, sessionKey, taskId, controller.signal);
        if (!cancelled) setThread(payload);
      } catch (reason) {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        refreshing = false;
        if (pending && !cancelled) { pending = false; void refresh(); }
      }
    };
    refreshRef.current = () => { void refresh(); };
    return () => { cancelled = true; refreshRef.current = null; controller.abort(); };
  }, [historyEnabled, pageVisible, sessionKey, taskId, token]);

  useEffect(() => {
    refreshRef.current?.();
  }, [historyEnabled, pageVisible, sessionKey, taskId, task.revision, token]);

  useEffect(() => {
    if (!historyEnabled || !pageVisible || !active) return;
    const timer = window.setInterval(() => {
      refreshRef.current?.();
    }, LIVE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [historyEnabled, pageVisible, active, sessionKey, taskId]);

  const loadTraceDetails = useCallback(async (refs: string[]) => {
    if (!historyEnabled || !refs.length) return;
    const generation = scopeGenerationRef.current;
    const requests = detailRequestsRef.current;
    await Promise.all(refs.map((ref) => {
      const requestKey = `${sessionKey}:${taskId}:${ref}`;
      const existing = requests.get(requestKey);
      if (existing) return existing;
      const request = fetchSubagentThreadTraceDetail(token, sessionKey, taskId, ref).then((detail) => {
        if (scopeGenerationRef.current !== generation) return;
        setExpandedDetails((prev) => (prev[ref] === detail.events ? prev : { ...prev, [ref]: detail.events }));
      }).finally(() => {
        if (requests.get(requestKey) === request) requests.delete(requestKey);
      });
      requests.set(requestKey, request);
      return request;
    }));
  }, [historyEnabled, sessionKey, taskId, token]);

  const messages = useMemo(() => {
    if (historyEnabled) {
      if (!thread) return [];
      const projected = projectThreadEvents(thread.events);
      const hasExpanded = Object.keys(expandedDetails).length > 0;
      const expanded = hasExpanded
        ? projected.flatMap((row) => {
            const ref = row.traceDetail?.ref;
            const detailEvents = ref ? expandedDetails[ref] : undefined;
            if (!detailEvents) return [row];
            return projectThreadEvents(detailEvents).map((replacement, idx) => ({
              ...replacement,
              id: `detail:${ref}:${idx}`,
              activitySegmentId: row.activitySegmentId,
            }));
          })
        : projected;
      return projectWebuiThreadMessages(expanded);
    }
    const summary: UIMessage[] = [{ id: `${taskId}-description`, role: "user", content: task.task_description, createdAt: task.created_at * 1000 }];
    if (task.result) summary.push({
      id: `${taskId}-result`,
      role: "assistant",
      content: task.result,
      createdAt: (task.completed_at ?? task.created_at) * 1000,
    });
    return summary;
  }, [expandedDetails, historyEnabled, taskId, task.task_description, task.created_at, task.completed_at, task.result, thread]);

  const retry = useCallback(() => refreshRef.current?.(), []);
  const loading = historyEnabled && thread === null && error === null;
  return { messages, loading, error, activeTurnId: thread?.active_turn_id, retry, thread, loadTraceDetails };
}

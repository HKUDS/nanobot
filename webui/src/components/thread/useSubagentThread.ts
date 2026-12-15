import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { usePageVisibility } from "@/hooks/usePageVisibility";
import { fetchSubagentThread } from "@/lib/api";
import { isActiveSubagentTask } from "@/lib/subagent-tasks";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import type { SubagentTaskSnapshot, UIMessage, WebuiThreadPersistedPayload } from "@/lib/types";

const LIVE_POLL_INTERVAL_MS = 1500;

export function useSubagentThread({ token, sessionKey, task, historyEnabled }: {
  token: string;
  sessionKey: string;
  task: SubagentTaskSnapshot;
  historyEnabled: boolean;
}) {
  const pageVisible = usePageVisibility();
  const [thread, setThread] = useState<WebuiThreadPersistedPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refreshRef = useRef<(() => void) | null>(null);
  const taskId = task.task_id;
  const active = isActiveSubagentTask(task);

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

  const messages = useMemo(() => {
    if (historyEnabled) return thread ? projectWebuiThreadMessages(projectThreadEvents(thread.events)) : [];
    const summary: UIMessage[] = [{ id: `${taskId}-description`, role: "user", content: task.task_description, createdAt: task.created_at * 1000 }];
    if (task.result) summary.push({
      id: `${taskId}-result`,
      role: "assistant",
      content: task.result,
      createdAt: (task.completed_at ?? task.created_at) * 1000,
    });
    return summary;
  }, [historyEnabled, taskId, task.task_description, task.created_at, task.completed_at, task.result, thread]);

  const retry = useCallback(() => refreshRef.current?.(), []);
  const loading = historyEnabled && thread === null && error === null;
  return { messages, loading, error, activeTurnId: thread?.active_turn_id, retry, thread };
}

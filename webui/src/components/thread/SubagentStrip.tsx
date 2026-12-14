import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  ArrowUpRight,
  CancelledTaskIcon,
  Check,
  ChevronDown,
  ChevronRight,
  DelegationIcon,
  ErrorTaskIcon,
  IncompleteTaskIcon,
  InterruptedTaskIcon,
  QueuedTaskIcon,
  StopIcon,
} from "@/icons";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import {
  cancelSubagentTask,
  fetchSubagentTasks,
  promoteSubagentTask,
} from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { SubagentState, SubagentTask } from "@/lib/types";
import { cn } from "@/lib/utils";

interface SubagentStripProps {
  client: NanobotClient;
  token: string;
  sessionKey: string;
  chatId: string;
  onOpenSubagentChat: (sessionKey: string) => void;
}

function isActiveState(state: SubagentState): boolean {
  return state === "queued" || state === "running";
}

function StateIcon({ state }: { state: SubagentState }) {
  switch (state) {
    case "running":
      return <LoadingRing className="size-3.5 shrink-0 text-primary" />;
    case "queued":
      return <QueuedTaskIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
    case "done":
      return <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />;
    case "incomplete":
      return <IncompleteTaskIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />;
    case "error":
      return <ErrorTaskIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />;
    case "cancelled":
      return <CancelledTaskIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
    case "interrupted":
      return <InterruptedTaskIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />;
  }
}

export function SubagentStrip({
  client,
  token,
  sessionKey,
  chatId,
  onOpenSubagentChat,
}: SubagentStripProps) {
  const { t } = useTranslation();
  const showToast = useToast();
  const [tasks, setTasks] = useState<SubagentTask[]>([]);
  const [expanded, setExpanded] = useState(true);
  const [busyTaskIds, setBusyTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadTasks = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await fetchSubagentTasks(token, sessionKey, signal);
        if (!mountedRef.current || signal?.aborted) return;
        setTasks(next);
      } catch {
        // Keep the current snapshot if a transient refresh fails.
      }
    },
    [sessionKey, token],
  );

  useEffect(() => {
    setTasks([]);
    const controller = new AbortController();
    void loadTasks(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadTasks]);

  useEffect(() => {
    const unsubscribeUpdate = client.onSessionUpdate((updatedChatId, scope) => {
      if (updatedChatId === chatId && scope === "subagents") {
        void loadTasks();
      }
    });
    const unsubscribeStatus = client.onStatus((status) => {
      if (status === "open") {
        void loadTasks();
      }
    });
    return () => {
      unsubscribeUpdate();
      unsubscribeStatus();
    };
  }, [chatId, client, loadTasks]);

  const setTaskBusy = useCallback((taskId: string, busy: boolean) => {
    setBusyTaskIds((current) => {
      const next = new Set(current);
      if (busy) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }, []);

  const handleOpen = useCallback(
    async (task: SubagentTask) => {
      if (task.promoted) {
        onOpenSubagentChat(task.session_key);
        return;
      }
      setTaskBusy(task.task_id, true);
      try {
        const result = await promoteSubagentTask(client, sessionKey, task.task_id);
        if (mountedRef.current) {
          setTasks((current) =>
            current.map((item) => (item.task_id === task.task_id ? result.task : item)),
          );
        }
        onOpenSubagentChat(result.session_key);
      } catch {
        showToast?.({
          message: t("subagent.openFailed"),
          tone: "error",
        });
      } finally {
        if (mountedRef.current) setTaskBusy(task.task_id, false);
      }
    },
    [client, onOpenSubagentChat, sessionKey, setTaskBusy, showToast, t],
  );

  const handleStop = useCallback(
    async (task: SubagentTask) => {
      setTaskBusy(task.task_id, true);
      try {
        const updated = await cancelSubagentTask(client, sessionKey, task.task_id);
        if (mountedRef.current) {
          setTasks((current) =>
            current.map((item) => (item.task_id === task.task_id ? updated : item)),
          );
        }
      } catch {
        showToast?.({
          message: t("subagent.stopFailed"),
          tone: "error",
        });
      } finally {
        if (mountedRef.current) setTaskBusy(task.task_id, false);
      }
    },
    [client, sessionKey, setTaskBusy, showToast, t],
  );

  if (tasks.length === 0) return null;

  const activeCount = tasks.filter((task) => isActiveState(task.state)).length;

  return (
    <div
      data-testid="subagent-strip"
      className="mx-auto mb-2 w-full max-w-[var(--composer-max-width,48rem)] rounded-2xl border border-border/70 bg-card/80 px-3 py-2 text-xs shadow-xs backdrop-blur-sm"
    >
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center justify-between gap-2 text-left text-muted-foreground transition-colors hover:text-foreground"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground/90">
          <DelegationIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span>{t("subagent.title", { count: tasks.length })}</span>
          {activeCount > 0 ? (
            <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
              {t("subagent.activeCount", { count: activeCount })}
            </span>
          ) : null}
        </span>
        {expanded ? (
          <ChevronDown className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" aria-hidden />
        )}
      </button>
      {expanded ? (
        <ul className="mt-2 flex flex-col gap-1">
          {tasks.map((task) => {
            const busy = busyTaskIds.has(task.task_id);
            const canStop = !task.promoted && isActiveState(task.state);
            return (
              <li
                key={task.task_id}
                data-testid={`subagent-row-${task.task_id}`}
                className="flex items-center justify-between gap-2 rounded-xl px-2 py-1.5 transition-colors hover:bg-muted/50"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <StateIcon state={task.state} />
                  <span className="min-w-0 truncate font-medium text-foreground">
                    {task.label}
                  </span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {t(`subagent.state.${task.state}`)}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {canStop ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => { void handleStop(task); }}
                      data-testid={`subagent-stop-${task.task_id}`}
                      className={cn(
                        "inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50",
                      )}
                    >
                      <StopIcon className="size-3 shrink-0" aria-hidden />
                      <span>{t("subagent.stop")}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => { void handleOpen(task); }}
                    data-testid={`subagent-open-${task.task_id}`}
                    className={cn(
                      "inline-flex h-6 items-center gap-1 rounded-full bg-foreground/[0.05] px-2.5 text-[11px] font-medium text-foreground/90 transition-colors hover:bg-foreground/[0.1] disabled:opacity-50",
                    )}
                  >
                    <span>{t("subagent.openInChat")}</span>
                    <ArrowUpRight className="size-3 shrink-0" aria-hidden />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

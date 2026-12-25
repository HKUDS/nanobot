import { memo } from "react";
import { useTranslation } from "react-i18next";

import {
  ArrowRight,
  CancelledTaskIcon,
  ErrorTaskIcon,
  Eye,
  HelpIcon,
  InterruptedTaskIcon,
} from "@/icons";
import { TaskElapsed } from "@/components/thread/SubagentTaskElapsed";
import { useSubagentTasks } from "@/components/thread/subagent-tasks-context";
import { LoadingRing } from "@/components/ui/loading-ring";
import {
  isActiveSubagentTask,
  isWaitingSubagentTask,
  type ObservedSubagentTask,
} from "@/lib/subagent-tasks";
import type { UIMessage } from "@/lib/types";

function isInlineTurnTask(
  task: ObservedSubagentTask,
): task is ObservedSubagentTask & { delivery_mode: "inline_turn"; origin_turn_id: string } {
  return !task.promoted
    && task.delivery_mode === "inline_turn"
    && typeof task.origin_turn_id === "string"
    && task.origin_turn_id.length > 0;
}

function hasForegroundAssistantAnswer(
  messages: readonly UIMessage[],
  turnId: string,
): boolean {
  return messages.some((message) => (
    message.turnId === turnId
    && message.role === "assistant"
    && message.kind !== "trace"
    && message.kind !== "compaction"
    && message.kind !== "turn_stopped"
    && message.kind !== "inline_subagent"
    && message.activityKind !== "model"
    && !message.isStreaming
    && !message.backgroundHandoffTaskId
    && (message.content.trim().length > 0 || Boolean(message.media?.length))
  ));
}

function buildProjectedInlineMessage(
  task: ObservedSubagentTask & { delivery_mode: "inline_turn"; origin_turn_id: string },
): UIMessage {
  if ((task.state === "done" || task.state === "incomplete") && task.result?.trim()) {
    return {
      id: `inline-subagent-answer:${task.task_id}`,
      role: "assistant",
      turnId: task.origin_turn_id,
      content: task.result,
      answerClosed: true,
      createdAt: Math.round((task.completed_at ?? task.created_at) * 1000),
      latencyMs: Math.round(task.elapsed_seconds * 1000),
    };
  }
  return {
    id: `inline-subagent-status:${task.task_id}`,
    role: "assistant",
    kind: "inline_subagent",
    turnId: task.origin_turn_id,
    inlineSubagentTaskId: task.task_id,
    content: `${task.state}:${task.revision}:${task.error ?? ""}`,
    createdAt: Math.round(task.created_at * 1000),
  };
}

export function projectInlineSubagentMessages(
  messages: UIMessage[],
  tasks: readonly ObservedSubagentTask[],
): UIMessage[] {
  const inlineTasks = tasks.filter(isInlineTurnTask);
  if (!inlineTasks.length || !messages.length) return messages;

  const inlineTaskIds = new Set(inlineTasks.map((task) => task.task_id));
  const baseMessages = messages.some(
    (message) => Boolean(message.backgroundHandoffTaskId && inlineTaskIds.has(message.backgroundHandoffTaskId)),
  )
    ? messages.filter(
        (message) => !(message.backgroundHandoffTaskId && inlineTaskIds.has(message.backgroundHandoffTaskId)),
      )
    : messages;

  const insertionsByIndex = new Map<number, UIMessage[]>();
  for (const task of inlineTasks) {
    const turnId = task.origin_turn_id;
    const userIndex = baseMessages.findIndex(
      (message) => message.role === "user" && message.turnId === turnId,
    );
    if (userIndex < 0) continue;
    if (hasForegroundAssistantAnswer(baseMessages, turnId)) continue;

    let insertAfter = userIndex;
    for (let index = userIndex + 1; index < baseMessages.length; index += 1) {
      const candidate = baseMessages[index];
      if (candidate.turnId === turnId) {
        insertAfter = index;
      } else if (candidate.role === "user") {
        break;
      }
    }
    const list = insertionsByIndex.get(insertAfter);
    const projected = buildProjectedInlineMessage(task);
    if (list) list.push(projected);
    else insertionsByIndex.set(insertAfter, [projected]);
  }

  if (!insertionsByIndex.size) return baseMessages;

  const result: UIMessage[] = [];
  for (let index = 0; index < baseMessages.length; index += 1) {
    result.push(baseMessages[index]);
    const injected = insertionsByIndex.get(index);
    if (injected) result.push(...injected);
  }
  return result;
}

export const InlineSubagentStatusRow = memo(function InlineSubagentStatusRow({
  taskId,
}: {
  taskId: string;
}) {
  const { t } = useTranslation("common");
  const context = useSubagentTasks();
  const task = context?.available
    ? context.tasks.find((candidate) => candidate.task_id === taskId)
    : undefined;
  if (!context || !task) return null;

  if (isWaitingSubagentTask(task)) {
    return (
      <div
        data-testid="inline-subagent-status"
        data-task-id={task.task_id}
        data-task-state={task.state}
        role="status"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] leading-5"
      >
        <span className="inline-flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-300">
          <HelpIcon className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <span>{t("thread.subagents.inline.waitingDecision")}</span>
        </span>
        <button
          type="button"
          data-testid="inline-subagent-answer-now"
          onClick={() => context.focusDecision(task.task_id)}
          className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-amber-400/15 dark:text-amber-200 dark:hover:bg-amber-400/25"
        >
          <span>{t("thread.subagents.inline.answerNow")}</span>
          <ArrowRight className="h-3 w-3 shrink-0 rtl:rotate-180" aria-hidden />
        </button>
      </div>
    );
  }

  if (isActiveSubagentTask(task)) {
    return (
      <div
        data-testid="inline-subagent-status"
        data-task-id={task.task_id}
        data-task-state={task.state}
        role="status"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] leading-5 text-muted-foreground"
      >
        <LoadingRing className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span>{t("thread.subagents.inline.running")}</span>
        <span className="text-xs tabular-nums text-muted-foreground/75">
          <TaskElapsed task={task} />
        </span>
        <button
          type="button"
          data-testid="inline-subagent-view-steps"
          onClick={(event) => context.open(task, event.currentTarget)}
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.08]"
        >
          <Eye className="h-3 w-3 shrink-0" aria-hidden />
          <span>{t("thread.subagents.inline.viewSteps")}</span>
        </button>
      </div>
    );
  }

  if (task.state === "error" || task.state === "interrupted") {
    const StatusIcon = task.state === "interrupted" ? InterruptedTaskIcon : ErrorTaskIcon;
    return (
      <div
        data-testid="inline-subagent-status"
        data-task-id={task.task_id}
        data-task-state={task.state}
        role="status"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] leading-5 text-destructive"
      >
        <StatusIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 break-words">
          {task.error?.trim() || t("thread.subagents.inline.failed")}
        </span>
        <button
          type="button"
          data-testid="inline-subagent-view-steps"
          onClick={(event) => context.open(task, event.currentTarget)}
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.08]"
        >
          <Eye className="h-3 w-3 shrink-0" aria-hidden />
          <span>{t("thread.subagents.inline.viewSteps")}</span>
        </button>
      </div>
    );
  }

  if (task.state === "cancelled") {
    return (
      <div
        data-testid="inline-subagent-status"
        data-task-id={task.task_id}
        data-task-state={task.state}
        role="status"
        className="flex items-center gap-1.5 text-[12.5px] leading-5 text-muted-foreground/80"
      >
        <CancelledTaskIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>{t("thread.subagents.inline.cancelled")}</span>
      </div>
    );
  }

  return (
    <div
      data-testid="inline-subagent-status"
      data-task-id={task.task_id}
      data-task-state={task.state}
      role="status"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] leading-5 text-muted-foreground"
    >
      <span>{t(`thread.subagents.states.${task.state}`)}</span>
      <button
        type="button"
        data-testid="inline-subagent-view-steps"
        onClick={(event) => context.open(task, event.currentTarget)}
        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.08]"
      >
        <Eye className="h-3 w-3 shrink-0" aria-hidden />
        <span>{t("thread.subagents.inline.viewSteps")}</span>
      </button>
    </div>
  );
});

import { useEffect, useState } from "react";
import { isActiveSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";

const SUBAGENT_COMPLETION_FEEDBACK_MS = 4000;

function needsAttention(task: ObservedSubagentTask | undefined): boolean {
  return task?.state === "error" || task?.state === "incomplete" || task?.state === "interrupted";
}

interface ActivityView {
  observed: readonly ObservedSubagentTask[];
  inputKey: string | null;
  cycleIds: string[];
  retainedIds: string[];
  open: boolean;
}

export function useSubagentActivity(tasks: readonly ObservedSubagentTask[], inputKey: string | null, interacting: boolean) {
  const [view, setView] = useState<ActivityView>(() => ({
    observed: tasks, inputKey, cycleIds: tasks.filter(isActiveSubagentTask).map(task => task.task_id), retainedIds: [], open: false,
  }));
  const activeTasks = tasks.filter(isActiveSubagentTask);
  const activeIds = activeTasks.map(task => task.task_id);
  if (view.observed !== tasks || view.inputKey !== inputKey) {
    const startsWork = activeIds.length > 0 && !view.observed.some(isActiveSubagentTask);
    setView({
      ...view, observed: tasks, inputKey,
      cycleIds: startsWork || view.inputKey !== inputKey ? activeIds : [...new Set([...view.cycleIds, ...activeIds])],
      retainedIds: view.open ? [...new Set([...view.retainedIds, ...activeIds])] : [],
    });
  }
  const receiptKey = view.cycleIds.join("\0");
  const hasActive = activeIds.length > 0;
  const byId = new Map(tasks.map(task => [task.task_id, task]));
  const hasAttention = view.cycleIds.some(id => needsAttention(byId.get(id)));
  useEffect(() => {
    if (hasActive || hasAttention || view.open || interacting || !receiptKey) return;
    const timer = window.setTimeout(() => setView(current => {
      const currentById = new Map(current.observed.map(task => [task.task_id, task]));
      const currentAttention = current.cycleIds.some(id => needsAttention(currentById.get(id)));
      return current.open || current.observed.some(isActiveSubagentTask) || currentAttention
        ? current : { ...current, cycleIds: [] };
    }), SUBAGENT_COMPLETION_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [hasActive, hasAttention, view.open, interacting, receiptKey]);

  const visibleIds = view.open ? view.retainedIds : hasActive ? activeIds : view.cycleIds;
  return {
    open: view.open,
    tasks: visibleIds.map(id => byId.get(id)).filter((task): task is ObservedSubagentTask => task !== undefined),
    setOpen: (open: boolean, { preserveFeedback = false }: { preserveFeedback?: boolean } = {}) => setView(current => {
      const currentActive = current.observed.filter(isActiveSubagentTask).map(task => task.task_id);
      return {
        ...current, open,
        // Cancelling a partial drag is not a dismissal of the completion receipt.
        cycleIds: open || preserveFeedback ? current.cycleIds : currentActive,
        retainedIds: open ? currentActive.length ? currentActive : current.cycleIds : [],
      };
    }),
  };
}

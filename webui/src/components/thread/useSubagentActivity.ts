import { useState } from "react";
import { isActiveSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";

interface ActivityView {
  observed: readonly ObservedSubagentTask[];
  inputKey: string | null;
  cycleIds: string[];
  retainedIds: string[];
  open: boolean;
}

export function useSubagentActivity(tasks: readonly ObservedSubagentTask[], inputKey: string | null) {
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
  const hasActive = activeIds.length > 0;
  const byId = new Map(tasks.map(task => [task.task_id, task]));
  const visibleIds = view.open ? view.retainedIds : hasActive ? activeIds : view.cycleIds;
  return {
    open: view.open,
    tasks: visibleIds.map(id => byId.get(id)).filter((task): task is ObservedSubagentTask => task !== undefined),
    setOpen: (open: boolean) => setView(current => {
      const currentActive = current.observed.filter(isActiveSubagentTask).map(task => task.task_id);
      return {
        ...current, open,
        retainedIds: open ? currentActive.length ? currentActive : current.cycleIds : [],
      };
    }),
    dismiss: () => setView(current => {
      const currentActive = current.observed.filter(isActiveSubagentTask).map(task => task.task_id);
      return {
        ...current, open: false, cycleIds: currentActive, retainedIds: [],
      };
    }),
  };
}

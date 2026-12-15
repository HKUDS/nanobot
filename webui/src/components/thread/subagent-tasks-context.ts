import { createContext, useContext } from "react";

import type { ObservedSubagentTask } from "@/lib/subagent-tasks";
import type { SubagentTaskSnapshot } from "@/lib/types";

export interface SubagentTasksContextValue {
  sessionKey: string | null;
  available: boolean;
  detailOpen: boolean;
  tasks: readonly ObservedSubagentTask[];
  stopError: string | null;
  stoppingId: string | null;
  open: (task: SubagentTaskSnapshot, trigger: HTMLButtonElement) => void;
  stop: (task: SubagentTaskSnapshot) => Promise<void>;
  register: (key: string, button: HTMLButtonElement | null, previous: HTMLButtonElement | null) => void;
}

export const SubagentTasksContext = createContext<SubagentTasksContextValue | null>(null);

export function useSubagentTasks() {
  return useContext(SubagentTasksContext);
}

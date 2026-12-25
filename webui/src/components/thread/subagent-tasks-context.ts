import { createContext, useContext } from "react";

import type { ObservedSubagentTask } from "@/lib/subagent-tasks";
import type { SubagentTaskSnapshot } from "@/lib/types";

export interface SubagentTasksContextValue {
  sessionKey: string | null;
  available: boolean;
  detailOpen: boolean;
  tasks: readonly ObservedSubagentTask[];
  stoppingId: string | null;
  answeringId: string | null;
  promotingId: string | null;
  decisionCardOpen: boolean;
  focusedDecisionTaskId: string | null;
  decisionFocusSignal: number;
  open: (task: SubagentTaskSnapshot, trigger: HTMLButtonElement | null) => void;
  openAsChat: ((task: SubagentTaskSnapshot) => Promise<boolean>) | null;
  stop: (task: SubagentTaskSnapshot) => Promise<void>;
  answer: (task: SubagentTaskSnapshot, questionId: string, reply: string) => Promise<boolean>;
  observe: (task: SubagentTaskSnapshot) => void;
  focusDecision: (taskId: string) => void;
  selectDecision: (taskId: string) => void;
  collapseDecision: () => void;
  register: (key: string, button: HTMLButtonElement | null, previous: HTMLButtonElement | null) => void;
}

export const SubagentTasksContext = createContext<SubagentTasksContextValue | null>(null);

export function useSubagentTasks() {
  return useContext(SubagentTasksContext);
}

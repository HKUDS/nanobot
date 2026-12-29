import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import type { Command, Commands } from "@/lib/shortcuts";

type Bind = (id: Command, run: () => void) => () => void;
export const WorkspaceCommands = createContext<Bind | null>(null);

export function useCommandBindings() {
  const [commands, setCommands] = useState<Commands>({});
  const bind = useCallback<Bind>((id, run) => {
    setCommands(current => ({ ...current, [id]: run }));
    return () => setCommands(current => current[id] === run ? { ...current, [id]: undefined } : current);
  }, []);
  return { commands, bind };
}

// Only availability changes need to reach the shell, not every keystroke or stream update.
export function useWorkspaceCommand(id: Command, run?: () => void) {
  const bind = useContext(WorkspaceCommands);
  const latest = useRef(run);
  useLayoutEffect(() => { latest.current = run; });
  const enabled = !!run;
  useLayoutEffect(() => {
    if (bind && enabled) return bind(id, () => latest.current?.());
  }, [bind, enabled, id]);
  return !!bind && enabled;
}

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Command, Commands } from "@/lib/shortcuts";

type Bind = (id: Command, run: () => void) => () => void;
type Guard = "draft" | "editing";
export const WorkspaceCommands = createContext<({ bind: Bind } & Record<Guard, (active: boolean) => void>) | null>(null);

export function useCommandBindings() {
  const [commands, setCommands] = useState<Commands>({});
  const bind = useCallback<Bind>((id, run) => {
    setCommands(current => ({ ...current, [id]: run }));
    return () => setCommands(current => current[id] === run ? { ...current, [id]: undefined } : current);
  }, []);
  const [draft, setDraft] = useState(false);
  const [editing, setEditing] = useState(false);
  const scope = useMemo(() => ({ bind, draft: setDraft, editing: setEditing }), [bind]);
  return { commands, scope, draft, editing };
}

// A guard belongs to the active pane, not the element that happens to have focus.
export function useWorkspaceGuard(kind: Guard, active: boolean) {
  const set = useContext(WorkspaceCommands)?.[kind];
  useLayoutEffect(() => {
    if (!set || !active) return;
    set(true);
    return () => set(false);
  }, [set, active]);
}

// Only availability changes need to reach the shell, not every keystroke or stream update.
export function useWorkspaceCommand(id: Command, run?: () => void) {
  const bind = useContext(WorkspaceCommands)?.bind;
  const latest = useRef(run);
  useLayoutEffect(() => { latest.current = run; });
  const enabled = !!run;
  useLayoutEffect(() => {
    if (bind && enabled) return bind(id, () => latest.current?.());
  }, [bind, enabled, id]);
  return !!bind && enabled;
}

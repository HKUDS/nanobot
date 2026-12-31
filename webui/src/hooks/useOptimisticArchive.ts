import { useCallback, useEffect, useMemo, useState } from "react";
import { detachArchivePanes } from "@/application/shell/workbench-model";
import type { ChatSummary, SidebarStatePayload } from "@/lib/types";

type SidebarUpdate = (current: SidebarStatePayload) => SidebarStatePayload;
type RestorePanes = ReturnType<typeof detachArchivePanes>["restore"];

type Entry = {
  session: ChatSummary;
  operation: { archived: boolean; undoable: boolean };
  target: boolean;
  dismissed: boolean;
  phase: "saving" | "refreshing" | "refreshed" | "observed";
  pinOrder?: string[];
};

function restorePin(pins: string[], key: string, previous?: string[]) {
  if (!previous || pins.includes(key)) return pins;
  const index = previous.indexOf(key);
  if (index < 0) return pins;
  const successor = previous.slice(index + 1).find(candidate => pins.includes(candidate));
  const predecessor = previous.slice(0, index).reverse().find(candidate => pins.includes(candidate));
  const offset = successor !== undefined ? pins.indexOf(successor)
    : predecessor !== undefined ? pins.indexOf(predecessor) + 1 : pins.length;
  return [...pins.slice(0, offset), key, ...pins.slice(offset)];
}

export function useOptimisticArchive(
  sessions: readonly ChatSummary[], archivedKeys: readonly string[], archivesLoaded: boolean, loaded: boolean,
  pins: string[], updateSidebar: (update: SidebarUpdate) => void,
  updateConfirmed: (update: SidebarUpdate) => Promise<void>, refresh: () => Promise<void>,
) {
  const [live] = useState(() => new Map<string, Entry>());
  const [entries, setEntries] = useState<Entry[]>([]);
  const publish = useCallback(() => setEntries([...live.values()]), [live]);

  useEffect(() => {
    if (!loaded || !entries.length) return;
    const archived = new Set(archivedKeys);
    const listed = new Set(sessions.map(row => row.key));
    let changed = false;
    for (const [key, entry] of live) {
      if (entry.phase !== "refreshed" && entry.phase !== "observed") continue;
      const matches = entry.target ? (archivesLoaded ? archived.has(key) : !listed.has(key))
        : listed.has(key) && !archived.has(key);
      if (!matches || !entry.operation.undoable) live.delete(key);
      else if (entry.phase === "refreshed") entry.phase = "observed";
      else continue;
      changed = true;
    }
    if (changed) publish();
  }, [entries, sessions, archivedKeys, loaded, archivesLoaded, live, publish]);

  const projection = useMemo(() => {
    const overlays = entries.filter(entry => entry.phase !== "observed");
    if (!overlays.length) return { sessions, archivedKeys, pins };
    const rows = new Map(sessions.map(row => [row.key, row]));
    const archived = new Set(archivedKeys);
    let projectedPins = pins;
    for (const { session, operation, target, dismissed, pinOrder } of overlays) {
      const { key } = session;
      if (dismissed) rows.delete(key);
      else rows.set(key, { ...(rows.get(key) ?? session), archived: target });
      if (target && !dismissed) archived.add(key); else archived.delete(key);
      projectedPins = operation.archived && !target ? restorePin(projectedPins, key, pinOrder) : projectedPins.filter(pin => pin !== key);
    }
    return { sessions: [...rows.values()], archivedKeys: [...archived], pins: projectedPins };
  }, [entries, sessions, archivedKeys, pins]);

  function start(candidates: ChatSummary[], archived: boolean, save: (keys: string[], value: boolean) => Promise<unknown>,
    onError: () => void, navigateAway: (keys: string[]) => (() => void) | undefined,
    discardDrafts: (keys: string[]) => void) {
    const selected = candidates.filter(row => {
      const existing = live.get(row.key);
      return existing?.phase !== "saving"
        && (existing?.target ?? projection.archivedKeys.includes(row.key)) !== archived;
    });
    if (!selected.length) return;
    // The toast owns the undo window; a later operation can supersede individual rows.
    const operation = { archived, undoable: true };
    const keys = selected.map(row => row.key);
    const owned = () => keys.filter(key => live.get(key)?.operation === operation);
    const unsent: string[] = [];
    for (const session of selected) {
      const dismissed = archived && session.projectLocked === false;
      if (dismissed) unsent.push(session.key);
      live.set(session.key, { session, operation, target: archived, dismissed, phase: "saving" });
    }
    publish();
    const rollbackNavigation = archived ? navigateAway(keys) : undefined;

    async function persist(affected: string[], target: boolean): Promise<RestorePanes | undefined> {
      let restore: RestorePanes = current => current;
      try {
        if (target) await updateConfirmed(current => {
          const detached = detachArchivePanes(current.workbench, affected);
          restore = detached.restore;
          return detached.state === current.workbench ? current : { ...current, workbench: detached.state };
        });
        await save(affected, target);
        return target ? restore : undefined;
      } catch (error) {
        if (target) updateSidebar(current => ({ ...current, workbench: restore(current.workbench, affected) }));
        throw error;
      }
    }
    function writeSidebar(affected: string[], inverse: boolean, restore?: RestorePanes) {
      updateSidebar(current => {
        const pins = current.pinned_keys;
        const restoreOrder = (order: string[], key: string) => restorePin(order, key, live.get(key)?.pinOrder);
        if (!inverse) {
          const anchors = [...live.keys()].reduce(restoreOrder, pins);
          for (const key of affected) if (pins.includes(key)) live.get(key)!.pinOrder = anchors;
        }
        return {
          ...current,
          pinned_keys: inverse && archived ? affected.reduce(restoreOrder, pins) : pins.filter(key => !affected.includes(key)),
          workbench: restore ? restore(current.workbench, affected) : current.workbench,
        };
      });
    }
    function reconcile(affected: string[], target: boolean) {
      function mark(phase: "refreshing" | "refreshed") {
        for (const key of affected) {
          const entry = live.get(key);
          if (entry?.operation !== operation || entry.target !== target) continue;
          if (phase === "refreshing" || entry.phase === "refreshing") entry.phase = phase;
        }
        publish();
      }
      mark("refreshing");
      void refresh().then(() => mark("refreshed"));
    }
    let restorePanes: RestorePanes | undefined;
    const commit = () => persist(keys, archived).then(restore => {
      restorePanes = restore;
      if (unsent.length) discardDrafts(unsent);
      writeSidebar(owned(), false);
      reconcile(owned(), archived);
      return true;
    }, () => {
      for (const key of owned()) live.delete(key);
      publish();
      rollbackNavigation?.();
      onError();
      void refresh();
      return false;
    });
    const forward = unsent.length ? undefined : commit();
    function undo() {
      const restoring = owned();
      if (!operation.undoable || !restoring.length) return;
      operation.undoable = false;
      for (const key of restoring) {
        if (forward) Object.assign(live.get(key)!, { target: !archived, phase: "saving" });
        else live.delete(key);
      }
      publish();
      rollbackNavigation?.();
      if (!forward) return;
      const rollbackUndoNavigation = !archived ? navigateAway(restoring) : undefined;
      void forward.then(async saved => {
        if (!saved) return;
        try {
          await persist(restoring, !archived);
          writeSidebar(restoring, true, restorePanes);
          reconcile(restoring, !archived);
        } catch {
          for (const key of restoring) live.get(key)!.target = archived;
          reconcile(restoring, archived);
          rollbackUndoNavigation?.();
          onError();
        }
      });
    }
    function expire() {
      operation.undoable = false;
      for (const key of owned()) if (live.get(key)!.phase === "observed") live.delete(key);
      publish();
      if (!forward) void commit();
    }
    return { selected, undo, expire, forward };
  }
  return { ...projection, start };
}

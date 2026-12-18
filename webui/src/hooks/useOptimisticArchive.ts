import { useEffect, useMemo, useRef, useState } from "react";
import { detachArchivePanes } from "@/components/workbench/workbench-model";
import type { ChatSummary, SidebarStatePayload } from "@/lib/types";

type SidebarUpdate = (current: SidebarStatePayload) => SidebarStatePayload;
type RestorePanes = ReturnType<typeof detachArchivePanes>["restore"];

type Entry = {
  session: ChatSummary;
  operation: symbol;
  archived: boolean;
  // Only a read issued after the write can retire its optimistic overlay.
  phase: "saving" | "refreshing" | "refreshed" | "observed";
  dismissed: boolean;
  undoable: boolean;
  restorePin: boolean;
  pinOrder?: string[];
};

function restorePinOrder(pins: readonly string[], previous: readonly string[], restoring: ReadonlySet<string>) {
  const next = [...pins];
  previous.forEach((key, index) => {
    if (!restoring.has(key) || next.includes(key)) return;
    const successor = previous.slice(index + 1).find((candidate) => next.includes(candidate));
    const predecessor = previous.slice(0, index).reverse().find((candidate) => next.includes(candidate));
    const offset = successor !== undefined ? next.indexOf(successor)
      : predecessor !== undefined ? next.indexOf(predecessor) + 1 : next.length;
    next.splice(offset, 0, key);
  });
  return next;
}

export function useOptimisticArchive(
  sessions: readonly ChatSummary[], archivedKeys: readonly string[], archivesLoaded: boolean, loaded: boolean,
  pins: string[], updateSidebar: (update: SidebarUpdate) => void,
  updateConfirmed: (update: SidebarUpdate) => Promise<void>, refresh: () => Promise<void>,
) {
  const live = useRef(new Map<string, Entry>());
  const [entries, setEntries] = useState(() => new Map(live.current));
  const publish = () => setEntries(new Map(live.current));

  useEffect(() => {
    if (!loaded || !entries.size) return;
    const archived = new Set(archivedKeys);
    const listed = new Set(sessions.map(row => row.key));
    let changed = false;
    for (const [key, entry] of live.current) {
      if (entry.phase !== "refreshed" && entry.phase !== "observed") continue;
      const matches = entry.archived ? (archivesLoaded ? archived.has(key) : !listed.has(key))
        : listed.has(key) && !archived.has(key);
      if (!matches || !entry.undoable) live.current.delete(key);
      else if (entry.phase === "refreshed") entry.phase = "observed";
      else continue;
      changed = true;
    }
    if (changed) publish();
  }, [entries, sessions, archivedKeys, loaded, archivesLoaded]);

  const projection = useMemo(() => {
    const overlays = [...entries.values()].filter(entry => entry.phase !== "observed");
    if (!overlays.length) return { sessions, archivedKeys, pins };
    // An active-only snapshot may omit the row that a pending Undo needs to reveal.
    const rows = new Map(sessions.map(row => [row.key, row]));
    const archived = new Set(archivedKeys);
    let projectedPins = pins;
    for (const entry of overlays) {
      const key = entry.session.key;
      if (entry.dismissed) rows.delete(key);
      else rows.set(key, { ...(rows.get(key) ?? entry.session), archived: entry.archived });
      if (entry.archived && !entry.dismissed) archived.add(key); else archived.delete(key);
      if (entry.restorePin && entry.pinOrder) projectedPins = restorePinOrder(projectedPins, entry.pinOrder, new Set([key]));
      else if (!entry.restorePin) projectedPins = projectedPins.filter(pin => pin !== key);
    }
    return { sessions: [...rows.values()], archivedKeys: [...archived], pins: projectedPins };
  }, [entries, sessions, archivedKeys, pins]);

  function start(candidates: ChatSummary[], archived: boolean, save: (keys: string[], value: boolean) => Promise<unknown>,
    onError: () => void, navigateAway: (keys: string[]) => (() => void) | undefined,
    discardDrafts: (keys: string[]) => void) {
    const selected = candidates.filter(row => {
      const existing = live.current.get(row.key);
      return existing?.phase !== "saving"
        && (existing?.archived ?? projection.archivedKeys.includes(row.key)) !== archived;
    });
    if (!selected.length) return;
    const operation = Symbol();
    const keys = selected.map(row => row.key);
    const unsent = selected.filter(row => row.projectLocked === false).map(row => row.key);
    // Archiving an unsent topic discards it. Keep the whole batch reversible until expiry.
    const deferCommit = archived && unsent.length > 0;
    const owned = () => keys.filter(key => live.current.get(key)?.operation === operation);
    for (const session of selected) live.current.set(session.key, {
      session,
      operation,
      archived,
      dismissed: archived && session.projectLocked === false,
      phase: "saving",
      undoable: true,
      restorePin: false,
    });
    publish();
    const rollbackNavigation = archived ? navigateAway(keys) : undefined;

    // The shared layout must release these panes before the gateway archives their sessions.
    async function persist(affected: string[], target: boolean): Promise<RestorePanes | undefined> {
      if (!target) {
        await save(affected, false);
        return;
      }
      let restore: RestorePanes = current => current;
      try {
        await updateConfirmed(current => {
          const detached = detachArchivePanes(current.workbench, affected);
          restore = detached.restore;
          return detached.state === current.workbench ? current : { ...current, workbench: detached.state };
        });
        await save(affected, true);
        return restore;
      } catch (error) {
        updateSidebar(current => ({ ...current, workbench: restore(current.workbench, affected) }));
        throw error;
      }
    }
    function writeSidebar(affected: string[], inverse: boolean, restore?: RestorePanes) {
      updateSidebar(current => {
        let order = current.pinned_keys;
        if (inverse && archived) {
          for (const key of affected) {
            const previous = live.current.get(key)?.pinOrder;
            if (previous) order = restorePinOrder(order, previous, new Set([key]));
          }
        } else {
          // Preserve missing anchors from concurrent archives for out-of-order Undo.
          let anchors = order;
          for (const [key, entry] of live.current) {
            if (entry.pinOrder) anchors = restorePinOrder(anchors, entry.pinOrder, new Set([key]));
          }
          for (const key of affected) {
            const entry = live.current.get(key)!;
            if (!inverse && order.includes(key)) entry.pinOrder = anchors;
          }
          order = order.filter(key => !affected.includes(key));
        }
        return { ...current, pinned_keys: order, workbench: restore ? restore(current.workbench, affected) : current.workbench };
      });
    }
    function reconcile(affected: string[], target: boolean) {
      const matching = () => affected.flatMap(key => {
        const entry = live.current.get(key);
        return entry?.operation === operation && entry.archived === target ? [entry] : [];
      });
      for (const entry of matching()) entry.phase = "refreshing";
      publish();
      void refresh().then(() => {
        for (const entry of matching()) if (entry.phase === "refreshing") entry.phase = "refreshed";
        publish();
      });
    }
    let restorePanes: RestorePanes | undefined;
    const commit = () => persist(keys, archived).then(restore => {
      restorePanes = restore;
      if (deferCommit) discardDrafts(unsent);
      writeSidebar(owned(), false);
      reconcile(owned(), archived);
      return true;
    }, () => {
      for (const key of owned()) live.current.delete(key);
      publish();
      rollbackNavigation?.();
      onError();
      void refresh();
      return false;
    });
    const forward = deferCommit ? undefined : commit();
    function undo() {
      const restoring = owned().filter(key => live.current.get(key)!.undoable);
      if (!restoring.length) return;
      if (!forward) {
        for (const key of restoring) live.current.delete(key);
        publish();
        if (archived) rollbackNavigation?.();
        return;
      }
      for (const key of restoring) Object.assign(live.current.get(key)!, {
        archived: !archived, phase: "saving", undoable: false, restorePin: archived,
      });
      publish();
      if (archived) rollbackNavigation?.();
      const rollbackUndoNavigation = !archived ? navigateAway(restoring) : undefined;
      // Reverse immediately on screen, but never race the two writes on the gateway.
      void forward.then(async saved => {
        if (!saved) return;
        try {
          await persist(restoring, !archived);
          writeSidebar(restoring, true, restorePanes);
          reconcile(restoring, !archived);
        } catch {
          for (const key of restoring) Object.assign(live.current.get(key)!, { archived, restorePin: false });
          reconcile(restoring, archived);
          rollbackUndoNavigation?.();
          onError();
        }
      });
    }
    function expire() {
      for (const key of owned()) {
        const entry = live.current.get(key)!;
        entry.undoable = false;
        if (entry.phase === "observed") live.current.delete(key);
      }
      publish();
      if (deferCommit) void commit();
    }
    return { selected, undo, expire, forward };
  }
  return { ...projection, start };
}

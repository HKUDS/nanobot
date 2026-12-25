export interface SettingsDraft {
  identity: string;
  signature: string;
  dirty: boolean;
  enabled: boolean;
  onSave: () => void | Promise<unknown>;
}

/** Serialize saves for an editor, sharing only the current revision's attempt. */
export function createEditQueue(current: SettingsDraft) {
  let queued: SettingsDraft | null = null;
  let tail = Promise.resolve(true);
  let attempt: Promise<boolean> | null = null;

  const changed = (from: SettingsDraft | null, to: SettingsDraft) =>
    from !== null && from.identity === to.identity && from.signature !== to.signature;

  function save(): Promise<boolean> {
    const draft = current;
    // Reverting to the saved value is still an edit if a different value is on its way.
    if (!draft.dirty && !changed(queued, draft)) return queued ? tail : Promise.resolve(true);
    if (!draft.enabled) return Promise.resolve(false);
    if (attempt) return attempt;
    const request = tail.then(async () => {
      try {
        return (await draft.onSave()) !== false;
      } catch {
        return false;
      }
    });
    queued = draft;
    tail = attempt = request;
    void request.then((saved) => {
      if (tail === request) queued = null;
      if (!saved && attempt === request) attempt = null;
    });
    return request;
  }

  async function commit(): Promise<boolean> {
    const draft = current;
    if (!await save()) return false;
    return changed(draft, current) ? commit() : true;
  }

  return {
    save, commit,
    update(draft: SettingsDraft) {
      if (draft.identity !== current.identity || draft.signature !== current.signature || (!draft.dirty && !queued)) attempt = null;
      current = draft;
    },
    needsCompletion: () => current.dirty || queued !== null,
    reset() {
      attempt = null;
      current = { ...current, dirty: false };
    },
  };
}

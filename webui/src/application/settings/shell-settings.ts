import type { SettingsPayload } from "@/lib/types";

type Snapshot = SettingsPayload | null;
export const initialShellSettings = { settingsSnapshot: null as Snapshot, settingsLoading: true };

/** The shell bootstraps settings only while there is no editable visit or cached snapshot. */
export function createShellSettings(onChange: (state: typeof initialShellSettings) => void) {
  let state = initialShellSettings;
  const settingsRefreshGenerationRef = { current: 0 };
  let request = 0;

  function publish(settingsSnapshot: Snapshot, settingsLoading = false) {
    if (state.settingsSnapshot === settingsSnapshot && state.settingsLoading === settingsLoading) return;
    state = { settingsSnapshot, settingsLoading };
    onChange(state);
  }

  return {
    settingsRefreshGenerationRef,
    setSettingsSnapshot(next: Snapshot | ((previous: Snapshot) => Snapshot)) {
      publish(typeof next === "function" ? next(state.settingsSnapshot) : next, state.settingsLoading);
    },
    async bootstrap(read?: () => Promise<SettingsPayload>) {
      const id = ++request;
      if (!read || state.settingsSnapshot) return publish(state.settingsSnapshot);
      const generation = settingsRefreshGenerationRef.current;
      publish(null, true);
      const payload = await read().catch(() => null);
      if (id !== request) return;
      publish(state.settingsSnapshot ?? (generation === settingsRefreshGenerationRef.current ? payload : null));
    },
    cancel() { request++; },
  };
}

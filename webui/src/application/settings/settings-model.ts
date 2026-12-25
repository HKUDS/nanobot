import type { RestartState, SettingsPayload } from "@/lib/types";

type Drafts = { agent: object; capabilities: readonly object[] };
type ResetDrafts = { agent: boolean; capabilities: boolean };

export function initialSettingsState(settings: SettingsPayload | null) {
  return {
    settings,
    loading: settings === null,
    loadError: null as string | null,
    hostEngineApplying: false,
  };
}

type SettingsState = ReturnType<typeof initialSettingsState>;
interface SettingsPorts {
  read: (token?: string) => Promise<SettingsPayload>;
  drafts: () => Drafts;
  publish: (state: SettingsState) => void;
  onSettings: (payload: SettingsPayload, reset?: ResetDrafts) => void;
  setError: (message: string | null) => void;
}

const keepDrafts = { agent: false, capabilities: false };
const sameList = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/** One editable visit. A shell snapshot seeds the visit but never skips revalidation. */
export function createSettingsModel(initial: SettingsPayload | null, ports: SettingsPorts) {
  let state = initialSettingsState(initial);
  let shell = initial;
  let earlyRestart: RestartState | null = null;
  let request = 0;

  function update(patch: Partial<SettingsState>) {
    state = { ...state, ...patch };
    ports.publish(state);
  }

  function apply(payload: SettingsPayload, reset?: ResetDrafts) {
    if (earlyRestart) {
      payload = { ...payload, ...earlyRestart };
      earlyRestart = null;
    }
    update({ settings: payload, loading: false, loadError: null });
    ports.onSettings(payload, reset);
  }

  function applyRestartState(payload: Partial<RestartState>) {
    const { requires_restart, restart_required_sections, restart_required_reasons } = payload;
    if (requires_restart === undefined || !restart_required_sections || !restart_required_reasons) return;
    const restart = { requires_restart, restart_required_sections, restart_required_reasons };
    const { settings } = state;
    if (!settings) {
      earlyRestart = restart;
      return;
    }
    if (settings.requires_restart === requires_restart &&
      sameList(settings.restart_required_sections, restart_required_sections) &&
      sameList(settings.restart_required_reasons, restart_required_reasons)) return;
    apply({ ...settings, ...restart });
  }

  function receiveShellSnapshot(next: SettingsPayload | null) {
    const restarted = shell?.requires_restart && !next?.requires_restart;
    shell = next;
    if (!next) return;
    if (!state.settings) apply(next, { agent: true, capabilities: true });
    else if (restarted && state.settings.requires_restart) apply(next, keepDrafts);
  }

  async function refresh(restartEngine?: () => Promise<string>) {
    const id = ++request;
    const { settings } = state;
    const source = shell;
    const drafts = ports.drafts();
    if (restartEngine) update({ hostEngineApplying: true });
    else if (!settings) update({ loading: true, loadError: null });
    // A blur save can supersede a background read, but not an explicit restart.
    const current = () => id === request &&
      (restartEngine !== undefined || (settings === state.settings && source === shell));
    try {
      const payload = await ports.read(restartEngine ? await restartEngine() : undefined);
      if (!current()) return;
      const latest = ports.drafts();
      apply(payload, {
        agent: latest.agent === drafts.agent,
        capabilities: sameList(latest.capabilities, drafts.capabilities),
      });
      ports.setError(null);
    } catch (err) {
      if (!current()) return;
      if (restartEngine) ports.setError((err as Error).message);
      else if (!settings) update({ loadError: (err as Error).message });
    } finally {
      if (id === request && (state.loading || state.hostEngineApplying)) {
        update({ loading: false, hostEngineApplying: false });
      }
    }
  }

  return {
    getSettings: () => state.settings,
    receiveShellSnapshot,
    applyRestartState,
    // A catalog read can finish after a save has already supplied newer restart reasons.
    captureCatalogRestart() {
      const { settings } = state;
      return (payload: Partial<RestartState>) => {
        if (state.settings === settings) applyRestartState(payload);
      };
    },
    applyMutation(payload: SettingsPayload, { preserveAgentForm = true, preserveCapabilityForms = true } = {}) {
      apply(payload, { agent: !preserveAgentForm, capabilities: !preserveCapabilityForms });
    },
    load: () => refresh(),
    cancelLoad() { request++; },
    async restart(restartGateway?: () => void, restartEngine?: () => Promise<string>) {
      const { settings } = state;
      if ((settings?.surface ?? settings?.runtime_surface) === "native" &&
        settings?.runtime_capabilities?.can_restart_engine && restartEngine) {
        await refresh(restartEngine);
      } else restartGateway?.();
    },
  };
}

export type SettingsModel = ReturnType<typeof createSettingsModel>;

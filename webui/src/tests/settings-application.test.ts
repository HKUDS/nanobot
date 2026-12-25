import { describe, expect, it, vi } from "vitest";
import { createEditQueue } from "@/application/settings/edit-queue";
import { createSettingsModel } from "@/application/settings/settings-model";
import { createShellSettings } from "@/application/settings/shell-settings";
import type { RestartState, SettingsPayload } from "@/lib/types";

const pendingRestart: RestartState = {
  requires_restart: true, restart_required_sections: ["runtime"], restart_required_reasons: ["network.proxy"],
};
const ready: RestartState = {
  requires_restart: false, restart_required_sections: [], restart_required_reasons: [],
};
const payload = () => ({ ...ready } as SettingsPayload);

function visit(initial: SettingsPayload | null = null) {
  const read = vi.fn<(token?: string) => Promise<SettingsPayload>>();
  const drafts = { agent: {}, capabilities: [{}, {}] };
  const publish = vi.fn();
  const onSettings = vi.fn();
  const setError = vi.fn();
  const model = createSettingsModel(initial, { read, drafts: () => ({ ...drafts }), publish, onSettings, setError });
  return { model, read, drafts, publish, onSettings, setError };
}

describe("settings snapshots", () => {
  it("isolates shell reads and ignores a bootstrap superseded by gateway restart or navigation", async () => {
    const publish = vi.fn();
    const publishOther = vi.fn();
    const shell = createShellSettings(publish);
    const other = createShellSettings(publishOther);
    const cached = payload();
    const read = vi.fn().mockResolvedValue(cached);
    const first = shell.bootstrap(read);
    shell.settingsRefreshGenerationRef.current++;
    await Promise.all([first, other.bootstrap(read)]);
    expect(publish).toHaveBeenLastCalledWith({ settingsSnapshot: null, settingsLoading: false });
    expect(publishOther).toHaveBeenLastCalledWith({ settingsSnapshot: cached, settingsLoading: false });
    const second = shell.bootstrap(read);
    shell.cancel();
    await shell.bootstrap();
    await second;
    expect(publish).toHaveBeenLastCalledWith({ settingsSnapshot: null, settingsLoading: false });
    const updated = { ...payload(), ...pendingRestart };
    shell.setSettingsSnapshot(updated);
    await shell.bootstrap(read);
    expect(read).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith({ settingsSnapshot: updated, settingsLoading: false });
  });

  it("surfaces a cold failure, retries and keeps a warm snapshot on a failed refresh", async () => {
    const { model, publish, read } = visit();
    const warm = payload();
    read.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(warm).mockRejectedValue(new Error("offline"));
    await model.load();
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ loading: false, loadError: "offline" }));
    const retry = model.load();
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ loading: true, loadError: null }));
    await retry;
    await model.load();
    expect(model.getSettings()).toBe(warm);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ loading: false, loadError: null }));
  });

  it("ignores stale reads after cancellation, another load, a save or a shell handoff", async () => {
    const { model, read, onSettings } = visit();
    read.mockResolvedValue(payload());
    const cancelled = model.load();
    model.cancelLoad();
    await cancelled;
    expect(onSettings).not.toHaveBeenCalled();
    const cold = model.load();
    const fromShell = payload();
    model.receiveShellSnapshot(fromShell);
    await cold;
    expect(model.getSettings()).toBe(fromShell);
    await Promise.all([model.load(), model.load()]);
    expect(onSettings).toHaveBeenCalledTimes(2);
    const refresh = model.load();
    const saved = payload();
    model.applyMutation(saved);
    await refresh;
    expect(model.getSettings()).toBe(saved);
    expect(onSettings).toHaveBeenLastCalledWith(saved, { agent: false, capabilities: false });
  });

  it("merges early catalog reasons once and never resurrects them after a restart", async () => {
    const { model, read, onSettings } = visit();
    read.mockResolvedValue(payload());
    const loading = model.load();
    model.captureCatalogRestart()(pendingRestart);
    await loading;
    const saved = model.getSettings();
    expect(saved).toMatchObject(pendingRestart);
    model.receiveShellSnapshot(saved);
    model.applyRestartState({ ...pendingRestart, restart_required_sections: ["runtime"] });
    expect(onSettings).toHaveBeenCalledTimes(1);
    const lateCatalog = model.captureCatalogRestart();
    const restarted = payload();
    model.receiveShellSnapshot(restarted);
    lateCatalog(pendingRestart);
    expect(model.getSettings()).toBe(restarted);
    expect(onSettings).toHaveBeenLastCalledWith(restarted, { agent: false, capabilities: false });
  });

  const native: SettingsPayload = {
    ...payload(), surface: "native",
    runtime_capabilities: { can_restart_engine: true, can_open_logs: true, can_export_diagnostics: true },
  };

  it("resets only untouched draft groups on revalidation and native engine restart", async () => {
    const { model, drafts, read, onSettings } = visit(native);
    const gateway = vi.fn();
    read.mockResolvedValue({ ...native });
    const loading = model.load();
    drafts.agent = {};
    await loading;
    expect(onSettings).toHaveBeenLastCalledWith(native, { agent: false, capabilities: true });
    const applying = model.restart(gateway, async () => "fresh");
    const saved = { ...native, ...pendingRestart };
    model.applyMutation(saved);
    model.receiveShellSnapshot(saved);
    drafts.capabilities = [drafts.capabilities[0], {}];
    await applying;
    expect(gateway).not.toHaveBeenCalled();
    expect(read).toHaveBeenLastCalledWith("fresh");
    expect(onSettings).toHaveBeenLastCalledWith(native, { agent: true, capabilities: false });
  });

  it("surfaces a native restart failure even if a blur save finished first", async () => {
    const { model, setError, publish } = visit(native);
    const applying = model.restart(undefined, async () => { throw new Error("restart failed"); });
    const saved = { ...native, ...pendingRestart };
    model.applyMutation(saved);
    await applying;
    expect(setError).toHaveBeenCalledWith("restart failed");
    expect(model.getSettings()).toBe(saved);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ hostEngineApplying: false }));
  });

  it("ignores native restart results after leaving the visit", async () => {
    const { model, read, onSettings, setError } = visit(native);
    read.mockResolvedValue(payload());
    const applying = model.restart(undefined, async () => "fresh");
    model.cancelLoad();
    await applying;
    expect(onSettings).not.toHaveBeenCalled();
    expect(setError).not.toHaveBeenCalled();
  });
});

describe("settings edit queue", () => {
  it("shares a revision and drains a pending revert, but never follows a different object", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const draft = { identity: "a", signature: "changed", enabled: true, dirty: true, onSave };
    const queue = createEditQueue(draft);
    const saving = queue.save();
    expect(queue.save()).toBe(saving);
    queue.update({ ...draft, signature: "original", dirty: false });
    const reverting = queue.commit();
    queue.update({ ...draft, identity: "b", signature: "new" });
    await reverting;
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(queue.needsCompletion()).toBe(true);
    queue.reset();
    expect(queue.needsCompletion()).toBe(false);
  });

  it("blocks invalid drafts and retries the same revision after failure", async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(true);
    const draft = { identity: "a", signature: "value", enabled: false, dirty: true, onSave };
    const queue = createEditQueue(draft);
    expect(await queue.commit()).toBe(false);
    queue.update({ ...draft, enabled: true });
    expect(await queue.commit()).toBe(false);
    expect(await queue.commit()).toBe(true);
    expect(onSave).toHaveBeenCalledTimes(2);
  });
});

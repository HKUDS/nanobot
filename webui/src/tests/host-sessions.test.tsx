import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHostSessions, MAX_HOST_VIEWS } from "@/components/remote/useHostSessions";
import type { RemoteConnection } from "@/lib/remote-instances";

const mocks = vi.hoisted(() => ({ read: vi.fn(), request: vi.fn(), token: () => "token",
  client: { requestMutation: (...args: unknown[]) => mocks.request(...args), onStatus: () => () => {} } }));
vi.mock("@/providers/ClientProvider", () => ({ useClient: () => ({ client: mocks.client, getToken: mocks.token }) }));
vi.mock("@/lib/remote-instances", async (original) => ({
  ...await original<typeof import("@/lib/remote-instances")>(), readRemoteInstances: mocks.read,
}));
const ids = Array.from({ length: 4 }, (_, i) => `3b968d52-081d-4898-9970-ff0a1fc9381${i}`);
const connections: RemoteConnection[] = ids.map((id, i) => ({ id, name: `Server ${i}`, host: `host-${i}`, hostname: `host-${i}`,
  config_path: "/home/test/.nanobot/config.json", gateway_id: `gateway-${i}`, url: `http://127.0.0.1:${24000 + i}/#/?bootstrapSecret=secret` }));
const directory = { available: true, profiles: connections.map((item) => ({ ...item, connected: true })) };
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
type Session = ReturnType<typeof useHostSessions>;
async function start(result: { current: Session }, index: number) {
  let completion!: Promise<void>;
  await act(async () => { completion = result.current.connect(ids[index]); });
  return { completion };
}
async function ready(result: { current: Session }, index: number) {
  const { completion } = await start(result, index);
  await act(async () => { result.current.loaded(ids[index]); await completion; });
}

function setupHostSessionsEnv() {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  vi.useFakeTimers();
  window.sessionStorage.clear();
  mocks.read.mockReset().mockResolvedValue(directory);
  mocks.request.mockReset().mockImplementation(async (action: string, payload: { id: string }) =>
    action === "remote.connect" ? connections.find((item) => item.id === payload.id) : {
      ...directory, profiles: directory.profiles.map((profile) =>
        profile.id === payload.id ? { ...profile, connected: false } : profile),
    });
}

function resetHostSessionsEnv() {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setupHostSessionsEnv();
}

beforeEach(setupHostSessionsEnv);
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("host session lifecycle", () => {
  it("probes only the active visible host and observes local directory connections through targeted polls", async () => {
    // Does not probe retained views while local or hidden, and rechecks on return.
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const { result } = renderHook(useHostSessions);
    await ready(result, 0);
    act(() => result.current.local());
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(mocks.read).not.toHaveBeenCalled();
    await act(async () => { await result.current.connect(ids[0]); });
    expect(mocks.read.mock.calls.some(([, targets]) => targets?.includes(ids[0]))).toBe(true);
    act(() => { visibility = "hidden"; document.dispatchEvent(new Event("visibilitychange")); });
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(mocks.read).not.toHaveBeenCalled();
    await act(async () => { visibility = "visible"; document.dispatchEvent(new Event("visibilitychange")); });
    expect(mocks.read.mock.calls.some(([, targets]) => targets?.includes(ids[0]))).toBe(true);
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.connect")).toHaveLength(1);
    expect(result.current.frames).toHaveLength(1);
    resetHostSessionsEnv();

    // Only probes the selected host, not every retained view.
    const selectedOnly = renderHook(useHostSessions).result;
    await ready(selectedOnly, 0);
    await ready(selectedOnly, 1);
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(mocks.read).toHaveBeenCalledWith("token", [ids[1]]);
    expect(mocks.read.mock.calls.every(([, targets]) => !targets?.includes(ids[0]))).toBe(true);
    resetHostSessionsEnv();

    // Checks existing connections only while the local directory is observed.
    mocks.read.mockResolvedValue({ ...directory, profiles: [
      directory.profiles[0], { ...directory.profiles[1], connected: false, connection_error: "remote_unreachable" },
      { ...directory.profiles[2], connected: false, connection_error: "pair_authorization_rejected" },
      { ...directory.profiles[3], connected: false, gateway_id: undefined },
    ] });
    const watched = renderHook(useHostSessions).result;
    await act(async () => {});
    let stop!: () => void;
    await act(async () => { stop = watched.current.watchDirectory(); });
    expect(mocks.read).toHaveBeenCalledWith("token", ids.slice(0, 3));
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(mocks.read.mock.calls).toEqual([["token", ids.slice(0, 3)]]);
    act(stop);
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    resetHostSessionsEnv();

    // Discovers connections and then updates the directory through targeted polls.
    mocks.read.mockResolvedValue({ ...directory, profiles: [] });
    const discover = renderHook(useHostSessions).result;
    await act(async () => {});
    await act(async () => { discover.current.watchDirectory(); });
    mocks.read.mockResolvedValue({ ...directory, profiles: [directory.profiles[0]] });
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(mocks.read.mock.calls).toEqual([["token", []], ["token", [ids[0]]]]);
    mocks.read.mockResolvedValue({ ...directory, profiles: directory.profiles.slice(0, 2) });
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(mocks.read.mock.calls).toEqual([["token", [ids[0]]]]);
    expect(discover.current.directory?.profiles).toHaveLength(2);
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(mocks.read.mock.calls).toEqual([["token", ids.slice(0, 2)]]);
  });

  it("tracks distinct health probe failures, notices setup recovery, drops departed probes, and rechecks queued wakes", async () => {
    // Keeps checking an observed host after a setup error and notices its recovery.
    const setupRecovery = renderHook(useHostSessions).result;
    await ready(setupRecovery, 0);
    mocks.read.mockResolvedValue({ ...directory, profiles: directory.profiles.map((p) =>
      p.id === ids[0] ? { ...p, connected: false, connection_error: "remote_auth_failed", health_check: 1 } : p) });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(setupRecovery.current.frames[0].offline).toBe(true);
    mocks.read.mockResolvedValue(directory);
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(mocks.read.mock.calls).toEqual([["token", [ids[0]]]]);
    expect(setupRecovery.current.frames[0].offline).toBe(false);
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.connect")).toHaveLength(1);
    resetHostSessionsEnv();

    // Counts distinct failed probes rather than repeated reads of a cached failure.
    const distinct = renderHook(useHostSessions).result;
    await ready(distinct, 0);
    let revision = 41;
    let connected = false;
    mocks.read.mockImplementation(async () => ({ ...directory, profiles: directory.profiles.map((p) =>
      p.id === ids[0] ? { ...p, connected, health_check: revision, connection_error: connected ? "" : "remote_unreachable" } : p) }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(distinct.current.frames[0].failures).toBe(1);
    await act(async () => { await distinct.current.refresh(); await distinct.current.refresh(); });
    expect(distinct.current.frames[0].failures).toBe(1);
    expect(distinct.current.frames[0].offline).toBe(false);
    revision += 1;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(distinct.current.frames[0].offline).toBe(true);
    connected = true; revision += 1;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(distinct.current.frames[0].offline).toBe(false);
    expect(distinct.current.selected?.id).toBe(ids[0]);
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.connect")).toHaveLength(1);
    resetHostSessionsEnv();

    // Does not start a queued probe after its observer leaves.
    const departed = renderHook(useHostSessions).result;
    await ready(departed, 0);
    const slowDepart = deferred<typeof directory>();
    mocks.read.mockReturnValueOnce(slowDepart.promise);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    let stop!: () => void;
    await act(async () => { stop = departed.current.watchDirectory(); });
    act(() => { stop(); departed.current.local(); });
    mocks.read.mockClear();
    await act(async () => { slowDepart.resolve(directory); await vi.advanceTimersByTimeAsync(30_000); });
    expect(mocks.read).not.toHaveBeenCalled();
    expect(departed.current.frames).toHaveLength(1);
    resetHostSessionsEnv();

    // Rechecks a queued wake immediately even when the old request fails.
    const wake = renderHook(useHostSessions).result;
    await ready(wake, 0);
    const slowWake = deferred<typeof directory>();
    mocks.read.mockReturnValueOnce(slowWake.promise);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    act(() => { window.dispatchEvent(new Event("online")); window.dispatchEvent(new Event("pageshow")); });
    mocks.read.mockClear();
    await act(async () => { slowWake.reject(new Error("directory_unavailable")); });
    expect(mocks.read.mock.calls.filter(([, targets]) => targets?.length)).toEqual([["token", [ids[0]]]]);
    expect(wake.current.selected?.id).toBe(ids[0]);
    expect(wake.current.frames[0].offline).toBe(false);
  });

  it("handles warm revalidation cancellation, gateway mismatch, notification reveal, and reconnect error scoping", async () => {
    // Can cancel a warm view's revalidation without activating it.
    const cancelWarm = renderHook(useHostSessions).result;
    await ready(cancelWarm, 0);
    act(() => cancelWarm.current.local());
    const slow = deferred<typeof directory>();
    mocks.read.mockReturnValueOnce(slow.promise);
    const { completion } = await start(cancelWarm, 0);
    expect(cancelWarm.current.pending?.id).toBe(ids[0]);
    act(() => cancelWarm.current.cancel());
    await act(async () => { slow.resolve(directory); await completion; });
    expect(cancelWarm.current.selected).toBeNull();
    expect(cancelWarm.current.frames).toHaveLength(1);
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.connect")).toHaveLength(1);
    resetHostSessionsEnv();

    // Does not reuse a retained view when revalidation finds a different gateway.
    const mismatch = renderHook(useHostSessions).result;
    await ready(mismatch, 0);
    act(() => mismatch.current.local());
    mocks.read.mockResolvedValue({ ...directory, profiles: directory.profiles.map((p) =>
      p.id === ids[0] ? { ...p, gateway_id: "another-gateway" } : p) });
    mocks.request.mockRejectedValueOnce(new Error("instance_changed"));
    await act(async () => { await expect(mismatch.current.connect(ids[0])).rejects.toThrow("instance_changed"); });
    expect(mismatch.current.selected).toBeNull();
    expect(mismatch.current.frames[0].offline).toBe(true);
    expect(mismatch.current.frames[0].connection.gateway_id).toBe("gateway-0");
    resetHostSessionsEnv();

    // Reveals only a loaded live view for notifications, without connecting.
    const notify = renderHook(useHostSessions).result;
    await ready(notify, 0);
    await ready(notify, 1);
    mocks.request.mockClear();
    act(() => { expect(notify.current.reveal(ids[0])).toBe(true); });
    expect(notify.current.selected?.id).toBe(ids[0]);
    act(() => { expect(notify.current.reveal(ids[3])).toBe(false); });
    let check = 0;
    mocks.read.mockImplementation(async () => ({ ...directory, profiles: directory.profiles.map((p) => ({ ...p, connected: false, health_check: ++check })) }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    act(() => { expect(notify.current.reveal(ids[0])).toBe(false); });
    expect(mocks.request).not.toHaveBeenCalled();
    resetHostSessionsEnv();

    // Clears a failed reconnect only after that host's loaded view recovers.
    const reconnect = renderHook(useHostSessions).result;
    await ready(reconnect, 0);
    mocks.read.mockResolvedValue({ ...directory, profiles: directory.profiles.map((p) => ({ ...p, connected: false })) });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    mocks.request.mockRejectedValueOnce(new Error("ssh_unreachable"));
    await act(async () => { await expect(reconnect.current.connect(ids[0])).rejects.toThrow("ssh_unreachable"); });
    expect(reconnect.current.error).toBe("ssh_unreachable");
    mocks.read.mockResolvedValue(directory);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(reconnect.current.frames[0].offline).toBe(false);
    expect(reconnect.current.error).toBe("");
    resetHostSessionsEnv();

    // Does not clear a failed destination because the active host is healthy.
    const scopedError = renderHook(useHostSessions).result;
    await ready(scopedError, 0);
    mocks.request.mockRejectedValueOnce(new Error("ssh_unreachable"));
    await act(async () => { await expect(scopedError.current.connect(ids[1])).rejects.toThrow("ssh_unreachable"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(scopedError.current.error).toBe("ssh_unreachable");
    expect(scopedError.current.selected?.id).toBe(ids[0]);
  });

  it("ignores stale health failures after reconnect and keeps superseded gateway or restarted proxy views offline", async () => {
    const staleHook = renderHook(useHostSessions).result;
    await ready(staleHook, 0);
    let revision = 0;
    mocks.read.mockImplementation(async () => ({ ...directory, profiles: directory.profiles.map((p) =>
      ({ ...p, connected: false, connection_error: "remote_unreachable", health_check: ++revision })) }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(staleHook.current.frames[0].offline).toBe(true);
    const stale = deferred<typeof directory>();
    mocks.read.mockReturnValueOnce(stale.promise);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    mocks.read.mockResolvedValue(directory);
    await act(async () => { await staleHook.current.connect(ids[0]); });
    await act(async () => { stale.resolve({ ...directory, profiles: [] }); });
    expect(staleHook.current.frames[0].failures).toBe(0);
    expect(staleHook.current.directory?.profiles).toHaveLength(4);
    resetHostSessionsEnv();

    // Keeps an old gateway view offline when another tab connects a new gateway.
    const newGateway = renderHook(useHostSessions).result;
    await ready(newGateway, 0);
    mocks.read.mockResolvedValue({ ...directory, profiles: directory.profiles.map((p) =>
      p.id === ids[0] ? { ...p, gateway_id: "restarted-gateway" } : p) });
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(mocks.read.mock.calls).toEqual([["token", [ids[0]]], ["token", [ids[0]]]]);
    expect(newGateway.current.frames[0].offline).toBe(true);
    expect(newGateway.current.selected?.id).toBe(ids[0]);
    resetHostSessionsEnv();

    // Does not revive an old proxy view after the local gateway restarts.
    const proxyRestart = renderHook(useHostSessions).result;
    await ready(proxyRestart, 0);
    mocks.read.mockResolvedValue({ ...directory, profiles: directory.profiles.map((p) =>
      p.id === ids[0] ? { ...p, view_id: "new-local-proxy-session" } : p) });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(proxyRestart.current.frames[0].offline).toBe(true);
    expect(proxyRestart.current.frames[0].error).toBe("instance_changed");
  });

  it("switches warm without RPC, retains views while local, keeps active host on failure, and lets latest connect win", async () => {
    const warmSwitch = renderHook(useHostSessions).result;
    await ready(warmSwitch, 0);
    const { completion } = await start(warmSwitch, 1);
    expect(warmSwitch.current.selected?.id).toBe(ids[0]);
    expect(warmSwitch.current.pending?.id).toBe(ids[1]);
    await act(async () => { warmSwitch.current.loaded(ids[1]); await completion; });
    expect(warmSwitch.current.selected?.id).toBe(ids[1]);
    await act(async () => { await warmSwitch.current.connect(ids[0]); });
    expect(warmSwitch.current.selected?.id).toBe(ids[0]);
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.connect")).toHaveLength(2);
    resetHostSessionsEnv();

    // Retains views and shared tunnels when switching local, including after a long idle.
    const retained = renderHook(useHostSessions).result;
    await ready(retained, 0);
    const frame = retained.current.frames[0];
    act(() => retained.current.local());
    await act(async () => { await vi.advanceTimersByTimeAsync(15 * 60_000); });
    expect(retained.current.selected).toBeNull();
    expect(retained.current.frames[0]).toBe(frame);
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.disconnect")).toBe(false);
    await act(async () => { await retained.current.connect(ids[0]); });
    expect(retained.current.selected?.id).toBe(ids[0]);
    resetHostSessionsEnv();

    // A failed destination leaves the active host usable.
    const failedDest = renderHook(useHostSessions).result;
    await ready(failedDest, 0);
    mocks.request.mockRejectedValueOnce(new Error("ssh_unreachable"));
    await act(async () => { await expect(failedDest.current.connect(ids[1])).rejects.toThrow("ssh_unreachable"); });
    expect(failedDest.current.selected?.id).toBe(ids[0]);
    expect(failedDest.current.frames[0].offline).toBe(false);
    expect(failedDest.current.pending).toBeNull();
    resetHostSessionsEnv();

    // The latest choice wins even when an earlier SSH request finishes later.
    const race = renderHook(useHostSessions).result;
    const slow = deferred<RemoteConnection>();
    mocks.request.mockReturnValueOnce(slow.promise);
    const first = await start(race, 0);
    await ready(race, 1);
    await act(async () => { slow.resolve(connections[0]); await first.completion; });
    expect(race.current.selected?.id).toBe(ids[1]);
    expect(race.current.frames).toHaveLength(1);
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.disconnect")).toBe(false);
  });

  it("handles SSH/load cancellation, cold page timeouts, and overlapping same-host requests or retries", async () => {
    // Cancelling SSH suppresses late errors and never activates a host.
    const cancelSsh = renderHook(useHostSessions).result;
    const slow = deferred<RemoteConnection>();
    mocks.request.mockReturnValueOnce(slow.promise);
    const sshFirst = await start(cancelSsh, 0);
    act(() => cancelSsh.current.cancel());
    await act(async () => { slow.reject(new Error("ssh_unreachable")); await sshFirst.completion; });
    expect(cancelSsh.current.selected).toBeNull();
    expect(cancelSsh.current.pending).toBeNull();
    expect(cancelSsh.current.error).toBe("");
    resetHostSessionsEnv();

    // Cancelling page load releases an unused view slot and ignores a late load event.
    const cancelLoad = renderHook(useHostSessions).result;
    const loadFirst = await start(cancelLoad, 0);
    await act(async () => { cancelLoad.current.cancel(); await loadFirst.completion; });
    act(() => cancelLoad.current.loaded(ids[0]));
    expect(cancelLoad.current.selected).toBeNull();
    expect(cancelLoad.current.frames).toHaveLength(0);
    mocks.read.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mocks.read).not.toHaveBeenCalled();
    resetHostSessionsEnv();

    // A timed-out cold page leaves the old host intact and can be retried.
    const timeout = renderHook(useHostSessions).result;
    await ready(timeout, 0);
    const { completion } = await start(timeout, 1);
    const rejected = expect(completion).rejects.toThrow("view_load_failed");
    await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
    expect(timeout.current.pending?.id).toBe(ids[1]);
    expect(timeout.current.selected?.id).toBe(ids[0]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); await rejected; });
    expect(timeout.current.selected?.id).toBe(ids[0]);
    expect(timeout.current.frames).toHaveLength(1);
    await ready(timeout, 1);
    expect(timeout.current.selected?.id).toBe(ids[1]);
    resetHostSessionsEnv();

    // A newer request for the same host is not removed by the previous cancelled load.
    const sameHost = renderHook(useHostSessions).result;
    const req1 = await start(sameHost, 0);
    const req2 = await start(sameHost, 0);
    await act(async () => { sameHost.current.loaded(ids[0]); await Promise.all([req1.completion, req2.completion]); });
    expect(sameHost.current.selected?.id).toBe(ids[0]);
    expect(sameHost.current.frames).toHaveLength(1);
    resetHostSessionsEnv();

    // Releases an unfinished view when a same-host retry fails.
    const retryFail = renderHook(useHostSessions).result;
    const unfinished = await start(retryFail, 0);
    mocks.request.mockRejectedValueOnce(new Error("ssh_unreachable"));
    await act(async () => {
      await expect(retryFail.current.connect(ids[0])).rejects.toThrow("ssh_unreachable");
      await unfinished.completion;
    });
    expect(retryFail.current.frames).toHaveLength(0);
    expect(retryFail.current.selected).toBeNull();
  });

  it("bounds view memory and closes disconnected views without second directory reads or stopping remote bots", async () => {
    // Uses the disconnect result without a second directory read.
    const disconnectSingle = renderHook(useHostSessions).result;
    await ready(disconnectSingle, 0);
    const reads = mocks.read.mock.calls.length;
    mocks.read.mockRejectedValue(new Error("directory_unavailable"));
    await act(async () => { await expect(disconnectSingle.current.disconnect(ids[0])).resolves.toBeUndefined(); });
    expect(disconnectSingle.current.selected).toBeNull();
    expect(disconnectSingle.current.frames).toHaveLength(0);
    expect(disconnectSingle.current.directory?.profiles.find((profile) => profile.id === ids[0])?.connected).toBe(false);
    expect(mocks.read).toHaveBeenCalledTimes(reads);
    expect(disconnectSingle.current.directoryError).toBe(false);
    resetHostSessionsEnv();

    // Bounds view memory without silently discarding user drafts.
    const bounded = renderHook(useHostSessions).result;
    for (let i = 0; i < MAX_HOST_VIEWS; i++) await ready(bounded, i);
    await act(async () => { await expect(bounded.current.connect(ids[3])).rejects.toThrow("view_limit"); });
    expect(bounded.current.frames.map((item) => item.connection.id)).toEqual(ids.slice(0, 3));
    expect(bounded.current.selected?.id).toBe(ids[2]);
    await act(async () => { await bounded.current.disconnect(ids[0]); });
    expect(bounded.current.frames).toHaveLength(2);
    await ready(bounded, 3);
    expect(bounded.current.selected?.id).toBe(ids[3]);
    resetHostSessionsEnv();

    // Explicit disconnect closes that view, but never stops the remote bot.
    const explicit = renderHook(useHostSessions).result;
    await ready(explicit, 0);
    await ready(explicit, 1);
    await act(async () => { await explicit.current.disconnect(ids[1]); });
    expect(explicit.current.selected).toBeNull();
    expect(explicit.current.frames.map((item) => item.connection.id)).toEqual([ids[0]]);
    expect(mocks.request).toHaveBeenCalledWith("remote.disconnect", { id: ids[1] }, 65_000);
    expect(mocks.request.mock.calls.some(([action]) => action.includes("stop"))).toBe(false);
  });
});

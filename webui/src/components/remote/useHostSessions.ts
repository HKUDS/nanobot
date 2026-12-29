import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useClient } from "@/providers/ClientProvider";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { readPairReturn } from "@/lib/remote-pair-return";
import { needsRemoteSetup, readRemoteInstances, readSelectedRemote, readRecentRemotes, rememberSelectedRemote, rememberRecentRemote, remoteAction, validateRemoteConnection, type RemoteConnection, type RemoteDirectory, type SelectedRemote } from "@/lib/remote-instances";
export const MAX_HOST_VIEWS = 3;
export interface HostFrame {
  connection: RemoteConnection; loaded: boolean; offline: boolean; failures: number; healthCheck?: number; error?: string;
}
type NamedHost = { id: string; name: string };
const EMPTY_DIRECTORY: RemoteDirectory = { available: false, profiles: [] };
// Commands can follow one another before React commits the next render.
function useLiveValue<T>(initial: T | (() => T), persist?: (value: T) => void) {
  const [value, render] = useState<T>(initial);
  const latest = useRef(value);
  const set = useCallback((next: T) => { latest.current = next; render(next); persist?.(next); }, [persist]);
  return [value, set, latest] as const;
}
export function useHostSessions() {
  const { client, getToken } = useClient();
  const pageVisible = usePageVisibility();
  const [directory, setDirectory, directoryRef] = useLiveValue<RemoteDirectory | null>(null);
  const [directoryError, setDirectoryError] = useState(false);
  const [selected, setSelected, selectedRef] = useLiveValue<SelectedRemote | null>(
    () => readPairReturn() ? null : readSelectedRemote(), rememberSelectedRemote);
  const [recentIds, setRecentIds, recentIdsRef] = useLiveValue(readRecentRemotes);
  const [frames, setFrames] = useState<HostFrame[]>([]);
  const [pending, setPendingSwitch, pendingRef] = useLiveValue<NamedHost | null>(() => selected && { id: selected.id, name: selected.name });
  const [failure, setFailure] = useState<{ id: string; code: string } | null>(null);
  const [observing, setObserving] = useState(false);
  const [namePreview, setNamePreview] = useState<NamedHost | null>(null);
  const directoryRead = useRef<{ generation: number; ids: string[]; promise: Promise<RemoteDirectory> } | null>(null);
  const observers = useRef(0);
  const initial = useRef(selected);
  const cache = useRef(new Map<string, HostFrame>());
  const directoryGeneration = useRef(0);
  const mounted = useRef(true);
  const epoch = useRef(0);
  const waiter = useRef<{ id: string; finish: (ready: boolean) => void } | null>(null);
  const watchDirectory = useCallback(() => {
    observers.current += 1; setObserving(true);
    return () => { observers.current -= 1; setObserving(observers.current > 0); };
  }, []);
  const clearError = useCallback(() => setFailure(null), []);
  const publish = useCallback(() => { if (mounted.current) setFrames([...cache.current.values()]); }, []);
  const cancel = useCallback(() => {
    epoch.current += 1;
    waiter.current?.finish(false);
    waiter.current = null;
    if (mounted.current) setPendingSwitch(null); else pendingRef.current = null;
  }, [pendingRef, setPendingSwitch]);
  const select = useCallback((value: SelectedRemote | null) => {
    setSelected(value);
    if (value) setRecentIds(rememberRecentRemote(value.id, recentIdsRef.current));
    clearError(); publish();
  }, [clearError, publish, recentIdsRef, setRecentIds, setSelected]);
  const local = useCallback(() => { cancel(); select(null); }, [cancel, select]);
  const reveal = useCallback((id: string) => {
    const frame = cache.current.get(id);
    if (!frame?.loaded || frame.offline) return false;
    cancel(); select(frame.connection);
    return true;
  }, [cancel, select]);
  const applyDirectory = useCallback((next: RemoteDirectory, probe = false) => {
    setDirectory(next); setDirectoryError(false);
    const byId = new Map(next.profiles.map(p => [p.id, p]));
    const syncName = <T extends NamedHost>(host: T | null, update: (value: T) => void) => {
      const profile = host && byId.get(host.id);
      if (host && profile && profile.name !== host.name) update({ ...host, name: profile.name });
    };
    syncName(selectedRef.current, setSelected);
    syncName(pendingRef.current, setPendingSwitch);
    let dirty = false;
    for (const [id, frame] of cache.current) {
      const profile = byId.get(id);
      if (profile && profile.name !== frame.connection.name) {
        frame.connection = { ...frame.connection, name: profile.name }; dirty = true;
      }
      if (!probe || id === pendingRef.current?.id) continue;
      const changed = (!!profile?.gateway_id && profile.gateway_id !== frame.connection.gateway_id)
        || (!!profile?.view_id && profile.view_id !== frame.connection.view_id);
      const connected = !!profile?.connected && !changed;
      if (connected) frame.failures = 0;
      else if (!profile?.gateway_id || changed || needsRemoteSetup(profile.connection_error || "")) frame.failures = 2;
      else if (profile.health_check !== frame.healthCheck) frame.failures += 1;
      frame.healthCheck = profile?.health_check;
      if (connected || frame.failures >= 2) {
        frame.offline = !connected;
        frame.error = connected ? "" : changed ? "instance_changed" : profile?.connection_error || (!profile ? "profile_not_found" : "");
      }
      if (connected && frame.loaded) setFailure(c => c?.id === id ? null : c);
    }
    if (dirty || (probe && cache.current.size)) publish();
  }, [pendingRef, publish, selectedRef, setDirectory, setPendingSwitch, setSelected]);
  const rename = useCallback(async (id: string, name: string) => {
    const intent = { id, name };
    setNamePreview(intent);
    try {
      const next = await remoteAction<RemoteDirectory>(client, "rename", intent);
      directoryGeneration.current += 1;
      if (mounted.current) applyDirectory(next);
    } finally { if (mounted.current) setNamePreview(c => c === intent ? null : c); }
  }, [applyDirectory, client]);
  const readDirectory = useCallback(function read(ids: string[] = [], wanted: () => boolean = () => true): Promise<RemoteDirectory> {
    if (!mounted.current || !wanted()) return Promise.resolve(directoryRef.current || EMPTY_DIRECTORY);
    if (window.top !== window) { if (mounted.current) applyDirectory(EMPTY_DIRECTORY); return Promise.resolve(EMPTY_DIRECTORY); }
    if (document.visibilityState === "hidden") ids = [];
    const generation = directoryGeneration.current;
    const pendingRead = directoryRead.current;
    if (pendingRead?.generation === generation) {
      return ids.every(id => pendingRead.ids.includes(id)) ? pendingRead.promise : pendingRead.promise.catch(() => {}).then(() => read(ids, wanted));
    }
    const current = () => mounted.current && generation === directoryGeneration.current;
    const promise = readRemoteInstances(getToken(), ids).then(next => {
      if (current()) applyDirectory(next, true);
      return next;
    }).catch((reason: unknown) => {
      if (current()) {
        setDirectoryError(true);
        for (const id of ids) {
          const frame = cache.current.get(id);
          if (frame && id !== pendingRef.current?.id && ++frame.failures >= 2) { frame.offline = true; frame.error = "directory_unavailable"; }
        }
        if (ids.length) publish();
      }
      throw reason;
    });
    directoryRead.current = { generation, ids, promise };
    const finish = () => { if (directoryRead.current?.promise === promise) directoryRead.current = null; };
    void promise.then(finish, finish);
    return promise;
  }, [applyDirectory, directoryRef, getToken, pendingRef, publish]);
  const healthTargets = useCallback(() => {
    const profiles = directoryRef.current?.profiles ?? [];
    const ids = observers.current ? profiles.filter(p => p.gateway_id).map(p => p.id) : [];
    if (selectedRef.current && cache.current.has(selectedRef.current.id)) ids.push(selectedRef.current.id);
    return [...new Set(ids)].filter(id => id !== pendingRef.current?.id);
  }, [directoryRef, pendingRef, selectedRef]);
  const refresh = useCallback(async () => {
    const next = await readDirectory();
    const ids = healthTargets();
    return mounted.current && document.visibilityState !== "hidden" && ids.length ? readDirectory(ids) : next;
  }, [healthTargets, readDirectory]);
  const connect = useCallback(async (id: string, stillWanted: () => boolean = () => true) => {
    cancel();
    const attempt = epoch.current;
    const wanted = () => mounted.current && attempt === epoch.current && stillWanted();
    const warm = cache.current.get(id);
    // Let the user choose what to close. An idle view can still hold drafts and attachments.
    if (!warm && cache.current.size >= MAX_HOST_VIEWS) { setFailure({ id, code: "view_limit" }); throw new Error("view_limit"); }
    directoryGeneration.current += 1;
    setPendingSwitch({ id, name: directory?.profiles.find(i => i.id === id)?.name || initial.current?.name || id });
    setFailure(null);
    let openingFrame = warm?.loaded ? undefined : warm;
    try {
      if (warm?.loaded && !warm.offline) {
        const next = await readDirectory([id], wanted);
        if (!wanted()) return;
        const p = next.profiles.find(i => i.id === id);
        if (p?.connected && p.gateway_id === warm.connection.gateway_id && p.view_id === warm.connection.view_id) return select(warm.connection);
        warm.offline = true; publish();
      }
      const connection = validateRemoteConnection(await remoteAction<RemoteConnection>(client, "connect", { id }));
      directoryGeneration.current += 1;
      if (!wanted()) return;
      let frame = cache.current.get(id);
      if (!frame || frame.connection.url !== connection.url || frame.connection.gateway_id !== connection.gateway_id || frame.connection.view_id !== connection.view_id) {
        frame = { connection, loaded: false, offline: false, failures: 0 };
        cache.current.set(id, frame);
      } else { frame.connection = connection; frame.offline = false; frame.failures = 0; frame.error = ""; }
      if (!frame.loaded) openingFrame = frame;
      publish();
      void readDirectory().catch(() => {});
      if (!frame.loaded) {
        const ready = await new Promise<boolean>((resolve, reject) => {
          const timer = window.setTimeout(() => { waiter.current = null; reject(new Error("view_load_failed")); }, 60_000);
          waiter.current = { id, finish: ok => { window.clearTimeout(timer); resolve(ok); } };
        });
        if (!ready) return;
      }
      if (wanted()) select(frame.connection);
    } catch (reason) {
      if (wanted()) { setFailure({ id, code: reason instanceof Error ? reason.message : "unknown" }); void refresh().catch(() => {}); throw reason; }
    } finally {
      if (openingFrame && !openingFrame.loaded && cache.current.get(id) === openingFrame
        && (attempt === epoch.current || pendingRef.current?.id !== id)) { cache.current.delete(id); publish(); }
      if (attempt === epoch.current) setPendingSwitch(null);
    }
  }, [cancel, client, directory, pendingRef, publish, readDirectory, refresh, select, setPendingSwitch]);
  const connectRef = useRef(connect);
  connectRef.current = connect;
  const loaded = useCallback((id: string) => {
    const frame = cache.current.get(id);
    if (frame) { frame.loaded = true; publish(); }
    if (waiter.current?.id === id) { waiter.current.finish(true); waiter.current = null; }
  }, [publish]);
  // Tunnels are shared across tabs. Switching hosts must not disconnect the previous one.
  const closeConnection = useCallback(async (id: string, action: "disconnect" | "remove") => {
    directoryGeneration.current += 1;
    if (pendingRef.current?.id === id) cancel();
    const next = await remoteAction<RemoteDirectory>(client, action, { id });
    directoryGeneration.current += 1;
    if (!mounted.current) return;
    if (selectedRef.current?.id === id) local();
    cache.current.delete(id);
    applyDirectory(next);
    publish();
  }, [applyDirectory, cancel, client, local, pendingRef, publish, selectedRef]);
  const disconnect = useCallback((id: string) => closeConnection(id, "disconnect"), [closeConnection]);
  const remove = useCallback((id: string) => closeConnection(id, "remove"), [closeConnection]);
  useEffect(() => {
    mounted.current = true;
    void readDirectory().catch(() => {});
    return () => { mounted.current = false; directoryGeneration.current += 1; cancel(); };
  }, [cancel, readDirectory]);
  useEffect(() => {
    const saved = initial.current;
    if (!saved || window.top !== window) return;
    const restoration = epoch.current;
    let started = false;
    const timer = window.setTimeout(() => {
      started = true;
      if (selectedRef.current?.id === saved.id && epoch.current === restoration) { setPendingSwitch(null); setFailure({ id: saved.id, code: "ssh_unreachable" }); }
    }, 15_000);
    const unsubscribe = client.onStatus(status => {
      if (status !== "open" || started) return;
      started = true; window.clearTimeout(timer);
      if (selectedRef.current?.id === saved.id && epoch.current === restoration) void connectRef.current(saved.id).catch(() => {});
    });
    return () => { window.clearTimeout(timer); unsubscribe(); };
  }, [client, selectedRef, setPendingSwitch]);
  useEffect(() => {
    if (window.top !== window || !pageVisible || (!selected?.id && !observing)) return;
    let disposed = false, running = false, refreshPending = false, timer: number | undefined;
    const visible = () => !disposed && document.visibilityState !== "hidden";
    const poll = async (readList = false) => {
      if (!visible()) return;
      if (running) { refreshPending = true; return; }
      running = true; window.clearTimeout(timer);
      try {
        do {
          refreshPending = false;
          if (readList || (observing && !healthTargets().length)) await readDirectory([], visible);
          if (!visible()) break;
          const ids = healthTargets();
          if (ids.length) await readDirectory(ids, visible);
        } while (refreshPending && !disposed);
      } catch { /* Keep the retained page; readDirectory owns health/error projection. */ }
      finally {
        running = false;
        if (refreshPending && visible()) void poll(true);
        else if (!disposed && (healthTargets().length || observing)) timer = window.setTimeout(() => void poll(), 5_000);
      }
    };
    const wake = () => { void poll(true); };
    window.addEventListener("online", wake); window.addEventListener("pageshow", wake);
    void poll(true);
    return () => { disposed = true; window.clearTimeout(timer); window.removeEventListener("online", wake); window.removeEventListener("pageshow", wake); };
  }, [healthTargets, observing, pageVisible, pending?.id, readDirectory, selected?.id]);
  const display = useMemo(() => {
    if (!namePreview) return { directory, selected, frames, pending };
    const group = directory?.profiles.find(p => p.id === namePreview.id)?.instance_id;
    const ids = new Set([namePreview.id, ...(directory?.profiles.filter(p => group && p.instance_id === group).map(p => p.id) ?? [])]);
    const named = <T extends NamedHost>(value: T) => ids.has(value.id) ? { ...value, name: namePreview.name } : value;
    return {
      directory: directory && { ...directory, profiles: directory.profiles.map(named) },
      selected: selected && named(selected), pending: pending && named(pending),
      frames: frames.map(f => ids.has(f.connection.id) ? { ...f, connection: named(f.connection) } : f),
    };
  }, [directory, frames, namePreview, pending, selected]);
  return {
    ...display, directoryError, refresh, watchDirectory, rename, recentIds, error: failure?.code || "", errorId: failure?.id,
    clearError, connect, cancel, local, reveal, disconnect, remove, loaded,
  };
}

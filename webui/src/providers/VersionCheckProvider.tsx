import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";

import { checkVersion, changeUpdateChannel, UPDATE_METHODS, type ReleaseStatus, type UpdateChannel, type UpdateMethod, type WebUIMutationTransport } from "@/lib/api";

export const VERSION_CHECK_TTL_MS = 60_000;

export type VersionResult =
  | { type: "up-to-date" }
  | { type: "update"; latestVersion: string; pypiUrl?: string; releaseUrl?: string }
  | { type: "release-status"; state: ReleaseStatus["state"] }
  | { type: "error"; message: string }
  | null;

function createVersionCheck(token: string, channels: boolean, client?: WebUIMutationTransport) {
  const listeners = new Set<() => void>();
  let pending: Promise<void> | null = null;
  let freshUntil = 0;
  let snapshot = {
    result: null as VersionResult,
    dismissedVersion: null as string | null,
    installationMethod: null as UpdateMethod | null,
    releaseStatus: null as ReleaseStatus | null,
    checking: false, canChangeChannel: false, changingChannel: false, channelError: "",
    dismiss() {
      if (snapshot.result?.type === "update") update({ dismissedVersion: snapshot.result.latestVersion });
    },
    check(options?: { force: boolean }): Promise<void> {
      const force = options?.force ?? true;
      if (pending) {
        if (force && !snapshot.changingChannel && !snapshot.checking) update({ checking: true });
        return pending;
      }
      if (!force && Date.now() < freshUntil) return Promise.resolve();
      pending = refresh(force);
      return pending;
    },
    changeChannel(channel: UpdateChannel): Promise<void> {
      const previous = snapshot.releaseStatus;
      if (pending || snapshot.changingChannel || !client || !previous || !snapshot.canChangeChannel) return Promise.resolve();
      pending = selectChannel(client, previous, channel);
      return pending;
    },
  };
  function update(patch: Partial<typeof snapshot>) {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach(listener => listener());
  }
  async function refresh(force: boolean) {
    if (force || !snapshot.result || snapshot.result.type === "error") update({ checking: true });
    try {
      const { installation_method, updateAvailable, releaseStatus, can_change_channel } = await checkVersion(token, "", channels);
      if (channels && !releaseStatus) throw new Error("The gateway did not return its update channel. Check again.");
      freshUntil = Date.now() + VERSION_CHECK_TTL_MS;
      update({
        checking: false,
        installationMethod: UPDATE_METHODS.find(method => method === installation_method) ?? null,
        releaseStatus: channels && releaseStatus ? releaseStatus : null,
        canChangeChannel: channels && can_change_channel === true,
        result: updateAvailable ? { type: "update", ...updateAvailable }
          : releaseStatus && releaseStatus.state !== "current" ? { type: "release-status", state: releaseStatus.state }
          : { type: "up-to-date" },
      });
    } catch (error) {
      freshUntil = 0;
      if (snapshot.checking) update({ result: { type: "error", message: (error as Error).message }, checking: false });
    } finally {
      if (!snapshot.changingChannel) pending = null;
    }
  }
  // Keep the same pending operation through the authoritative post-save check, even on failure.
  async function selectChannel(transport: WebUIMutationTransport, previous: ReleaseStatus, channel: UpdateChannel) {
    update({ changingChannel: true, channelError: "", releaseStatus: { ...previous, channel } });
    try {
      const selection = await changeUpdateChannel(transport, channel, previous.revision);
      update({ releaseStatus: { ...previous, ...selection }, result: null, dismissedVersion: null });
    } catch (error) {
      update({ channelError: (error as Error).message, releaseStatus: previous });
    } finally {
      await refresh(true);
      pending = null;
      update({ changingChannel: false });
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

type VersionCheckStore = ReturnType<typeof createVersionCheck>;
const VersionCheckContext = createContext<ReturnType<VersionCheckStore["getSnapshot"]> | null>(null);

export function VersionCheckProvider({ token, channels = false, client, children }: {
  token: string;
  channels?: boolean;
  client?: WebUIMutationTransport;
  children: ReactNode;
}) {
  const store = useMemo(() => createVersionCheck(token, channels, client), [token, channels, client]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return <VersionCheckContext.Provider value={snapshot}>{children}</VersionCheckContext.Provider>;
}

export function useVersionCheck() {
  const value = useOptionalVersionCheck();
  if (!value) throw new Error("useVersionCheck must be used within a VersionCheckProvider");
  return value;
}

export function useOptionalVersionCheck() {
  return useContext(VersionCheckContext);
}

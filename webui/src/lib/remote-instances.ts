import type { WebUIMutationTransport } from "./api";
import { fetchWithTimeout } from "./http";
export interface HostCompatibility {
  status: "compatible" | "unknown" | "update_host" | "update_client"; client_version: string; host_version: string;
}
export function isCompatibilityError(code: string): boolean {
  return ["webui_compatibility_unknown", "host_update_required", "client_update_required"].includes(code);
}
export interface RemoteProfile {
  id: string; name: string; host: string; port: number | null; ssh_config: string; identity_file: string;
  config_path: string; runtime_user: string; connected: boolean; gateway_id?: string; view_id?: string;
  connection_error?: string; health_check?: number; paired?: boolean; instance_id?: string;
  revoke_command?: string; authorized_until?: number; compatibility?: HostCompatibility;
}
interface RemoteProfileGroup { id: string; profile: RemoteProfile; connections: RemoteProfile[]; }
export function groupRemoteProfiles(profiles: RemoteProfile[], currentId: string | null): RemoteProfileGroup[] {
  const groups = new Map<string, RemoteProfile[]>();
  for (const profile of profiles) {
    const id = profile.instance_id || profile.id;
    const group = groups.get(id);
    if (group) group.push(profile);
    else groups.set(id, [profile]);
  }
  return Array.from(groups, ([id, connections]) => {
    const preferred = connections.find(i => i.id === currentId) || connections.find(i => i.connected)
      || [...connections].reverse().find(i => i.authorized_until != null && i.authorized_until * 1000 > Date.now())
      || connections[0];
    return { id, profile: { ...preferred, name: connections[0].name }, connections };
  });
}
export function needsRemoteSetup(code: string): boolean {
  return isCompatibilityError(code) || /^(pair_|host_key_|ssh_auth_failed$|ssh_agent_refused$|ssh_key_permissions$|ssh_config_|local_file_not_found$|local_webui_unavailable$|remote_auth_failed$|incompatible_gateway$|webui_disabled$|profile_not_found$)/.test(code);
}
export interface RemoteDirectory {
  available: boolean; machine_name?: string; client_version?: string; profiles: RemoteProfile[];
}
export interface SSHDiscovery {
  hosts: { host: string; source: string; ssh_config: string }[]; files: string[]; incomplete: boolean;
}
export interface RemoteConnection extends Pick<RemoteProfile, "id" | "name" | "host" | "config_path" | "view_id"> {
  hostname: string; gateway_id: string; url: string;
}
interface RemoteLocation extends Pick<RemoteProfile, "config_path" | "runtime_user"> { service: string; }
export interface RemoteInspection { hostname: string; candidates: RemoteLocation[]; incomplete: boolean; }
export async function readRemoteInstances(token: string, check: string[] = []): Promise<RemoteDirectory> {
  const query = new URLSearchParams(check.map(id => ["check", id]));
  const response = await fetchWithTimeout(`/api/remote-instances${query.size ? `?${query}` : ""}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 403 || response.status === 404) return { available: false, profiles: [] };
  if (!response.ok) throw new Error("directory_unavailable");
  return response.json() as Promise<RemoteDirectory>;
}
export function remoteAction<T>(client: WebUIMutationTransport, action: string, payload: Record<string, unknown>): Promise<T> {
  return client.requestMutation<T>(`remote.${action}`, payload, action === "pick_file" ? 310_000 : 65_000);
}
export function validateRemoteConnection(connection: RemoteConnection): RemoteConnection {
  const url = new URL(connection.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password || url.pathname !== "/") {
    throw new Error("invalid_remote_url");
  }
  return connection;
}
export type SelectedRemote = Pick<RemoteConnection, "id" | "name" | "hostname">;
const SELECTED_REMOTE = "nanobot.remote-instance";
const RECENT_REMOTES = "nanobot.recent-remote-instances";
const REMOTE_ID = /^[a-f0-9-]{36}$/;
const RECENT_LIMIT = 20;
const tryStorage = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
export function readRecentRemotes(): string[] {
  return tryStorage(() => {
    const value: unknown = JSON.parse(window.localStorage.getItem(RECENT_REMOTES) || "[]");
    return Array.isArray(value)
      ? [...new Set(value.filter((id): id is string => typeof id === "string" && REMOTE_ID.test(id)))].slice(0, RECENT_LIMIT)
      : [];
  }, []);
}
export function rememberRecentRemote(id: string, previous: string[]): string[] {
  const next = [id, ...previous.filter(item => item !== id)].slice(0, RECENT_LIMIT);
  tryStorage(() => { window.localStorage.setItem(RECENT_REMOTES, JSON.stringify(next)); }, undefined);
  return next;
}
export function readSelectedRemote(): SelectedRemote | null {
  return tryStorage(() => {
    if (window.top !== window) return null;
    const value = JSON.parse(window.sessionStorage.getItem(SELECTED_REMOTE) || "null") as SelectedRemote | null;
    return value && REMOTE_ID.test(value.id) && typeof value.name === "string" && typeof value.hostname === "string"
      ? value : null;
  }, null);
}
export function rememberSelectedRemote(value: SelectedRemote | null): void {
  tryStorage(() => {
    if (value) window.sessionStorage.setItem(SELECTED_REMOTE, JSON.stringify({ id: value.id, name: value.name, hostname: value.hostname }));
    else window.sessionStorage.removeItem(SELECTED_REMOTE);
  }, undefined);
}

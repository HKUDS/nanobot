import { mutation, readEndpoint, type WebUIMutationTransport } from "./transport";

export interface MobileDeviceSummary {
  device_id: string;
  pair_id?: string;
  name: string;
  platform: string;
  model: string;
  created_at: number;
  last_seen_at: number;
  revoked_at: number | null;
}

export interface PendingMobilePairSummary {
  pair_id: string;
  label: string;
  created_at: number;
  expires_at: number;
}

export interface MobileDevicesSnapshot {
  requires_restart: boolean;
  devices: MobileDeviceSummary[];
  pending_pairs: PendingMobilePairSummary[];
  listening_host: string;
  listening_port: number;
  lan_reachable: boolean;
  gateway_id: string;
  gateway_name: string;
}

export interface MobilePairStartResult {
  pair_id: string;
  label: string;
  created_at: number;
  expires_at: number;
  urls: string[];
  pairing_code: string;
  pairing_uri: string;
  listening_host: string;
  listening_port: number;
  lan_reachable: boolean;
  gateway_id: string;
  gateway_name: string;
}

export const fetchMobileDevices = readEndpoint<MobileDevicesSnapshot>("/api/mobile/devices");

export function startMobilePairing(
  transport: WebUIMutationTransport,
  payload: { replace_pair_id?: string } = {},
) {
  return mutation<MobilePairStartResult>(transport, "mobile_devices.pair_start", payload);
}

export function cancelMobilePairing(transport: WebUIMutationTransport, pairId: string) {
  return mutation<{ cancelled: boolean }>(transport, "mobile_devices.pair_cancel", { pair_id: pairId });
}

export function revokeMobileDevice(transport: WebUIMutationTransport, deviceId: string) {
  return mutation<{ device: MobileDeviceSummary }>(transport, "mobile_devices.revoke", { device_id: deviceId });
}

export function deleteMobileDevice(transport: WebUIMutationTransport, deviceId: string) {
  return mutation<{ deleted: boolean }>(transport, "mobile_devices.delete", { device_id: deviceId });
}

export function enableMobileLanAccess(transport: WebUIMutationTransport) {
  return mutation<MobileDevicesSnapshot>(
    transport,
    "mobile_devices.enable_lan",
    {},
  );
}

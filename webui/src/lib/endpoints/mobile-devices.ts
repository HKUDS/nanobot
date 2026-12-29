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
  phone?: Pick<MobileDeviceSummary, "name" | "platform" | "model">;
  pair_id: string;
  label: string;
  created_at: number;
  expires_at: number;
}

export interface MobileDevicesSnapshot {
  devices: MobileDeviceSummary[];
  pending_pairs: PendingMobilePairSummary[];
  can_manage: boolean;
  pairing_origin: string;
}

export interface MobilePairStartResult {
  pair_id: string;
  label: string;
  created_at: number;
  expires_at: number;
  urls: string[];
  pairing_code: string;
  pairing_uri: string;
  gateway_id: string;
  gateway_name: string;
}

export const fetchMobileDevices = readEndpoint<MobileDevicesSnapshot>("/api/mobile/devices");

export function startMobilePairing(transport: WebUIMutationTransport) {
  return mutation<MobilePairStartResult>(transport, "mobile_devices.pair_start", {});
}

export function cancelMobilePairing(transport: WebUIMutationTransport, pairId: string) {
  return mutation<{ cancelled: boolean }>(transport, "mobile_devices.pair_cancel", { pair_id: pairId });
}

export function deleteMobileDevice(transport: WebUIMutationTransport, deviceId: string) {
  return mutation<{ deleted: boolean }>(transport, "mobile_devices.delete", { device_id: deviceId });
}

export function approveMobilePairing(transport: WebUIMutationTransport, pairId: string) {
  return mutation<{ approved: boolean }>(transport, "mobile_devices.pair_approve", { pair_id: pairId });
}

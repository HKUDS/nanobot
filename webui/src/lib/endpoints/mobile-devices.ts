import { mutationEndpoint, readEndpoint } from "./transport";

export interface MobileDeviceSummary {
  device_id: string;
  pair_id: string;
  name: string;
  platform: string;
  last_seen_at: number;
  revoked_at: number | null;
}

export interface PendingMobilePairSummary {
  pair_id: string;
  phone?: { name: string };
}

export interface MobileDevicesSnapshot {
  devices: MobileDeviceSummary[];
  pending_pairs: PendingMobilePairSummary[];
  can_manage: boolean;
  pairing_origin: string;
}

export interface MobilePairStartResult {
  pair_id: string;
  created_at: number;
  expires_at: number;
  pairing_code: string;
  pairing_uri: string;
}

export const fetchMobileDevices = readEndpoint<MobileDevicesSnapshot>("/api/mobile/devices");

export const startMobilePairing = /*#__PURE__*/ mutationEndpoint<MobilePairStartResult>("mobile_devices.pair_start");
export const cancelMobilePairing = /*#__PURE__*/ mutationEndpoint<void, [pairId: string]>(
  "mobile_devices.pair_cancel", pair_id => ({ pair_id }),
);
export const approveMobilePairing = /*#__PURE__*/ mutationEndpoint<void, [pairId: string]>(
  "mobile_devices.pair_approve", pair_id => ({ pair_id }),
);
export const deleteMobileDevice = /*#__PURE__*/ mutationEndpoint<void, [deviceId: string]>(
  "mobile_devices.delete", device_id => ({ device_id }),
);

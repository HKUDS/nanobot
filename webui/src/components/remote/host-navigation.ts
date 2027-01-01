import { createContext, useEffect, useState } from "react";
import type { NanobotClient } from "@/lib/nanobot-client";

import type { HostAnchor, EmbeddedHost } from "./host-bridge";
import type { HostConnectionState } from "./remote-context";

export interface HostPicker {
  kind: "shell";
  name: string;
  hostname: string;
  localName: string;
  currentId: string | null;
  profiles: { id: string; name: string; host: string; state: HostConnectionState }[];
  recentIds: string[];
  pending: { id: string; name: string } | null;
  error: string;
  errorId?: string | null;
  switchFailure?: { id: string; attempt: number } | null;
  managing?: boolean;
  offline: boolean;
  offlineLabel?: string;
  select: (id: string | null) => void;
  manage: () => void;
  cancel: () => void;
  clearError: () => void;
  restoreFocus: () => void;
  watchDirectory?: () => () => void;
}
export interface EmbeddedPicker extends EmbeddedHost {
  kind: "embedded";
  manage: () => void;
  open: (anchor: HostAnchor) => void;
}
export const HostNavigationContext = createContext<HostPicker | EmbeddedPicker | null>(null);

export function useHostStatus(client: NanobotClient) {
  const [status, setStatus] = useState(client.status);
  useEffect(() => client.onStatus(setStatus), [client]);
  return status;
}

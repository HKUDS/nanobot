import { createContext } from "react";

import type { HostAnchor, EmbeddedHost } from "./host-bridge";
import type { HostConnectionState } from "./remote-context";

export interface HostPicker {
  kind: "shell";
  name: string;
  hostname: string;
  localName: string;
  localLabel?: string;
  currentId: string | null;
  profiles: ({ id: string; name: string; host: string } &
    ({ state: HostConnectionState; href?: never } | { href: string; state?: never }))[];
  recentIds: string[];
  pending: { id: string; name: string } | null;
  error: string;
  offline: boolean;
  offlineLabel?: string;
  select: (id: string | null) => void;
  manage?: () => void;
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
export const KeepHostTabContext = createContext<() => boolean>(() => false);

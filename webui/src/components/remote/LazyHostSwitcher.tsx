import { Suspense, useContext, useEffect, useState, type ComponentProps } from "react";

import { ConnectionBadge } from "@/components/ConnectionBadge";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { useClient } from "@/providers/ClientProvider";
import type { ConnectionStatus } from "@/lib/types";
import type { HostAnchor } from "./host-bridge";
import { HostNavigationContext, type HostPicker } from "./host-navigation";
import type { HostSwitcherView as HostSwitcherViewComponent } from "./HostSwitcherView";

const LazyHostSwitcherView = lazyWithPreload(() =>
  import("./HostSwitcherView").then(({ HostSwitcherView: component }) => ({ default: component })),
);
const LazyHostSwitcherMenuItemView = lazyWithPreload(() =>
  import("./HostSwitcherView").then(({ HostSwitcherMenuItemView: component }) => ({ default: component })),
);
const LazyHostSwitcherSheetView = lazyWithPreload(() =>
  import("./HostSwitcherView").then(({ HostSwitcherSheetView: component }) => ({ default: component })),
);
const LazyRemoteHostMenuView = lazyWithPreload(() =>
  import("./HostSwitcherView").then(({ RemoteHostMenu: component }) => ({ default: component })),
);

export function preloadHostSwitcherViews(): Promise<void[]> {
  return Promise.all([
    LazyHostSwitcherView.preload(),
    LazyHostSwitcherMenuItemView.preload(),
    LazyHostSwitcherSheetView.preload(),
    LazyRemoteHostMenuView.preload(),
  ]);
}

export function LazyHostSwitcher(props: Omit<ComponentProps<typeof HostSwitcherViewComponent>, "picker" | "status">) {
  const picker = useContext(HostNavigationContext);
  const { client } = useClient();
  const [status, setStatus] = useState<ConnectionStatus>(client.status);
  useEffect(() => client.onStatus(setStatus), [client]);
  if (!picker) return <ConnectionBadge status={status} className={props.className} />;
  return (
    <Suspense fallback={<ConnectionBadge status={status} className={props.className} />}>
      <LazyHostSwitcherView {...props} picker={picker} status={status} />
    </Suspense>
  );
}

export function LazyHostSwitcherMenuItem({ onOpenSheet }: { onOpenSheet: () => void }) {
  const picker = useContext(HostNavigationContext);
  if (!picker) return null;
  return (
    <Suspense fallback={null}>
      <LazyHostSwitcherMenuItemView picker={picker} onOpenSheet={onOpenSheet} />
    </Suspense>
  );
}

export function LazyHostSwitcherSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const picker = useContext(HostNavigationContext);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  if (!picker || picker.kind !== "shell" || !mounted) return null;
  return (
    <Suspense fallback={null}>
      <LazyHostSwitcherSheetView picker={picker} open={open} onOpenChange={onOpenChange} />
    </Suspense>
  );
}

export function LazyRemoteHostMenu({ picker, anchor, onClose }: {
  picker: HostPicker;
  anchor: HostAnchor | null;
  onClose: () => void;
}) {
  const [mounted, setMounted] = useState(Boolean(anchor));
  if (anchor && !mounted) setMounted(true);
  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <LazyRemoteHostMenuView picker={picker} anchor={anchor} onClose={onClose} />
    </Suspense>
  );
}

import { Suspense, useContext, useState, type ComponentProps, type ReactNode } from "react";
import { ConnectionBadge } from "@/components/ConnectionBadge";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { useClient } from "@/providers/ClientProvider";
import { HostNavigationContext, useHostStatus } from "./host-navigation";

type Views = typeof import("./HostSwitcherView");
function lazyView<K extends keyof Views>(name: K) {
  return lazyWithPreload<Views[K]>(() => import("./HostSwitcherView").then(views => ({ default: views[name] })));
}
const Switcher = lazyView("HostSwitcherView");
const MenuItem = lazyView("HostSwitcherMenuItemView");
const Sheet = lazyView("HostSwitcherSheetView");
const Menu = lazyView("RemoteHostMenu");

export function preloadHostSwitcherViews(): Promise<void[]> {
  return Promise.all([Switcher, MenuItem, Sheet, Menu].map(view => view.preload()));
}

export function LazyHostSwitcher(props: Omit<ComponentProps<typeof Switcher>, "picker" | "status">) {
  const picker = useContext(HostNavigationContext);
  const status = useHostStatus(useClient().client);
  const badge = <ConnectionBadge status={status} className={props.className} />;
  return picker ? <Suspense fallback={badge}><Switcher {...props} picker={picker} status={status} /></Suspense> : badge;
}

export function LazyHostSwitcherMenuItem(props: Omit<ComponentProps<typeof MenuItem>, "picker">) {
  const picker = useContext(HostNavigationContext);
  return picker && <Suspense fallback={null}><MenuItem picker={picker} {...props} /></Suspense>;
}

// Delay the import until the first open, then retain the view across exits.
function OnFirstOpen({ open, children }: { open: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return mounted && children ? <Suspense fallback={null}>{children}</Suspense> : null;
}

export function LazyHostSwitcherSheet(props: Omit<ComponentProps<typeof Sheet>, "picker">) {
  const picker = useContext(HostNavigationContext);
  return <OnFirstOpen open={props.open}>{picker?.kind === "shell" && <Sheet picker={picker} {...props} />}</OnFirstOpen>;
}

export function LazyRemoteHostMenu(props: ComponentProps<typeof Menu>) {
  return <OnFirstOpen open={!!props.anchor}><Menu {...props} /></OnFirstOpen>;
}

import { useContext, type ComponentProps } from "react";
import { useClient } from "@/providers/ClientProvider";
import { HostNavigationContext, useHostStatus } from "./host-navigation";
import { HostSwitcherView } from "./HostSwitcherView";

export { HostNavigationContext, type HostPicker } from "./host-navigation";
export { RemoteHostMenu } from "./HostSwitcherView";

export function HostSwitcher(props: Omit<ComponentProps<typeof HostSwitcherView>, "picker" | "status">) {
  const picker = useContext(HostNavigationContext);
  const status = useHostStatus(useClient().client);
  return <HostSwitcherView {...props} picker={picker} status={status} />;
}

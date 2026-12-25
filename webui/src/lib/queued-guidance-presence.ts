import { createContext, useContext, useSyncExternalStore } from "react";
import { QueuedGuidance } from "@/application/host/queued-guidance";

export { QueuedGuidance };
export const QueuedGuidanceContext = createContext(new QueuedGuidance());

export function useQueuedGuidanceChatIds() {
  const queue = useContext(QueuedGuidanceContext);
  return useSyncExternalStore(queue.subscribe, queue.getSnapshot);
}

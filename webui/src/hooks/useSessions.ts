import { useCallback, useSyncExternalStore } from "react";

import { useClient } from "@/providers/ClientProvider";

export function useSessions(includeArchived = false) {
  const { client: { sessionCatalog }, token } = useClient();
  const subscribe = useCallback((notify: () => void) => (
    sessionCatalog.subscribe(token, includeArchived, notify)
  ), [sessionCatalog, token, includeArchived]);
  const snapshot = useSyncExternalStore(subscribe, sessionCatalog.getSnapshot);
  const { refresh, createChat, forkChat, deleteChat, forgetOptimisticChats } = sessionCatalog;
  return { ...snapshot, refresh, createChat, forkChat, deleteChat, forgetOptimisticChats };
}

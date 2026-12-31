import { useEffect, useState } from "react";
import { Host } from "@/application/host/host";
import { RESTART_ROUTE_KEY, RESTART_STARTED_KEY, rememberRestartRoute } from "@/shell-route";

function beginRestart() {
  rememberRestartRoute();
  try {
    window.localStorage.setItem(RESTART_STARTED_KEY, String(Date.now()));
  } catch { /* Storage is optional. */ }
  return () => {
    try {
      window.localStorage.removeItem(RESTART_STARTED_KEY);
      window.localStorage.removeItem(RESTART_ROUTE_KEY);
    } catch { /* Storage is optional. */ }
  };
}

export function useLocalGateway(prefetchChat: () => void) {
  const [host] = useState(() => new Host(beginRestart));
  // Model changes must commit in the same batch as the settings editor's rename.
  const [state, setState] = useState(host.getSnapshot);
  useEffect(() => host.start(prefetchChat, setState), [host, prefetchChat]);
  const { bootstrapWithSecret, retryBootstrap, openAuth, changeModelName, logout, restartEngine } = host;
  return { state, bootstrapWithSecret, retryBootstrap, openAuth, changeModelName, logout, restartEngine };
}

import { useSyncExternalStore } from "react";

const media = () => typeof window !== "undefined" ? window.matchMedia?.("(max-width: 767px)") : undefined;

function subscribe(update: () => void) {
  const query = media();
  query?.addEventListener("change", update);
  return () => query?.removeEventListener("change", update);
}

export function useNarrowGoalViewport() {
  return useSyncExternalStore(subscribe, () => media()?.matches ?? false, () => false);
}

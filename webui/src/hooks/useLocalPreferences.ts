import { useSyncExternalStore } from "react";

import {
  LOCAL_PREFS_CHANGED_EVENT,
  LOCAL_PREFS_STORAGE_KEY,
  readLocalPreferences,
  type LocalPreferences,
} from "@/lib/local-preferences";

const STORAGE_READ_ERROR = Symbol("local-prefs-storage-read-error");
type RawStorageSnapshot = string | null | typeof STORAGE_READ_ERROR;

const listeners = new Set<() => void>();
let cachedRaw: RawStorageSnapshot | undefined;
let cachedSnapshot: LocalPreferences | null = null;
let snapshotFromEventOnly = false;

function samePreferences(a: LocalPreferences, b: LocalPreferences): boolean {
  return (
    a === b
    || (
      a.themeStyle === b.themeStyle
      && a.activityMode === b.activityMode
      && a.readingTextSize === b.readingTextSize
      && a.customReadingTextSize === b.customReadingTextSize
      && a.codeWrap === b.codeWrap
      && a.streamingTextMode === b.streamingTextMode
      && a.brandLogos === b.brandLogos
      && a.browserNotifications === b.browserNotifications
      && a.notificationReplyPreview === b.notificationReplyPreview
      && a.notificationSound === b.notificationSound
      && a.fileEditDisplayMode === b.fileEditDisplayMode
    )
  );
}

function safeReadRawLocalStorage(): RawStorageSnapshot {
  try {
    return window.localStorage.getItem(LOCAL_PREFS_STORAGE_KEY);
  } catch {
    return STORAGE_READ_ERROR;
  }
}

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function getSnapshot(): LocalPreferences {
  const raw = safeReadRawLocalStorage();
  if (raw === cachedRaw && cachedSnapshot !== null) {
    return cachedSnapshot;
  }
  const next = readLocalPreferences();
  cachedRaw = raw;
  snapshotFromEventOnly = false;
  if (cachedSnapshot !== null && samePreferences(cachedSnapshot, next)) {
    return cachedSnapshot;
  }
  cachedSnapshot = next;
  return cachedSnapshot;
}

function syncFromStorage(): void {
  const raw = safeReadRawLocalStorage();
  if (!snapshotFromEventOnly && raw === cachedRaw && cachedSnapshot !== null) {
    return;
  }
  const prev = cachedSnapshot;
  const next = readLocalPreferences();
  cachedRaw = raw;
  snapshotFromEventOnly = false;
  if (prev !== null && samePreferences(prev, next)) {
    return;
  }
  cachedSnapshot = next;
  notifyListeners();
}

function handleStorage(event: StorageEvent): void {
  if (event.key && event.key !== LOCAL_PREFS_STORAGE_KEY) {
    return;
  }
  syncFromStorage();
}

function handlePrefsChanged(event: Event): void {
  const detail = (event as CustomEvent<LocalPreferences | null | undefined>).detail ?? undefined;
  const prev = cachedSnapshot;
  const raw = safeReadRawLocalStorage();
  const next = detail ?? readLocalPreferences();
  const rawChanged = raw !== cachedRaw;
  cachedRaw = raw;
  if (prev !== null && samePreferences(prev, next)) {
    if (rawChanged) snapshotFromEventOnly = false;
    return;
  }
  snapshotFromEventOnly = detail !== undefined && !rawChanged;
  cachedSnapshot = next;
  notifyListeners();
}

function attachWindowListeners(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("storage", handleStorage);
  window.addEventListener("focus", syncFromStorage);
  window.addEventListener(LOCAL_PREFS_CHANGED_EVENT, handlePrefsChanged);
}

function detachWindowListeners(): void {
  if (typeof window === "undefined") return;
  window.removeEventListener("storage", handleStorage);
  window.removeEventListener("focus", syncFromStorage);
  window.removeEventListener(LOCAL_PREFS_CHANGED_EVENT, handlePrefsChanged);
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    attachWindowListeners();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      detachWindowListeners();
      if (snapshotFromEventOnly) {
        cachedRaw = undefined;
        snapshotFromEventOnly = false;
      }
    }
  };
}

export function useLocalPreferences(): LocalPreferences {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

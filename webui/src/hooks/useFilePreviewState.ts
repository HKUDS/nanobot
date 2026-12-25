import { useCallback, useState, useSyncExternalStore } from "react";
import { FilePreviewStore } from "@/application/pane/file-previews";

export { FilePreviewStore, type FilePreviewState, type PreviewTab } from "@/application/pane/file-previews";

export function useFilePreviewState(key: string | null, sharedStore?: FilePreviewStore) {
  const [localStore] = useState(() => new FilePreviewStore());
  const store = sharedStore ?? localStore;
  const snapshot = useCallback(() => store.get(key), [key, store]);
  const state = useSyncExternalStore(store.subscribe, snapshot, snapshot);
  const openFile = useCallback((path: string) => {
    if (key) store.open(key, path);
  }, [key, store]);
  const resolveFile = useCallback((path: string, canonicalPath: string) => {
    if (key) store.resolveFile(key, path, canonicalPath);
  }, [key, store]);
  const setWidth = useCallback((width: number) => {
    if (key) store.update(key, { width });
  }, [key, store]);
  const selectTab = useCallback((id: string) => {
    if (key) store.select(key, id);
  }, [key, store]);
  const closeTab = useCallback((id: string) => {
    if (key) store.closeTab(key, id);
  }, [key, store]);
  const close = useCallback(() => {
    if (key) store.close(key);
  }, [key, store]);
  return { store, state, openFile, resolveFile, selectTab, closeTab, close, setWidth };
}

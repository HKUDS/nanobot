export interface PreviewTab {
  id: string;
  value: string;
  canonicalPath?: string;
}

export interface FilePreviewState {
  tabs: PreviewTab[];
  activeId: string | null;
  width: number;
}

const EMPTY_PREVIEW: FilePreviewState = { tabs: [], activeId: null, width: 544 };

export class FilePreviewStore {
  private states = new Map<string, FilePreviewState>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get(key: string | null): FilePreviewState {
    return key ? this.states.get(key) ?? EMPTY_PREVIEW : EMPTY_PREVIEW;
  }

  update(key: string, patch: Partial<FilePreviewState>) {
    const previous = this.get(key);
    const next = { ...previous, ...patch };
    if (previous.tabs === next.tabs && previous.width === next.width && previous.activeId === next.activeId) return;
    this.states.set(key, next);
    this.listeners.forEach((listener) => listener());
  }

  open(key: string, value: string) {
    const previous = this.get(key);
    const id = `file:${value}`;
    const tabs = previous.tabs.some((tab) => tab.id === id)
      ? previous.tabs : [...previous.tabs, { id, value }];
    this.update(key, { tabs, activeId: id });
  }

  resolveFile(key: string, path: string, canonicalPath: string) {
    const previous = this.get(key);
    const id = `file:${path}`;
    const current = previous.tabs.find(tab => tab.id === id);
    if (!current || current.canonicalPath === canonicalPath) return;
    const existing = previous.tabs.find(tab => tab.id !== id && tab.canonicalPath === canonicalPath);
    const tabs = existing
      ? previous.tabs.filter(tab => tab.id !== id)
      : previous.tabs.map(tab => tab.id === id ? { ...tab, canonicalPath } : tab);
    this.update(key, { tabs,
      activeId: existing && previous.activeId === id ? existing.id : previous.activeId });
  }

  select(key: string, id: string) {
    if (this.get(key).tabs.some((tab) => tab.id === id)) this.update(key, { activeId: id });
  }

  closeTab(key: string, id: string) {
    const previous = this.get(key);
    const index = previous.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const tabs = previous.tabs.filter((tab) => tab.id !== id);
    const activeId = previous.activeId === id
      ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : previous.activeId;
    this.update(key, { tabs, activeId });
  }

  close(key: string) {
    this.update(key, { tabs: [], activeId: null });
  }

  delete(key: string) {
    if (this.states.delete(key)) this.listeners.forEach((listener) => listener());
  }

  clear() {
    this.states.clear();
    this.listeners.forEach((listener) => listener());
  }
}

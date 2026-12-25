import type { FilePreviewStore, FilePreviewState } from "./file-previews";

// A session can be opened by more than one view. Only the tab/width cache may
// outlive a view (when supplied by the workbench); never put the slot in it.
type Inspector = "context" | "subagent";
type Slot = Inspector | "files" | { key: string; closing: FilePreviewState };

export class Pane {
  private readonly listeners = new Set<() => void>();
  private readonly pendingTurns = new Map<string, string>();
  private state: {
    slot: Slot;
    subagentDismissToken: number;
    submitted: { chatId: string; turnId: string } | null;
  } = { slot: "files", subagentDismissToken: 0, submitted: null };

  constructor(
    private key: string | null,
    private multiple: boolean,
    private files: FilePreviewStore,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.state;

  private update(change: Partial<typeof this.state>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach(listener => listener());
  }

  visit(key: string | null, multiple: boolean, files: FilePreviewStore) {
    this.files = files;
    const switched = key !== this.key;
    if (!switched && multiple === this.multiple) return;
    this.key = key;
    this.multiple = multiple;
    // A docked context inspector follows navigation. A drawer or a task
    // selection belongs to the conversation that opened it.
    const { slot, submitted } = this.state;
    const reset = slot === "context" ? multiple || !key : switched;
    if ((reset && slot !== "files") || (switched && submitted)) {
      this.update({ slot: reset ? "files" : slot, submitted: switched ? null : submitted });
    }
  }

  openFile = (path: string) => {
    this.update({ slot: "files", subagentDismissToken: this.state.subagentDismissToken + 1 });
    if (this.key) this.files.open(this.key, path);
  };

  setInspector(kind: Inspector, open: boolean) {
    if (!open) {
      // A dismissal can arrive after a different surface has taken the slot.
      if (this.state.slot === kind) this.update({ slot: "files" });
      return;
    }
    this.update({ slot: kind, subagentDismissToken: this.state.subagentDismissToken + (kind === "context" ? 1 : 0) });
    if (this.key) this.files.close(this.key);
  }

  closeFile(id?: string) {
    if (!this.key || this.state.slot !== "files") return;
    const preview = this.files.get(this.key);
    if (!preview.activeId) return;
    if (id !== undefined && preview.tabs.length > 1) {
      this.files.closeTab(this.key, id);
      return;
    }
    // Forget the tabs immediately but retain this exact frame for the exit.
    const exit = { key: this.key, closing: preview };
    this.update({ slot: exit });
    this.files.close(this.key);
    return () => {
      if (this.state.slot === exit) this.update({ slot: "files" });
    };
  }

  recordSubmittedTurn = (chatId: string, turnId: string) => {
    this.pendingTurns.set(chatId, turnId);
    this.update({ submitted: { chatId, turnId } });
  };

  forgetPendingTurn = (chatId: string) => { this.pendingTurns.delete(chatId); };
  pendingTurn(chatId: string | null) { return chatId ? this.pendingTurns.get(chatId) : undefined; }
}

export function paneSidebar(
  { slot, subagentDismissToken }: ReturnType<Pane["getSnapshot"]>, key: string | null, files: FilePreviewState,
) {
  const closing = typeof slot === "object" && slot.key === key;
  const visible = closing ? slot.closing : files;
  const active = slot === "context" || slot === "subagent" ? undefined : visible.tabs.find(tab => tab.id === visible.activeId);
  return {
    active, tabs: visible.tabs, closing, subagentDismissToken,
    contextOpen: slot === "context",
    open: !!active || slot === "context" || slot === "subagent",
  };
}

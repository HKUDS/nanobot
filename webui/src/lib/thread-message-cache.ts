import type { ThreadTranscriptSnapshot } from "./thread-transcript";
import { MemoryLruCache } from "./memory-lru-cache";
import type { UIMessage } from "./types";

export type LoadedThreadMessages = readonly UIMessage[][];

export class ThreadMessageCache extends MemoryLruCache<ThreadTranscriptSnapshot> {
  private loaded = new Map<string, { groups: LoadedThreadMessages; answer?: UIMessage }>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private updating = false;

  constructor(
    isPinned: (key: string) => boolean,
    maxBytes = 32 * 1024 * 1024,
    maxEntries = 12,
  ) {
    super(maxBytes, maxEntries, (key) => !isPinned(key));
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly getRevision = (): number => this.revision;

  readLoadedMessages(key: string): LoadedThreadMessages {
    const mounted = this.loaded.get(key);
    if (mounted) {
      const { answer, groups } = mounted;
      if (!answer) return groups;
      const [rows, ...windows] = groups;
      mounted.groups = [[...rows.slice(0, -1), answer], ...windows];
      mounted.answer = undefined;
      return mounted.groups;
    }
    const saved = this.peek(key);
    return saved ? [saved.projection.messages] : [];
  }

  setLoadedMessages(key: string, messages: LoadedThreadMessages): void {
    this.loaded.set(key, { groups: messages });
    this.changed();
  }

  // Materialize a new search window only when search actually reads it.
  updateLoadedAnswer(key: string, answer: UIMessage) {
    const mounted = this.loaded.get(key);
    if (mounted?.groups[0]?.at(-1)?.id !== answer.id) return;
    mounted.answer = answer;
    this.changed();
  }

  deleteLoadedMessages(key: string): void {
    if (this.loaded.delete(key)) this.changed();
  }

  override set(key: string, value: ThreadTranscriptSnapshot): void {
    this.updating = true;
    try {
      super.set(key, value);
    } finally {
      this.updating = false;
      this.changed();
    }
  }

  override delete(key: string): void {
    const existed = this.peek(key) !== undefined;
    super.delete(key);
    if (existed) this.changed();
  }

  override clear(): void {
    super.clear();
    this.changed();
  }

  private changed(): void {
    if (this.updating) return;
    this.revision++;
    for (const listener of this.listeners) listener();
  }
}

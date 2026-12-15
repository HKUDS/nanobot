import {
  isActiveSubagentTask, isSubagentTask, mergeSubagentTasks,
  type ObservedSubagentTask, type SubagentTaskSnapshot,
} from "./subagent-tasks";

export interface SubagentTaskWindow {
  turnIds: string[];
  trackedIds: string[];
}

interface TaskHost {
  now: () => number;
  read(token: string, key: string, window: SubagentTaskWindow): Promise<{ tasks: SubagentTaskSnapshot[] }>;
  cancel(key: string, taskId: string): Promise<SubagentTaskSnapshot>;
  watch(key: string, live: boolean, refresh: () => void): () => void;
}

type Snapshot = Readonly<{ tasks: readonly ObservedSubagentTask[]; stoppingId: string | null }>;
const EMPTY: Snapshot = Object.freeze({ tasks: Object.freeze([]), stoppingId: null });
const MAX_IDLE_SESSIONS = 16;

interface View {
  token: string;
  live: boolean;
  turnIds: readonly string[] | null;
  listeners: Set<() => void>;
}

class Session {
  snapshot = EMPTY;
  readonly views = new Set<View>();
  live = false;
  private unwatch?: () => void;
  private covered: Set<string> | null = null;
  private scheduled = false;
  private request?: { followUp: boolean };
  private generation = 0;

  constructor(private readonly host: TaskHost, private readonly key: string) {}

  subscribe(view: View) {
    this.views.add(view);
    this.updateWatch();
    this.schedule();
  }

  unsubscribe(view: View) {
    this.views.delete(view);
    if (this.views.size) return this.updateWatch();
    this.unwatch?.();
    this.unwatch = undefined;
    // A returning pane must not wait for a stale read. Cancellation belongs to the session.
    this.request = undefined;
    this.covered = null;
  }

  private updateWatch() {
    const live = [...this.views].some(view => view.live);
    if (this.unwatch && live === this.live) return;
    this.unwatch?.();
    this.live = live;
    this.unwatch = this.host.watch(this.key, live, this.refresh);
  }

  private publish(tasks: Snapshot["tasks"], stoppingId = this.snapshot.stoppingId) {
    if (tasks === this.snapshot.tasks && stoppingId === this.snapshot.stoppingId) return;
    this.snapshot = Object.freeze({ tasks, stoppingId });
    for (const view of this.views) for (const notify of view.listeners) notify();
  }

  merge(incoming: SubagentTaskSnapshot[]) {
    this.publish(mergeSubagentTasks(this.snapshot.tasks, incoming, this.host.now));
  }

  reset() {
    this.generation++;
    this.request = undefined;
    this.publish(EMPTY.tasks, null);
    this.refresh();
  }

  async stop(taskId: string) {
    const task = this.snapshot.tasks.find(task => task.task_id === taskId);
    if (this.snapshot.stoppingId || (task?.state !== "queued" && task?.state !== "running")) return;
    const generation = this.generation;
    this.publish(this.snapshot.tasks, taskId);
    try {
      const result = await this.host.cancel(this.key, taskId);
      if (generation !== this.generation) return;
      this.publish(mergeSubagentTasks(this.snapshot.tasks, [result], this.host.now), null);
    } catch (error) {
      if (generation !== this.generation) return;
      this.publish(this.snapshot.tasks, null);
      throw error;
    }
  }

  private refresh = () => {
    // Invalidate off-screen pages too, but only read them if they become visible again.
    this.covered = null;
    this.schedule();
  };

  schedule() {
    if (this.request) {
      this.request.followUp = true;
      return;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    // Coalesce changes across panes and Strict Mode subscription replays.
    void Promise.resolve().then(() => {
      this.scheduled = false;
      void this.read();
    });
  }

  private async read() {
    const turns = new Set<string>();
    let token: string | undefined;
    for (const view of this.views) {
      if (!view.turnIds) continue;
      token = view.token;
      for (const id of view.turnIds) if (!this.covered?.has(id)) turns.add(id);
    }
    // Even an empty initial window needs the session's active tasks.
    if (!token || (this.covered && !turns.size)) return;
    const window = {
      turnIds: [...turns],
      trackedIds: this.snapshot.tasks.filter(isActiveSubagentTask).map(task => task.task_id),
    };
    const request = { followUp: false };
    this.request = request;
    const covered = this.covered ??= new Set();
    try {
      const payload = await this.host.read(token, this.key, window);
      if (this.request !== request) return;
      for (const id of turns) covered.add(id);
      this.merge(payload.tasks);
    } catch {
      // Keep the last snapshot. Failed pages remain eligible on the next refresh.
    } finally {
      if (this.request === request) {
        this.request = undefined;
        if (request.followUp) this.schedule();
      }
    }
  }
}

/** One owner per authenticated client. Views declare demand, not transcript subscriptions. */
export class ClientSubagentTasks {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly host: TaskHost) {}

  observe(key: string, task: unknown) {
    const session = this.sessions.get(key);
    if (session?.live && isSubagentTask(task)) session.merge([task]);
  }

  invalidate(key: string) {
    this.sessions.get(key)?.reset();
  }

  view(key: string | null, token: string, live: boolean) {
    let session: Session | undefined;
    const view: View = { token, live, turnIds: null, listeners: new Set() };
    return {
      getSnapshot: () => key ? this.sessions.get(key)?.snapshot ?? EMPTY : EMPTY,
      subscribe: (notify: () => void) => {
        if (!key) return () => {};
        view.listeners.add(notify);
        if (!session) {
          session = this.sessions.get(key) ?? new Session(this.host, key);
          this.sessions.delete(key);
          this.sessions.set(key, session);
          session.subscribe(view);
        }
        return () => {
          if (!view.listeners.delete(notify) || view.listeners.size) return;
          session?.unsubscribe(view);
          session = undefined;
          this.trim();
        };
      },
      setWindow: (turnIds: readonly string[] | null) => {
        const previous = view.turnIds;
        if (previous === turnIds || (previous && turnIds && previous.length === turnIds.length
          && previous.every((id, index) => id === turnIds[index]))) return;
        view.turnIds = turnIds;
        session?.schedule();
      },
      stop: async (taskId: string) => {
        try { await session?.stop(taskId); }
        finally { this.trim(); }
      },
    };
  }

  private trim() {
    if (this.sessions.size <= MAX_IDLE_SESSIONS) return;
    const idle = [...this.sessions].filter(([, session]) => !session.views.size && !session.snapshot.stoppingId);
    for (const [key] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_SESSIONS))) this.sessions.delete(key);
  }
}

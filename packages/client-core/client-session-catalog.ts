import { mergeSessionReadState, type SessionReadState } from "../client-events/read-state";
import { isChannelChatAlias, type ChatSummary, type WorkspaceScopePayload } from "./sessions";

type DeleteOptions = { confirmedAutomationIds?: string[] };
type DeleteResult = { deleted: boolean; blocked_by_automations?: boolean };
type Unsubscribe = () => void;

interface CatalogHost<Result extends DeleteResult> {
  read(token: string, includeArchived: boolean): Promise<ChatSummary[]>;
  watch(invalidate: () => void, observe: (chatId: string, state: SessionReadState) => void): Unsubscribe;
  schedule(refresh: () => void): Unsubscribe;
  save(rows: readonly ChatSummary[]): void;
  now(): string;
  create(scope?: WorkspaceScopePayload | null): Promise<string>;
  fork(source: string, beforeUserIndex: number, title?: string): Promise<string>;
  switchPreset(chatId: string, preset: string): Promise<string>;
  connected(): boolean;
  delete(key: string, options?: DeleteOptions): Promise<Result>;
  evict(key: string): void;
}

type Snapshot = Readonly<{
  sessions: readonly ChatSummary[];
  archivedKeys: readonly string[];
  archivesLoaded: boolean;
  loading: boolean;
  initialLoading: boolean;
  error: string | null;
}>;

type View = { token: string; includeArchived: boolean; notify: () => void };
type Read = { removed: Set<string>; observed: Map<string, SessionReadState>; pending: boolean; done: Promise<void> };

function sameFlatRecord(
  a: object | null | undefined,
  b: object | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  let leftCount = 0;
  for (const key in left) {
    if (left[key] === undefined) continue;
    leftCount += 1;
    if (!Object.is(left[key], right[key])) return false;
  }
  let rightCount = 0;
  for (const key in right) {
    if (right[key] === undefined) continue;
    rightCount += 1;
  }
  return leftCount === rightCount;
}

function sameWorkspaceScope(
  a: WorkspaceScopePayload | null | undefined,
  b: WorkspaceScopePayload | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.project_path === b.project_path
    && a.project_name === b.project_name
    && a.access_mode === b.access_mode
    && a.restrict_to_workspace === b.restrict_to_workspace
    && sameFlatRecord(a.sandbox_status, b.sandbox_status)
  );
}

function sameChatSummary(a: ChatSummary, b: ChatSummary): boolean {
  return (
    a.key === b.key
    && a.chatId === b.chatId
    && a.channel === b.channel
    && a.kind === b.kind
    && a.archived === b.archived
    && a.channelPlatformEnabled === b.channelPlatformEnabled
    && a.createdAt === b.createdAt
    && a.updatedAt === b.updatedAt
    && a.title === b.title
    && a.preview === b.preview
    && a.modelPreset === b.modelPreset
    && a.runStartedAt === b.runStartedAt
    && a.projectLocked === b.projectLocked
    && a.parentSessionKey === b.parentSessionKey
    && a.parentHandle === b.parentHandle
    && sameFlatRecord(a.handle, b.handle)
    && sameFlatRecord(a.modelOptions, b.modelOptions)
    && sameFlatRecord(a.readState, b.readState)
    && sameFlatRecord(a.recoveryState, b.recoveryState)
    && sameWorkspaceScope(a.workspaceScope, b.workspaceScope)
  );
}

function immutableRow(row: ChatSummary) {
  const copy = { ...row };
  if (row.readState) copy.readState = Object.freeze({ ...row.readState });
  if (row.handle) copy.handle = Object.freeze({ ...row.handle });
  if (row.modelOptions) copy.modelOptions = Object.freeze({ ...row.modelOptions });
  if (row.recoveryState) copy.recoveryState = Object.freeze({ ...row.recoveryState });
  if (row.workspaceScope) {
    const scope = { ...row.workspaceScope };
    if (scope.sandbox_status) scope.sandbox_status = Object.freeze({ ...scope.sandbox_status });
    copy.workspaceScope = Object.freeze(scope);
  }
  return Object.freeze(copy);
}

export class ClientSessionCatalog<Result extends DeleteResult> {
  private readonly views = new Set<View>();
  private readonly aliases = new Map<string, string>();
  private readonly optimistic = new Set<string>();
  private failedDraft?: { scope?: WorkspaceScopePayload | null; chatId: string };
  private unwatch?: Unsubscribe;
  private unschedule?: Unsubscribe;
  private request?: Read;
  private full = false;
  private loaded: boolean;
  private snapshot: Snapshot;

  constructor(private readonly host: CatalogHost<Result>, seed: ChatSummary[] = []) {
    this.loaded = seed.length > 0;
    this.snapshot = Object.freeze({
      ...this.index(seed.map(immutableRow)), archivesLoaded: false,
      loading: true, initialLoading: !this.loaded, error: null,
    });
  }

  getSnapshot = () => this.snapshot;

  sessionKeyForChat(chatId: string): string | null {
    return isChannelChatAlias(chatId) ? this.aliases.get(chatId) ?? null : `websocket:${chatId}`;
  }

  private index(rows: ChatSummary[]) {
    this.aliases.clear();
    const archivedKeys: string[] = [];
    for (const row of rows) {
      if (row.kind === "channel") this.aliases.set(row.chatId, row.key);
      if (row.archived) archivedKeys.push(row.key);
    }
    return { sessions: Object.freeze(rows), archivedKeys: Object.freeze(archivedKeys) };
  }

  private publish(changes: Partial<Snapshot>, rows?: ChatSummary[]) {
    const previous = this.snapshot;
    const changed = rows && (rows.length !== previous.sessions.length || rows.some((row, i) => row !== previous.sessions[i]));
    const next = { ...previous, ...changes, ...(changed ? this.index(rows) : {}) };
    if (!changed && next.loading === previous.loading && next.initialLoading === previous.initialLoading
      && next.archivesLoaded === previous.archivesLoaded && next.error === previous.error) return;
    this.snapshot = Object.freeze(next);
    if (changed && this.views.size) this.host.save(next.sessions);
    for (const view of this.views) view.notify();
  }

  subscribe(token: string, includeArchived: boolean, notify: () => void): Unsubscribe {
    const view = { token, includeArchived, notify };
    this.views.add(view);
    if (this.views.size === 1) this.unwatch = this.host.watch(this.invalidate, this.observeRead);
    this.updateDemand(this.views.size === 1);
    return () => {
      if (!this.views.delete(view)) return;
      if (this.views.size) return this.updateDemand(false);
      this.unwatch?.();
      this.unschedule?.();
      this.unschedule = undefined;
      this.request = undefined;
    };
  }

  private updateDemand(first: boolean) {
    const full = [...this.views].some(view => view.includeArchived);
    if (!first && full === this.full) return;
    // Separate active and archived reads can miss a session moved between the two requests.
    this.full = full;
    this.request = undefined;
    void this.refresh();
  }

  private observeRead = (chatId: string, incoming: SessionReadState) => {
    const index = this.snapshot.sessions.findIndex(row => row.chatId === chatId);
    const row = this.snapshot.sessions[index];
    const known = row?.readState ?? this.request?.observed.get(chatId);
    if (known && known.generation !== incoming.generation) {
      // An old ACK and a fresh reset are indistinguishable without a new snapshot.
      void this.refresh();
      return;
    }
    const readState = mergeSessionReadState(known, incoming);
    if (readState === known) return;
    this.request?.observed.set(chatId, readState);
    if (!row) return;
    const rows = this.snapshot.sessions.slice();
    rows[index] = immutableRow({ ...row, readState });
    this.publish({}, rows);
  };

  private invalidate = () => {
    this.unschedule ??= this.host.schedule(() => {
      this.unschedule = undefined;
      void this.refresh();
    });
  };

  refresh = (): Promise<void> => {
    if (!this.views.size) return Promise.resolve();
    if (this.request) {
      this.request.pending = true;
      return this.request.done;
    }
    const request: Read = { removed: new Set(), observed: new Map(), pending: false, done: Promise.resolve() };
    this.request = request;
    request.done = this.load(request);
    return request.done;
  };

  private async load(request: Read) {
    this.publish({ loading: true, initialLoading: !this.loaded });
    do {
      request.pending = false;
      request.removed.clear();
      request.observed.clear();
      const view = [...this.views].at(-1)!;
      try {
        const rows = await this.host.read(view.token, this.full);
        if (this.request !== request) return;
        const previous = new Map(this.snapshot.sessions.map(row => [row.key, row]));
        const next: ChatSummary[] = [];
        for (const row of rows) {
          const observed = request.observed.get(row.chatId);
          request.observed.delete(row.chatId);
          if (request.removed.has(row.key)) continue;
          this.optimistic.delete(row.key);
          const old = previous.get(row.key);
          if (observed && observed.generation !== row.readState?.generation) request.pending = true;
          const readState = row.readState && mergeSessionReadState(observed ?? old?.readState, row.readState);
          const merged = readState === row.readState ? row : { ...row, readState };
          next.push(old && sameChatSummary(old, merged) ? old : immutableRow(merged));
        }
        if (request.observed.size) request.pending = true;
        for (const row of this.snapshot.sessions) if (this.optimistic.has(row.key)) next.push(row);
        this.loaded = true;
        this.publish({ archivesLoaded: this.full, error: null, loading: request.pending, initialLoading: false }, next);
      } catch (error) {
        if (this.request !== request) return;
        this.publish({ error: (error as Error).message, loading: request.pending, initialLoading: request.pending && !this.loaded });
      }
    } while (this.request === request && request.pending);
    if (this.request === request) this.request = undefined;
  }

  private insert(chatId: string, fields: Pick<ChatSummary, "title" | "preview" | "workspaceScope" | "modelPreset" | "projectLocked">) {
    const key = `websocket:${chatId}`;
    const now = this.host.now();
    this.optimistic.add(key);
    const row = immutableRow({ key, chatId, channel: "websocket", createdAt: now, updatedAt: now, ...fields });
    this.publish({}, [row, ...this.snapshot.sessions.filter(session => session.key !== key)]);
    return chatId;
  }

  createChat = async (scope?: WorkspaceScopePayload | null, preset?: string | null, initialMessage = "") => {
    const draft = this.failedDraft;
    this.failedDraft = undefined;
    const chatId = preset && draft && draft.scope?.project_path === scope?.project_path
      && draft.scope?.access_mode === scope?.access_mode ? draft.chatId : await this.host.create(scope);
    const modelPreset = preset ? await this.host.switchPreset(chatId, preset).catch((error: unknown) => {
      if (this.host.connected()) this.failedDraft = { scope, chatId };
      throw error;
    }) : null;
    return this.insert(chatId, {
      title: "", preview: initialMessage.replace(/\s+/g, " ").trim().slice(0, 120),
      modelPreset, workspaceScope: scope ?? null, projectLocked: false,
    });
  };

  forkChat = async (source: string, beforeUserIndex: number, title?: string) => {
    const chatId = await this.host.fork(source, beforeUserIndex, title);
    return this.insert(chatId, { title: title ?? "", preview: "", workspaceScope: null });
  };

  private remove(keys: Set<string>) {
    for (const key of keys) this.request?.removed.add(key);
    this.publish({}, this.snapshot.sessions.filter(row => !keys.has(row.key)));
  }

  deleteChat = async (key: string, options?: DeleteOptions): Promise<Result> => {
    const optimistic = this.optimistic.has(key);
    const result = await this.host.delete(key, options);
    if (result.blocked_by_automations || (!result.deleted && !optimistic)) return result;
    this.optimistic.delete(key);
    this.host.evict(key);
    this.remove(new Set([key]));
    return result.deleted ? result : { ...result, deleted: true };
  };

  forgetOptimisticChats = (keys: string[]) => {
    const removed = new Set(keys.filter(key => this.optimistic.delete(key)));
    if (removed.size) this.remove(removed);
    return removed;
  };
}

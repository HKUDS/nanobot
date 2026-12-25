import { isChannelChatAlias } from "@/lib/session-identity";
import type { ChatSummary, WorkspaceScopePayload as Scope } from "@/lib/types";
import { normalizeWorkspaceScope, scopeWithAccessMode } from "@/lib/workspace";

// The catalog belongs to client-core. These are the host-local changes that can
// arrive between catalog snapshots. A pending edit is never an effective scope.
interface SessionOverlay {
  unread: Set<string>;
  overrides: Record<string, Scope>;
  edits: Record<string, { pending?: Scope; error?: string }>;
}

export function sessionOverlay(unread: Set<string>): SessionOverlay {
  return { unread, overrides: {}, edits: {} };
}

type Action =
  | { type: "catalog"; known: ReadonlySet<string> }
  | { type: "visible"; ids: ReadonlySet<string> }
  | { type: "thread"; id: string; unread: boolean }
  | { type: "created" | "ack"; id: string; scope: Scope }
  | { type: "requested"; id: string; scope: Scope }
  | { type: "rejected"; id: string; error: string }
  | { type: "disconnected"; error: string };

export function reduceSessionOverlay(state: SessionOverlay, action: Action): SessionOverlay {
  const { unread, overrides, edits } = state;
  if (action.type === "catalog") {
    const kept = new Set([...unread].filter(id => action.known.has(id)));
    const entries = Object.entries(overrides).filter(([id]) => action.known.has(id));
    const changed = entries.length !== Object.keys(overrides).length;
    if (!changed && kept.size === unread.size) return state;
    return { ...state, unread: kept.size === unread.size ? unread : kept,
      overrides: changed ? Object.fromEntries(entries) : overrides };
  }
  if (action.type === "visible" || action.type === "thread") {
    if (action.type === "thread" && unread.has(action.id) === action.unread) return state;
    if (action.type === "visible" && ![...action.ids].some(id => unread.has(id))) return state;
    const next = new Set(unread);
    if (action.type === "visible") action.ids.forEach(id => next.delete(id));
    else if (action.unread) next.add(action.id);
    else next.delete(action.id);
    return { ...state, unread: next };
  }
  if (action.type === "disconnected") {
    if (!Object.values(edits).some(edit => edit.pending)) return state;
    return { ...state, edits: Object.fromEntries(Object.entries(edits)
      .map(([id, edit]) => [id, edit.pending ? { error: action.error } : edit])) };
  }
  const { id } = action;
  if (action.type === "requested" || action.type === "rejected") {
    const edit = action.type === "requested" ? { pending: action.scope } : { error: action.error };
    return { ...state, edits: { ...edits, [id]: edit } };
  }
  const next = { ...state, overrides: { ...overrides, [id]: action.scope } };
  if (action.type === "ack" && edits[id]) {
    next.edits = { ...edits };
    delete next.edits[id];
  }
  return next;
}

export function activeScope(session: ChatSummary | null, temporary: boolean, overrides: SessionOverlay["overrides"],
  draft: Scope | null, fallback?: Scope): Scope | null {
  if (temporary) return fallback ? normalizeWorkspaceScope(scopeWithAccessMode(fallback, "restricted")) : null;
  if (session?.kind === "channel") return session.workspaceScope ?? null;
  return (session && overrides[session.chatId]) ?? session?.workspaceScope ?? draft ?? fallback ?? null;
}

export function scopeDestination(id: string | null, temporary: boolean, running: boolean) {
  if (!id) return "draft";
  if (isChannelChatAlias(id)) return null;
  if (temporary) return "temporary";
  return running ? null : "gateway";
}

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
  switch (action.type) {
    case "catalog": {
      const kept = new Set([...unread].filter(id => action.known.has(id)));
      const entries = Object.entries(overrides).filter(([id]) => action.known.has(id));
      const changed = entries.length !== Object.keys(overrides).length;
      if (!changed && kept.size === unread.size) return state;
      return { ...state, unread: kept.size === unread.size ? unread : kept,
        overrides: changed ? Object.fromEntries(entries) : overrides };
    }
    case "visible": {
      if (![...action.ids].some(id => unread.has(id))) return state;
      const next = new Set(unread);
      for (const id of action.ids) next.delete(id);
      return { ...state, unread: next };
    }
    case "thread": {
      if (unread.has(action.id) === action.unread) return state;
      const next = new Set(unread);
      if (action.unread) next.add(action.id); else next.delete(action.id);
      return { ...state, unread: next };
    }
    case "created":
    case "ack": {
      const next = { ...overrides, [action.id]: action.scope };
      if (action.type === "created" || !edits[action.id]) return { ...state, overrides: next };
      const remaining = { ...edits };
      delete remaining[action.id];
      return { ...state, overrides: next, edits: remaining };
    }
    case "requested":
      return { ...state, edits: { ...edits, [action.id]: { pending: action.scope } } };
    case "rejected":
      return { ...state, edits: { ...edits, [action.id]: { error: action.error } } };
    case "disconnected": {
      if (!Object.values(edits).some(edit => edit.pending)) return state;
      return { ...state, edits: Object.fromEntries(Object.entries(edits)
        .map(([id, edit]) => [id, edit.pending ? { error: action.error } : edit])) };
    }
  }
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

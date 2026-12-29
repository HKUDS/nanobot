import { MemoryLruCache } from "./memory-lru-cache";
import { parseWebuiThreadPayload } from "./api";
import type { ReloadCache } from "./reload-cache";
import type { ContextGraph, WebuiThreadPersistedPayload } from "./types";
function reloadPayload(body: WebuiThreadPersistedPayload): unknown {
  const table = <T extends object>(key: (v: T) => string) => {
    const values: T[] = [], ids = new Map<T, number>(), keys = new Map<string, number>();
    return { values, index(v: T): number {
      let idx = ids.get(v);
      if (idx !== undefined) return idx;
      const k = key(v);
      idx = keys.get(k);
      if (idx === undefined) { idx = values.length; values.push(v); keys.set(k, idx); }
      ids.set(v, idx);
      return idx;
    } };
  };
  const nodes = table<ContextGraph["nodes"][number]>(n => JSON.stringify([n.path, n.name, n.tokens, n.state]));
  const edges = table<ContextGraph["edges"][number]>(e => JSON.stringify([e.source, e.target]));
  const refs = new Map<ContextGraph, string>();
  const graphs: Record<string, { nodes: number[]; edges: number[] }> = {};
  const ref = (g: ContextGraph): string => {
    const known = refs.get(g);
    if (known !== undefined) return known;
    const key = String(refs.size);
    refs.set(g, key);
    graphs[key] = { nodes: g.nodes.map(nodes.index), edges: g.edges.map(edges.index) };
    return key;
  };
  const events = body.events.map(event => {
    if (event.event === "model_request" && event.context_graph) {
      const { context_graph, ...rest } = event;
      return { ...rest, context_graph_ref: ref(context_graph) };
    }
    if (event.event === "context_compaction" && (event.context_graph || event.context_snapshot)) {
      const { context_graph, context_snapshot, ...rest } = event;
      const snapshot = context_snapshot && (({ graph, ...f }) => ({ ...f, graph_ref: ref(graph) }))(context_snapshot);
      return {
        ...rest, ...(context_graph ? { context_graph_ref: ref(context_graph) } : {}),
        ...(snapshot ? { context_snapshot: snapshot } : {}),
      };
    }
    return event;
  });
  return refs.size
    ? { ...body, events, context_graphs: graphs, context_graph_nodes: nodes.values, context_graph_edges: edges.values }
    : body;
}
export class WebuiThreadCache extends MemoryLruCache<WebuiThreadPersistedPayload> {
  private readonly listeners = new Map<string, Set<(body: WebuiThreadPersistedPayload) => void>>();
  constructor(private readonly reload?: ReloadCache, maxBytes = 32 * 1024 * 1024, maxEntries = 12) {
    super(maxBytes, maxEntries);
  }
  private storedFor(key: string): { key: string; body?: unknown } | undefined {
    const stored = this.reload?.read("thread");
    return stored && typeof stored === "object" && "key" in stored && stored.key === key
      ? stored as { key: string; body?: unknown } : undefined;
  }
  override get(key: string): WebuiThreadPersistedPayload | undefined {
    const cached = super.get(key);
    if (cached) return cached;
    const stored = this.storedFor(key);
    if (!stored || !("body" in stored)) return undefined;
    try {
      this.set(key, parseWebuiThreadPayload(stored.body));
      return super.get(key);
    } catch { this.reload?.remove("thread"); return undefined; }
  }
  override set(key: string, body: WebuiThreadPersistedPayload): void {
    super.set(key, body);
    if (super.get(key)) this.reload?.write("thread", { key, body: reloadPayload(body) });
    for (const listener of this.listeners.get(key) ?? []) listener(body);
  }
  subscribe(key: string, listener: (body: WebuiThreadPersistedPayload) => void): () => void {
    const set = this.listeners.get(key) ?? new Set();
    set.add(listener);
    this.listeners.set(key, set);
    return () => { set.delete(listener); if (set.size === 0) this.listeners.delete(key); };
  }
  override delete(key: string): void {
    super.delete(key);
    if (this.storedFor(key)) this.reload?.remove("thread");
  }
  override clear(): void { super.clear(); this.reload?.remove("thread"); }
}

import type { ThreadProjectionEvent } from '#lib/types/events.js'
import type {
  PromptIndex,
  WebuiThreadPersistedPayload,
  WebuiThreadTraceDetailPayload,
} from '#lib/types/history.js'
import type { ContextGraph, ContextGraphNode } from '#lib/types/messages.js'
import { isRecord } from '#lib/utils/guard.js'

import { ApiError, type Http, withQuery } from './http.js'

export interface PageRequest {
  before?: string | null
  after?: string | null
  revision?: string
  limit?: number
  signal?: AbortSignal
}

type Edge = ContextGraph['edges'][number]

interface PackedPage extends WebuiThreadPersistedPayload {
  context_graphs?: Record<string, { nodes: number[]; edges: number[] }>
  context_graph_nodes?: ContextGraphNode[]
  context_graph_edges?: Edge[]
}

type PackedEvent = ThreadProjectionEvent & {
  context_graph_ref?: string
}

const PAGE_SIZE = 40

function pick<T>(items: readonly T[], indexes: readonly number[]): T[] {
  return indexes.flatMap((index) => items[index] ?? [])
}

/**
 * Graphs repeat almost whole from one request to the next, so the gateway
 * sends each node once. This puts them back together, sharing the nodes.
 */
function unpack(page: PackedPage): WebuiThreadPersistedPayload {
  const {
    context_graphs: packed = {},
    context_graph_nodes: nodes = [],
    context_graph_edges: edges = [],
    ...rest
  } = page
  const graphs = new Map(
    Object.entries(packed).map(([key, graph]) => [
      key,
      { nodes: pick(nodes, graph.nodes), edges: pick(edges, graph.edges) },
    ]),
  )
  const events = rest.events.map((event: PackedEvent) => {
    const graph = graphs.get(event.context_graph_ref ?? '')
    return graph ? { ...event, context_graph: graph } : event
  })
  return { ...rest, events }
}

function sessionPath(key: string, rest: string): string {
  return `/api/sessions/${encodeURIComponent(key)}/${rest}`
}

function isPage(value: unknown): value is PackedPage {
  return isRecord(value) && Array.isArray(value.events)
}

async function readPage(response: Response) {
  if (!response.ok) {
    throw new ApiError(response.status, `HTTP ${response.status}`)
  }
  const page: unknown = await response.json()
  if (!isPage(page)) throw new ApiError(502, 'Unexpected history')
  return unpack(page)
}

/**
 * One page of a topic. `undefined` means it has not changed since the given
 * revision, and `null` that nothing is stored for it yet.
 */
export async function fetchThread(
  http: Http,
  path: string,
  { before, after, revision, limit, signal }: PageRequest,
): Promise<WebuiThreadPersistedPayload | null | undefined> {
  const query = {
    limit: limit ?? PAGE_SIZE,
    before,
    after,
    include_model_requests: 1,
    context_graph_encoding: 'references-v1',
  }
  const response = await http.send(withQuery(path, query), {
    signal,
    headers: revision ? { 'If-None-Match': `"${revision}"` } : {},
  })
  if (response.status === 304) return undefined
  return response.status === 404 ? null : readPage(response)
}

export function threadPath(key: string): string {
  return sessionPath(key, 'webui-thread')
}

export function subagentPath(key: string, taskId: string): string {
  return sessionPath(
    key,
    `subagents/${encodeURIComponent(taskId)}/webui-thread`,
  )
}

export function fetchWithheld(
  http: Http,
  path: string,
  ref: string,
): Promise<WebuiThreadTraceDetailPayload> {
  return http.json(withQuery(`${path}/trace-detail`, { ref }))
}

export function fetchPrompts(
  http: Http,
  key: string,
  signal?: AbortSignal,
): Promise<PromptIndex> {
  return http.json(sessionPath(key, 'webui-thread/prompts'), { signal })
}

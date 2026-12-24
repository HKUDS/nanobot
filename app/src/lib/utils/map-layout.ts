import type { ContextGraph } from '#lib/types/messages.js'

export interface Place {
  x: number
  y: number
}

interface Body extends Place {
  dx: number
  dy: number
}

const ROUNDS = 260
/**
 * The angle that keeps any number of points evenly apart around a centre.
 */
const GOLDEN = Math.PI * (3 - Math.sqrt(5))

function seed(index: number): Body {
  const radius = 20 * Math.sqrt(index + 0.5)
  const angle = index * GOLDEN
  return {
    x: radius * Math.cos(angle),
    y: radius * Math.sin(angle),
    dx: 0,
    dy: 0,
  }
}

function pushApart(a: Body, b: Body) {
  const x = a.x - b.x || 0.01
  const y = a.y - b.y || 0.01
  const force = 190 / Math.max(30, x * x + y * y)
  a.dx += x * force
  a.dy += y * force
  b.dx -= x * force
  b.dy -= y * force
}

function pullTogether(a: Body, b: Body) {
  const x = b.x - a.x
  const y = b.y - a.y
  const far = Math.hypot(x, y) || 1
  const force = ((far - 58) / far) * 0.09
  a.dx += x * force
  a.dy += y * force
  b.dx -= x * force
  b.dy -= y * force
}

function settle(body: Body, heat: number) {
  // A weak pull inward keeps what is not linked from drifting off.
  const dx = body.dx - body.x * 0.02
  const dy = body.dy - body.y * 0.045
  const speed = Math.hypot(dx, dy) || 1
  const step = Math.min(speed, 14 * heat)
  body.x += (dx / speed) * step
  body.y += (dy / speed) * step
  body.dx = 0
  body.dy = 0
}

function advance(
  bodies: readonly Body[],
  links: readonly (readonly [Body, Body])[],
  heat: number,
) {
  for (const [index, a] of bodies.entries()) {
    for (const b of bodies.slice(index + 1)) pushApart(a, b)
  }
  for (const [a, b] of links) pullTogether(a, b)
  for (const body of bodies) settle(body, heat)
}

/**
 * Where each file goes on the map. The same files always land on the same
 * places, so nothing moves when looking through the requests of a topic.
 */
export function layOut({ nodes, edges }: ContextGraph): Map<string, Place> {
  const bodies = new Map(
    nodes.map(({ path }, index) => [path, seed(index)]),
  )
  const all = [...bodies.values()]
  const links = edges.flatMap(({ source, target }) => {
    const a = bodies.get(source)
    const b = bodies.get(target)
    return a && b ? [[a, b] as const] : []
  })
  for (let round = 0; round < ROUNDS; round += 1) {
    advance(all, links, 1 - round / ROUNDS)
  }
  return bodies
}

/**
 * Everything that was ever in sight, as one graph.
 */
export function mergeGraphs(graphs: readonly ContextGraph[]): ContextGraph {
  const nodes = new Map(
    graphs.flatMap((graph) => graph.nodes.map((node) => [node.path, node])),
  )
  const edges = new Map(
    graphs.flatMap((graph) =>
      graph.edges.map((edge) => [`${edge.source}\n${edge.target}`, edge]),
    ),
  )
  return { nodes: [...nodes.values()], edges: [...edges.values()] }
}

import type { ContextGraph, ContextGraphNode } from "@/lib/types";
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationNodeDatum } from "d3-force";
export interface GraphPosition { x: number; y: number }
export interface GraphParticle extends SimulationNodeDatum { path: string; radius: number; x: number; y: number }
const GRAPH_SCALE = 0.36;
const NODE_RADIUS = 60 * GRAPH_SCALE;
const CENTER_STRENGTH = (Math.pow(0.01, 1 - 0.52) - 0.01) / 0.99;
export function createGraphSimulation(graph: ContextGraph, previous: ReadonlyMap<string, GraphPosition>, width: number, height: number) {
  const simulation = forceSimulation<GraphParticle>()
    .alphaDecay(1 - Math.pow(0.001, 1 / 300)).velocityDecay(0.4)
    .force("x", forceX<GraphParticle>(width / 2).strength(CENTER_STRENGTH))
    .force("y", forceY<GraphParticle>(height / 2).strength(CENTER_STRENGTH))
    .force("link", forceLink<GraphParticle, { source: string; target: string }>().id(n => n.path).distance(250 * GRAPH_SCALE))
    .force("charge", forceManyBody<GraphParticle>().strength(-Math.pow(10, 3) * GRAPH_SCALE ** 2))
    .force("collision", forceCollide<GraphParticle>().radius(NODE_RADIUS).strength(0.5));
  updateGraphSimulation(simulation, graph, previous, width, height);
  return simulation;
}
export function updateGraphSimulation(simulation: ReturnType<typeof forceSimulation<GraphParticle>>, graph: ContextGraph,
  previous: ReadonlyMap<string, GraphPosition>, width: number, height: number) {
  const existing = new Map(simulation.nodes().map(n => [n.path, n]));
  const placed = new Map<string, GraphPosition>(existing);
  const area = NODE_RADIUS ** 2 * graph.nodes.filter(n => !existing.has(n.path)).length;
  const outerRadius = Math.max(0, ...[...existing.values()].map(n => Math.hypot(n.x - width / 2, n.y - height / 2)));
  const ringWidth = Math.sqrt(area / Math.PI + outerRadius ** 2) - outerRadius, spread = Math.sqrt(area);
  const adjacent = new Map<string, string[]>();
  const addAdj = (a: string, b: string) => { const list = adjacent.get(a) ?? []; list.push(b); adjacent.set(a, list); };
  for (const { source, target } of graph.edges) { addAdj(source, target); addAdj(target, source); }
  const nodes = graph.nodes.map((node): GraphParticle => {
    const retained = existing.get(node.path);
    if (retained) return retained;
    const neighbours = (adjacent.get(node.path) ?? []).map(p => placed.get(p)).filter((p): p is GraphPosition => !!p);
    let position = previous.get(node.path);
    if (!position && neighbours.length) {
      const avg = (k: "x" | "y") => neighbours.reduce((s, p) => s + p[k], 0) / neighbours.length + (Math.random() - 0.5) * spread;
      position = { x: avg("x"), y: avg("y") };
    }
    if (!position) {
      const angle = Math.random() * Math.PI * 2, radius = outerRadius + Math.sqrt(Math.random()) * ringWidth;
      position = { x: width / 2 + Math.cos(angle) * radius, y: height / 2 + Math.sin(angle) * radius };
    }
    placed.set(node.path, position);
    return { path: node.path, radius: NODE_RADIUS, ...position };
  });
  const link = simulation.force<ReturnType<typeof forceLink<GraphParticle, { source: string; target: string }>>>("link")!;
  link.links([]);
  simulation.nodes(nodes);
  link.links(graph.edges.map(edge => ({ ...edge })));
  simulation.force<ReturnType<typeof forceCollide<GraphParticle>>>("collision")!.radius(n => n.radius);
  simulation.force<ReturnType<typeof forceX<GraphParticle>>>("x")!.x(width / 2);
  simulation.force<ReturnType<typeof forceY<GraphParticle>>>("y")!.y(height / 2);
}
export function advanceGraphSimulation(simulation: ReturnType<typeof createGraphSimulation>, elapsedMs: number, budgetMs = 8) {
  const steps = Math.max(1, Math.floor(Math.min(elapsedMs, 100) * 240 / 1000)), deadline = performance.now() + budgetMs;
  for (let step = 0; step < steps; step++) {
    if (simulation.alpha() <= simulation.alphaMin() && simulation.alphaTarget() === 0) break;
    simulation.tick();
    if (performance.now() >= deadline) break;
  }
}
export function startGraphSettlement(simulation: ReturnType<typeof createGraphSimulation>) {
  simulation.stop().alpha(1).alphaTarget(0);
  let remaining = Math.ceil(Math.log(simulation.alphaMin()) / Math.log(1 - simulation.alphaDecay()));
  return (budgetMs = 4) => {
    const deadline = performance.now() + budgetMs;
    do { simulation.tick(); remaining--; } while (remaining > 0 && performance.now() < deadline);
    if (remaining > 0) return false;
    for (const node of simulation.nodes()) { node.vx = 0; node.vy = 0; }
    simulation.alpha(0);
    return true;
  };
}
export const nodeRadius = (node: ContextGraphNode): number =>
  node.state === "discovered" ? 3.5 : Math.max(4, Math.min(12.5, Math.sqrt(node.tokens) * 0.215));

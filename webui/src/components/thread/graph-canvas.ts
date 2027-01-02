import type { GraphPosition } from "@/lib/context-graph-layout";
import type { GraphPresentation } from "./graph-presentation";

type RGB = readonly [number, number, number];
interface CachedGraphLabel { text: string; width: number }
export interface GraphPalette { background: RGB; foreground: string; muted: RGB; font: string; labels: Map<string, CachedGraphLabel> }
interface GraphCamera { x: number; y: number; k: number }
const orange: RGB = [249, 115, 22];
const blend = (a: RGB, b: RGB, amount: number): RGB => [a[0] + (b[0] - a[0]) * amount, a[1] + (b[1] - a[1]) * amount, a[2] + (b[2] - a[2]) * amount];
const rgb = (value: RGB) => `rgb(${value.map(Math.round).join(" ")})`;
export function readGraphPalette(element: HTMLElement): GraphPalette {
  const style = getComputedStyle(element);
  const parse = (color: string): RGB => {
    const values = color.match(/[\d.]+/g)?.map(Number) ?? [];
    return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0];
  };
  return { background: parse(style.backgroundColor), muted: parse(style.color), foreground: getComputedStyle(element.parentElement!).color, font: `12px ${style.fontFamily}`, labels: new Map() };
}

const MAX_GRAPH_LABEL_WIDTH = 128;
const LABEL_PAD_X = 6;
const LABEL_HALF_HEIGHT = 9;
const LABEL_OFFSET_Y = 24;

export function fitGraphLabel(name: string, measure: (text: string) => number): string {
  if (measure(name) <= MAX_GRAPH_LABEL_WIDTH) return name;
  const characters = Array.from(name);
  let start = 0, end = characters.length;
  while (start < end) {
    const middle = Math.ceil((start + end) / 2);
    if (measure(`${characters.slice(0, middle).join("")}…`) <= MAX_GRAPH_LABEL_WIDTH) start = middle;
    else end = middle - 1;
  }
  return `${characters.slice(0, start).join("")}…`;
}

function resolveGraphLabel(context: CanvasRenderingContext2D, palette: GraphPalette, name: string): CachedGraphLabel {
  let entry = palette.labels.get(name);
  if (entry === undefined) {
    const text = fitGraphLabel(name, (candidate) => context.measureText(candidate).width);
    entry = { text, width: context.measureText(text).width };
    palette.labels.set(name, entry);
  }
  return entry;
}

export function paintGraph(context: CanvasRenderingContext2D, frame: GraphPresentation, positions: ReadonlyMap<string, GraphPosition>,
  view: GraphCamera, palette: GraphPalette, highlighted: string | null, focused: string | null,
  width: number, height: number, pixelRatio: number, discovered: ReadonlySet<string>) {
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  context.clearRect(0, 0, width, height);
  const groups = new Map<string, { opacity: number; dashed: boolean; edges: GraphPresentation["edges"] }>();
  for (const edge of frame.edges) {
    const opacity = edge.presence * edge.emphasis * 0.7;
    const dashed = discovered.has(edge.target);
    const key = `${opacity}:${dashed}`;
    let group = groups.get(key);
    if (!group) { group = { opacity, dashed, edges: [] }; groups.set(key, group); }
    group.edges.push(edge);
  }
  context.strokeStyle = "#f97316";
  context.lineWidth = 1;
  for (const group of groups.values()) {
    context.globalAlpha = group.opacity;
    context.setLineDash(group.dashed ? [3, 5] : []);
    context.beginPath();
    for (const edge of group.edges) {
      const a = positions.get(edge.source), b = positions.get(edge.target);
      if (!a || !b) continue;
      context.moveTo(a.x * view.k + view.x, a.y * view.k + view.y);
      context.lineTo(b.x * view.k + view.x, b.y * view.k + view.y);
    }
    context.stroke();
  }
  context.setLineDash([]);

  const candidates: Array<{
    node: GraphPresentation["nodes"][number];
    x: number;
    y: number;
    alpha: number;
    priority: number;
    primary: boolean;
    intro: boolean;
  }> = [];

  for (const node of frame.nodes) {
    const point = positions.get(node.path);
    if (!point) continue;
    const x = point.x * view.k + view.x, y = point.y * view.k + view.y;
    const alpha = node.presence * node.emphasis;
    const color = blend(palette.muted, orange, node.focus);
    context.globalAlpha = alpha;
    context.strokeStyle = rgb(color);
    context.fillStyle = rgb(blend(palette.background, color, node.loaded));
    context.beginPath(); context.arc(x, y, node.radius - 0.5, 0, Math.PI * 2); context.fill(); context.stroke();
    if (node.path === focused) {
      context.strokeStyle = palette.foreground;
      context.lineWidth = 2;
      context.beginPath(); context.roundRect(x - 22, y - 22, 44, 44, 4); context.stroke();
      context.lineWidth = 1;
    }
    if (alpha <= 0.05 || x < -80 || x > width + 80 || y < -40 || y > height + 40) continue;
    const primary = node.path === highlighted || node.path === focused;
    const intro = node.labelRemaining > 0;
    const priority = primary ? 0 : intro ? 1 : node.state === "loaded" ? 2 : 3;
    candidates.push({ node, x, y, alpha, priority, primary, intro });
  }

  candidates.sort((a, b) => (
    a.priority - b.priority
    || b.node.tokens - a.node.tokens
    || b.node.radius - a.node.radius
  ));

  context.font = palette.font;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.lineJoin = "round";
  const halo = rgb(palette.background);
  const zoomBoost = Math.max(0, Math.min(1, (view.k - 1) / 2));
  const maxRestingLabels = view.k <= 1 ? 24 : Math.min(80, Math.round(24 * view.k * view.k));
  const placed: Array<{ left: number; right: number; top: number; bottom: number }> = [];
  let restingCount = 0;

  for (const candidate of candidates) {
    const { node, x, y, alpha, primary, intro } = candidate;
    if (!primary && !intro && restingCount >= maxRestingLabels) break;
    const entry = resolveGraphLabel(context, palette, node.name);
    const labelY = y + LABEL_OFFSET_Y;
    const halfWidth = entry.width / 2 + LABEL_PAD_X;
    const box = {
      left: x - halfWidth,
      right: x + halfWidth,
      top: labelY - LABEL_HALF_HEIGHT,
      bottom: labelY + LABEL_HALF_HEIGHT,
    };
    if (!primary && placed.some((other) => !(
      box.right < other.left || box.left > other.right || box.bottom < other.top || box.top > other.bottom
    ))) {
      continue;
    }
    const restingOpacity = node.state === "loaded" ? 0.84 : 0.62;
    const introBoost = intro ? Math.min(1, node.labelRemaining / 600) : 0;
    const labelOpacity = primary ? 1 : restingOpacity + (1 - restingOpacity) * Math.max(introBoost, zoomBoost);
    context.globalAlpha = alpha * labelOpacity;
    context.strokeStyle = halo;
    context.lineWidth = 3;
    if (typeof context.strokeText === "function") {
      context.strokeText(entry.text, x, labelY);
    }
    context.fillStyle = palette.foreground;
    context.fillText(entry.text, x, labelY);
    placed.push(box);
    if (!primary && !intro) restingCount++;
  }

  context.lineWidth = 1;
  context.globalAlpha = 1;
}

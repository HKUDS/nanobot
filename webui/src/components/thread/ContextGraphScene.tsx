import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import { Maximize2, Minimize2, Minus, Plus, RotateCcw, X } from "@/icons";
import { useTranslation } from "react-i18next";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { moveOption } from "@/components/ui/form-control";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { hasKeyboardFocusIntent } from "@/lib/focus-modality";
import { formatCompactTokenCount } from "@/lib/format";
import { createGraphSimulation, updateGraphSimulation, advanceGraphSimulation, startGraphSettlement, type GraphParticle, type GraphPosition } from "@/lib/context-graph-layout";
import type { ContextGraph } from "@/lib/types";
import { createGraphPresentation } from "./graph-presentation";
import { paintGraph, readGraphPalette, type GraphPalette } from "./graph-canvas";

const surface = "context-inspector-surface liquid-glass-modal select-none rounded-[20px]";
const CONTROL_BATCH = 64;
const control = "flex items-center justify-center rounded-full text-muted-foreground transition-[background-color,transform] duration-150 hover:bg-muted motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const cornerControl = `${control} absolute top-2 z-10 size-9 bg-background/90`;
const zoomControl = `${control} touch-target size-8 hover:text-foreground`;

function pinchSpan(pointers: Map<number, GraphPosition>) {
  const [a, b] = pointers.values();
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)) };
}

function GraphControls({ children, activeIndex, label }: { children: React.ReactElement[]; activeIndex: number; label: string }) {
  const [limit, setLimit] = useState(CONTROL_BATCH);
  const visible = Math.min(children.length, Math.max(limit, activeIndex + 1));
  const next = Math.max(CONTROL_BATCH, Math.min(children.length, visible + CONTROL_BATCH));
  useEffect(() => {
    if (visible >= children.length) return;
    const frame = requestAnimationFrame(() => setLimit(next));
    return () => cancelAnimationFrame(frame);
  }, [visible, next, children.length]);
  return <div role="group" aria-label={label} className="sr-only" aria-busy={visible < children.length}>{children.slice(0, visible)}</div>;
}

// Camera, physics and gestures share a single frame clock, independent of React renders.
class Scene {
  readonly presentation = createGraphPresentation();
  readonly positions = new Map<string, GraphPosition>();
  readonly pointers = new Map<number, GraphPosition>();
  particles = new Map<string, GraphParticle>();
  simulation?: ReturnType<typeof createGraphSimulation>;
  settlement?: ReturnType<typeof startGraphSettlement>;
  palette?: GraphPalette;
  painted?: ContextGraph;
  focused: string | null = null;
  drag?: GraphPosition & { id: number; path: string; moved: boolean };
  pan?: GraphPosition & { id: number };
  pinch?: ReturnType<typeof pinchSpan>;
  view = { x: 0, y: 0, k: 1 };
  interacted = false;
  fittedSize = "";
  layoutKey = "";
  pruning = false;
  geometry = true;
  visible = true;
  frame = 0;
  previous = 0;
  draw!: FrameRequestCallback;
  constructor(public epoch?: string) {}

  schedule = () => {
    if (!this.frame && this.visible && !document.hidden) this.frame = requestAnimationFrame(time => this.draw(time));
  };
  visibility = () => {
    this.previous = 0;
    if (this.visible && !document.hidden) return this.schedule();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  };
  prune(retained = new Set<string>()) {
    for (const node of this.presentation.frame.nodes) retained.add(node.path);
    for (const path of this.positions.keys()) if (!retained.has(path)) this.positions.delete(path);
  }
  // Keep the point under the anchor fixed, even as a pinch midpoint moves.
  zoom(factor: number, x: number, y: number, toX = x, toY = y) {
    const old = this.view;
    const k = Math.max(0.25, Math.min(4, old.k * factor));
    this.view = { k, x: toX - (x - old.x) * k / old.k, y: toY - (y - old.y) * k / old.k };
    this.schedule();
  }
}

function onCanvas({ target, currentTarget }: React.MouseEvent, includeButtons = false) {
  return target instanceof Node && currentTarget.contains(target) && (includeButtons || !(target instanceof Element && target.closest("button")));
}

export const ContextGraphScene = memo(function ContextGraphScene({ graph, epoch, expanded, onExpand, onClose, onOpenFile, onReady, sidebar = false }: {
  graph: ContextGraph; epoch?: string; expanded: boolean; onExpand?: () => void; onClose?: () => void; onOpenFile?: (path: string) => void; onReady?: (graph: ContextGraph) => void; sidebar?: boolean;
}) {
  const { t } = useTranslation();
  const container = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const paletteProbe = useRef<HTMLSpanElement>(null);
  const selectedButton = useRef<HTMLButtonElement | null>(null);
  const nodeButtons = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusPath = useRef<string | null>(null);
  const openFileButton = useRef<HTMLButtonElement>(null);
  const zoomInButton = useRef<HTMLButtonElement>(null);
  const [scene] = useState(() => new Scene(epoch));
  const { presentation, positions, pointers, schedule } = scene;
  const [frame, setFrame] = useState(presentation.frame);
  const [size, setSize] = useState({ width: 550, height: 300 });
  const [active, setActive] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [rovingPath, setRovingPath] = useState<string | null>(null);
  const currentNodes = useMemo(() => new Map(graph.nodes.map(node => [node.path, node])), [graph]);
  const rovingIndex = useMemo(() => {
    if (!graph.nodes.length) return -1;
    const preferred = active ?? rovingPath;
    const index = preferred ? graph.nodes.findIndex(node => node.path === preferred) : -1;
    return index >= 0 ? index : 0;
  }, [graph.nodes, active, rovingPath]);
  const discovered = useMemo(() => new Set(graph.nodes.filter(node => node.state === "discovered").map(node => node.path)), [graph]);
  const selected = active ? currentNodes.get(active) : undefined;
  const retain = (path: string | null) => path && currentNodes.has(path) ? path : null;
  const highlighted = retain(active ?? hovered);
  const reducedMotion = !!useReducedMotion();
  const toggle = (path: string) => setActive(current => current === path ? null : path);
  const zoom = (factor: number, x = size.width / 2, y = size.height / 2) => {
    scene.interacted = true;
    scene.zoom(factor, x, y);
    setActive(null);
  };
  const resetView = () => {
    scene.interacted = false;
    setActive(null);
    const points = [...scene.particles.values()];
    if (!points.length) scene.view = { k: 1, x: 0, y: 0 };
    else {
      const xs = points.map(p => p.x), ys = points.map(p => p.y);
      const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
      const k = Math.max(0.01, Math.min(1, (size.width - 140) / Math.max(1, right - left), (size.height - 110) / Math.max(1, bottom - top)));
      scene.view = { k, x: size.width / 2 - (left + right) / 2 * k, y: (size.height + 22) / 2 - (top + bottom) / 2 * k };
    }
    schedule();
  };
  scene.draw = time => {
    scene.frame = 0;
    if (!scene.visible || document.hidden) return;
    const elapsed = scene.previous ? time - scene.previous : 1000 / 60;
    scene.previous = time;
    const sim = scene.simulation;
    if (scene.settlement) {
      if (!scene.settlement()) return schedule();
      scene.settlement = undefined;
      scene.geometry = true;
    }
    const running = !!sim && (sim.alpha() > sim.alphaMin() || sim.alphaTarget() > 0);
    if (running && !reducedMotion) advanceGraphSimulation(sim, elapsed);
    const change = presentation.advance(elapsed, reducedMotion);
    if (change.removed) {
      setFrame(presentation.frame);
      if (scene.pruning) scene.prune();
    }
    if (!change.moving) scene.pruning = false;
    if (sim && (scene.geometry || (running && !reducedMotion))) for (const { path, x, y } of sim.nodes()) {
      const point = positions.get(path);
      if (point) { point.x = x; point.y = y; }
      else positions.set(path, { x, y });
    }
    const bitmap = canvas.current;
    const context = bitmap?.getContext("2d");
    if (bitmap && context && scene.palette) {
      const ratio = running || change.moving
        ? Math.min(window.devicePixelRatio || 1, 1.5, Math.sqrt(1_000_000 / (size.width * size.height)))
        : window.devicePixelRatio || 1;
      const width = Math.round(size.width * ratio), height = Math.round(size.height * ratio);
      if (bitmap.width !== width || bitmap.height !== height) { bitmap.width = width; bitmap.height = height; }
      paintGraph(context, presentation.frame, positions, scene.view, scene.palette, highlighted,
        hasKeyboardFocusIntent(bitmap.ownerDocument) ? scene.focused : null, size.width, size.height, ratio, discovered);
      if (scene.painted !== graph) { scene.painted = graph; onReady?.(graph); }
    }
    scene.geometry = false;
    if (change.moving || (running && !reducedMotion)) schedule();
    else scene.previous = 0;
  };
  useEffect(() => {
    if (scene.epoch === epoch) return;
    scene.epoch = epoch;
    scene.pruning = true;
    scene.palette?.labels.clear();
    scene.prune(new Set(currentNodes.keys()));
  }, [epoch, currentNodes, scene]);
  useEffect(() => {
    const element = container.current!;
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => setSize({ width, height }));
    observer.observe(element);
    const controller = new AbortController();
    const { signal } = controller;
    const intersection = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      // Drawer entry can batch offscreen and onscreen records in one observer callback.
      scene.visible = entries[entries.length - 1].isIntersecting;
      scene.visibility();
    });
    intersection?.observe(element);
    element.addEventListener("wheel", event => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      zoom(Math.exp(-event.deltaY * 0.002), event.clientX - rect.left, event.clientY - rect.top);
    }, { signal, passive: false });
    document.addEventListener("visibilitychange", scene.visibility, { signal });
    window.addEventListener("resize", schedule, { signal });
    return () => {
      controller.abort();
      observer.disconnect();
      intersection?.disconnect();
      cancelAnimationFrame(scene.frame);
      scene.frame = 0;
      scene.simulation?.stop();
    };
  }, [scene, schedule]);
  useEffect(() => {
    const { width, height } = size;
    if (scene.simulation) updateGraphSimulation(scene.simulation, graph, positions, width, height);
    else scene.simulation = createGraphSimulation(graph, positions, width, height);
    const sim = scene.simulation.stop();
    scene.particles = new Map(sim.nodes().map(node => [node.path, node]));
    const key = JSON.stringify([graph.nodes.map(node => node.path), graph.edges, size]);
    const changed = scene.layoutKey !== key;
    scene.layoutKey = key;
    scene.settlement = reducedMotion && (changed || sim.alpha() > sim.alphaMin()) ? startGraphSettlement(sim) : undefined;
    if (!reducedMotion && changed) sim.alpha(Math.max(sim.alpha(), 0.3));
    scene.geometry = true;
    if (!scene.interacted && graph.nodes.length && scene.fittedSize !== `${width}:${height}`) {
      const diameter = Math.max(1, Math.sqrt(graph.nodes.length * (60 * 0.36) ** 2 / Math.PI) * 6);
      const k = Math.max(0.01, Math.min(1, (width - 100) / diameter, (height - 80) / diameter));
      scene.view = { k, x: width / 2 * (1 - k), y: height / 2 * (1 - k) };
      scene.fittedSize = `${width}:${height}`;
    }
    schedule();
  }, [graph, size, reducedMotion, scene, positions, schedule]);
  useEffect(() => {
    setActive(retain);
    setHovered(retain);
  }, [currentNodes]);
  useEffect(() => {
    setFrame(presentation.update(graph, highlighted));
    schedule();
  }, [graph, highlighted, presentation, schedule]);
  useLayoutEffect(() => { scene.geometry = true; schedule(); }, [frame, scene, schedule]);
  useLayoutEffect(() => {
    const update = (records?: MutationRecord[]) => {
      if (!records || records.some(record => record.attributeName !== "data-focus-modality")) scene.palette = readGraphPalette(paletteProbe.current!);
      else if (!scene.focused) return;
      schedule();
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-focus-modality"] });
    return () => observer.disconnect();
  }, [scene, schedule]);
  const anchor = useRef({ getBoundingClientRect: () => new DOMRect() });
  anchor.current.getBoundingClientRect = () => {
    const rect = container.current?.getBoundingClientRect(), point = active ? positions.get(active) : undefined;
    if (!rect || !point) return new DOMRect();
    // Keyboard navigation can reach nodes outside the panned canvas.
    const { x, y, k } = scene.view;
    const cx = Math.max(0, Math.min(rect.width, point.x * k + x));
    const cy = Math.max(0, Math.min(rect.height, point.y * k + y));
    return new DOMRect(rect.left + cx - 22, rect.top + cy - 22, 44, 44);
  };
  const endDrag = (cancelled: boolean) => {
    const drag = scene.drag;
    if (!drag) return;
    const particle = scene.particles.get(drag.path);
    if (particle) {
      particle.x = particle.fx ?? particle.x;
      particle.y = particle.fy ?? particle.y;
      particle.fx = particle.fy = null;
      scene.geometry = true;
    }
    scene.simulation?.alphaTarget(0);
    if (!cancelled && !drag.moved) toggle(drag.path);
    scene.drag = undefined;
    schedule();
  };
  const nodeAt = (event: React.MouseEvent, radius: number) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    const view = scene.view;
    let closest: string | null = null;
    let distance = Infinity;
    for (let index = presentation.frame.nodes.length - 1; index >= 0; index--) {
      const node = presentation.frame.nodes[index], point = positions.get(node.path);
      if (!point || !currentNodes.has(node.path)) continue;
      const d = Math.hypot(point.x * view.k + view.x - x, point.y * view.k + view.y - y);
      if (d <= Math.max(radius, node.radius) && d < distance) { closest = node.path; distance = d; }
    }
    return closest;
  };
  const focusNode = (path: string | null) => {
    scene.focused = path;
    setHovered(path);
    schedule();
  };
  useLayoutEffect(() => {
    const target = pendingFocusPath.current;
    if (!target) return;
    const button = nodeButtons.current.get(target);
    if (!button) return;
    pendingFocusPath.current = null;
    button.focus();
  }, [rovingIndex, graph.nodes]);
  const controls = useMemo(() => <GraphControls activeIndex={rovingIndex} label={t("thread.composer.context.panelTitle")}>
    {graph.nodes.map((node, index) => {
      const { path, name, state, tokens } = node;
      const location = path && path !== name
        ? path.endsWith(`/${name}`) || path.endsWith(`\\${name}`) ? path : `${name}, ${path}`
        : name;
      const status = t(state === "loaded" ? "thread.composer.context.loaded" : "thread.composer.context.unloaded");
      const tokenLabel = state === "loaded"
        ? t("thread.composer.context.estimatedNodeTokens", { value: formatCompactTokenCount(tokens) })
        : null;
      const ariaLabel = [location, status, tokenLabel].filter(Boolean).join(", ");
      return <button key={path} type="button" data-context-node={path} aria-label={ariaLabel}
        tabIndex={index === rovingIndex ? 0 : -1}
        aria-expanded={active === path} aria-haspopup="dialog"
        ref={element => {
          if (element) nodeButtons.current.set(path, element);
          else nodeButtons.current.delete(path);
          if (active === path) selectedButton.current = element;
        }}
        onFocus={() => { setRovingPath(path); focusNode(path); }} onBlur={() => focusNode(null)} onClick={() => toggle(path)}
        onKeyDown={event => {
          if (event.key === "Tab" && !event.shiftKey && active === path && openFileButton.current) {
            event.preventDefault();
            openFileButton.current.focus();
            return;
          }
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          const next = moveOption(event, index, graph.nodes.length, "radio");
          if (next === undefined || next === index) return;
          const nextPath = graph.nodes[next].path;
          setRovingPath(nextPath);
          setActive(null);
          const target = nodeButtons.current.get(nextPath);
          if (target) target.focus();
          else pendingFocusPath.current = nextPath;
        }}>{name}</button>;
    })}
  </GraphControls>, [graph.nodes, active, rovingIndex, scene, t]);
  const releasePointer = ({ pointerId, type }: React.PointerEvent) => {
    pointers.delete(pointerId);
    if (pointers.size < 2) scene.pinch = undefined;
    if (scene.drag?.id === pointerId) endDrag(type !== "pointerup");
    if (scene.pan?.id === pointerId) scene.pan = undefined;
  };
  return <div ref={container} className={cn(surface, "relative isolate overflow-clip touch-none cursor-grab active:cursor-grabbing", sidebar ? "min-h-0 flex-1" : expanded ? "h-[min(82dvh,900px)]" : "h-[300px]")}
    onKeyDown={e => {
      if (e.key !== "Escape" || !selected || e.defaultPrevented) return;
      // The first Escape can arrive before the popover registers its dismiss handler.
      e.preventDefault();
      setActive(null);
      selectedButton.current?.focus();
    }}
    onPointerDown={e => {
      if (!onCanvas(e) || (e.pointerType !== "touch" && (e.button !== 0 || !e.isPrimary))) return;
      // A compatibility mouse event after touch can move focus and dismiss the popover.
      e.preventDefault();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      scene.interacted = true;
      const start = { id: e.pointerId, x: e.clientX, y: e.clientY };
      if (e.pointerType === "touch") {
        pointers.set(start.id, start);
        if (pointers.size > 2) return;
        if (pointers.size === 2) {
          endDrag(true);
          scene.pan = undefined;
          setActive(null);
          scene.pinch = pinchSpan(pointers);
          return;
        }
      }
      const path = nodeAt(e, e.pointerType === "mouse" ? 12 : 22);
      scene.pan = path ? undefined : start;
      if (path) scene.drag = { ...start, path, moved: false };
      else setActive(null);
    }}
    onPointerMove={e => {
      if (!onCanvas(e, true)) return;
      const { pointerId: id, clientX: x, clientY: y } = e;
      if (pointers.has(id)) {
        pointers.set(id, { x, y });
        const previous = scene.pinch;
        if (previous) {
          const next = scene.pinch = pinchSpan(pointers);
          const { left, top } = e.currentTarget.getBoundingClientRect();
          return scene.zoom(next.distance / previous.distance, previous.x - left, previous.y - top, next.x - left, next.y - top);
        }
      }
      const { drag, pan, view } = scene;
      if (drag && drag.id === id) {
        const dx = x - drag.x, dy = y - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 5) return;
        Object.assign(drag, { moved: true, x, y });
        setActive(null);
        setHovered(drag.path);
        const particle = scene.particles.get(drag.path);
        if (!particle) return;
        particle.fx = (particle.fx ?? particle.x) + dx / view.k;
        particle.fy = (particle.fy ?? particle.y) + dy / view.k;
        if (reducedMotion) { particle.x = particle.fx; particle.y = particle.fy; scene.geometry = true; }
        else scene.simulation?.alphaTarget(0.25);
        schedule();
      } else if (pan?.id === id) {
        scene.view = { ...view, x: view.x + x - pan.x, y: view.y + y - pan.y };
        scene.pan = { id, x, y };
        schedule();
      } else if (e.pointerType === "mouse") setHovered(nodeAt(e, 12));
    }}
    onPointerLeave={() => { if (!scene.drag) setHovered(null); }}
    onPointerUp={releasePointer} onPointerCancel={releasePointer} onLostPointerCapture={releasePointer}
    onDoubleClick={e => {
      if (onCanvas(e) && scene.particles.size && !nodeAt(e, 22)) resetView();
    }}>
    <span ref={paletteProbe} aria-hidden className="invisible absolute bg-background text-muted-foreground" />
    {onClose && <button type="button" onClick={onClose} aria-label={t("common.close")} className={cn(cornerControl, "left-2")}>
      <X size={15} />
    </button>}
    {onExpand && <button type="button" onClick={onExpand} aria-label={t(expanded ? "thread.composer.context.collapse" : "thread.composer.context.expand")}
      className={cn(cornerControl, "right-2")}>
      <BlurMorph contentKey={expanded ? "min" : "max"} variant="icon">
        {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      </BlurMorph>
    </button>}
    {!graph.nodes.length && !frame.nodes.length && <p className="absolute inset-0 flex items-center justify-center px-6 text-center text-xs text-muted-foreground">{t("thread.composer.context.noFiles")}</p>}
    <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 size-full" />
    {controls}
    {graph.nodes.length > 0 && (
      <ul
        aria-label={t("thread.composer.context.legendLabel", { defaultValue: "Context graph legend" })}
        className="pointer-events-none absolute bottom-2 left-2 z-10 flex max-w-[calc(100%-8.5rem)] [@media(pointer:coarse)]:max-w-[calc(100%-10.25rem)] flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl bg-background/90 px-2.5 py-1 text-[11px] leading-4 text-muted-foreground shadow-sm ring-1 ring-border/50"
      >
        <li className="flex items-center gap-1.5">
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground" />
          <span>{t("thread.composer.context.loaded")}</span>
        </li>
        <li className="flex items-center gap-1.5">
          <span aria-hidden className="size-2 shrink-0 rounded-full border-[1.5px] border-muted-foreground bg-background" />
          <span>{t("thread.composer.context.unloaded")}</span>
        </li>
        <li className="flex items-center gap-1.5">
          <span aria-hidden className="w-3 shrink-0 border-t-[1.5px] border-orange-500" />
          <span>{t("thread.composer.context.legendLoadedEdge", { defaultValue: "Loaded link" })}</span>
        </li>
        <li className="flex items-center gap-1.5">
          <span aria-hidden className="w-3 shrink-0 border-t-[1.5px] border-dashed border-orange-500" />
          <span>{t("thread.composer.context.legendPendingEdge", { defaultValue: "Unloaded link" })}</span>
        </li>
      </ul>
    )}
    {graph.nodes.length > 0 && (
      <div className="absolute bottom-2 right-2 z-10 flex items-center gap-0.5 rounded-full bg-background/90 p-0.5 shadow-sm ring-1 ring-border/50">
        <button ref={zoomInButton} type="button" className={zoomControl} onClick={() => zoom(1.5)} aria-label={t("lightbox.zoomIn")}>
          <Plus size={14} aria-hidden />
        </button>
        <button type="button" className={zoomControl} onClick={() => zoom(1 / 1.5)} aria-label={t("lightbox.zoomOut")}>
          <Minus size={14} aria-hidden />
        </button>
        <button type="button" className={zoomControl} onClick={resetView} aria-label={t("thread.composer.context.resetZoom")}>
          <RotateCcw size={13} aria-hidden />
        </button>
      </div>
    )}
    <Popover open={!!selected} onOpenChange={open => { if (!open) setActive(null); }}>
      <PopoverAnchor virtualRef={anchor} />
      {selected && <PopoverContent updatePositionStrategy="always" side="bottom" sideOffset={12} collisionPadding={12} onOpenAutoFocus={e => e.preventDefault()}
        onEscapeKeyDown={() => selectedButton.current?.focus()}
        onCloseAutoFocus={e => e.preventDefault()} onInteractOutside={e => { if (e.target instanceof Element && container.current?.contains(e.target) && e.target.closest("[data-context-node],canvas")) e.preventDefault(); }} className="flex w-auto max-w-[min(22rem,calc(100vw-2rem))] select-none flex-col gap-1.5 rounded-xl px-3 py-2.5 font-sans text-ui-label">
        <div className="select-text break-all font-mono text-xs leading-snug text-foreground">{selected.path}</div>
        <div className="flex items-center gap-4">
          <span className="text-muted-foreground">{t(selected.state === "loaded" ? "thread.composer.context.loaded" : "thread.composer.context.unloaded")}</span>
          {selected.state === "loaded" && <span className="tabular-nums text-muted-foreground">{t("thread.composer.context.estimatedNodeTokens", { value: formatCompactTokenCount(selected.tokens) })}</span>}
          {onOpenFile && <button ref={openFileButton} type="button"
            className="min-h-8 font-sans text-ui-label text-orange-600 dark:text-orange-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onKeyDown={event => {
              if (event.key !== "Tab") return;
              const next = event.shiftKey ? selectedButton.current : zoomInButton.current;
              if (!event.shiftKey && !(next instanceof HTMLElement)) return;
              event.preventDefault();
              if (!event.shiftKey) setActive(null);
              if (next instanceof HTMLElement) next.focus();
            }}
            onClick={() => onOpenFile(selected.path)}>{t("thread.composer.context.openFile")}</button>}
        </div>
      </PopoverContent>}
    </Popover>
  </div>;
});

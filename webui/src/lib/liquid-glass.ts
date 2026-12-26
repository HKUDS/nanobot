import { useLayoutEffect, useRef, type RefObject } from "react";

interface LiquidGlassOptions {
  rim?: "along" | "diagonal";
  refract?: boolean;
  enabled?: boolean;
}

type Shape = ReturnType<typeof shapeOf>;
interface Edge {
  distance: number;
  x: number;
  y: number;
}

type Colour = readonly [number, number, number, number];
type Lens = { node: SVGElement; refs: number; shape: Shape };

const SVG_NS = "http://www.w3.org/2000/svg";
const RIM_WIDTH = 1.22;
const EDGE_WIDTH = 0.5;
const GLOW = 0.31;
const GLOW_FALL = 2.1;
const GLOW_REACH = 7;
const PAST = 3;
const BETWEEN = 2;
const VAST_AREA = 80_000;
const SETTLE_MS = 120;
const MAX_CACHE_ENTRIES = 128;
const SEAM_EPS = 1e-9;
const TRANSPARENCY_QUERY = "(prefers-reduced-transparency: reduce), (prefers-contrast: more)";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const nearHalfInteger = (value: number) => Math.abs(value - Math.floor(value) - 0.5) < SEAM_EPS;

// Build packed pixels in native byte order, just like the ImageData views below.
const greyPixels = new Uint32Array(256);
const whitePixels = new Uint32Array(256);
const greyBytes = new Uint8Array(greyPixels.buffer);
const whiteBytes = new Uint8Array(whitePixels.buffer);
for (let i = 0; i < 256; i++) {
  greyBytes.set([i, i, i, 255], i * 4);
  whiteBytes.set([255, 255, 255, i], i * 4);
}

let svgDefs: SVGDefsElement | undefined;
let nextFilterId = 0;
let paletteCtx: CanvasRenderingContext2D | null | undefined;

const rimCache = new Map<string, string>();
const lensFilterCache = new Map<string, Lens>();

const BEZEL_SAMPLES = (() => {
  const samples = new Float32Array(128);
  for (let i = 0; i < samples.length; i++) {
    const t = Math.max(0.004, i / (samples.length - 1));
    const surface = (1 - (1 - t) ** 4) ** 0.25;
    const incident = Math.atan((1 - t) ** 3 / surface ** 3);
    const refracted = Math.asin(Math.sin(incident) / 1.5);
    samples[i] = Math.tan(incident - refracted) * (0.6 + surface);
  }
  const max = Math.max(...samples);
  return samples.map(sample => sample / max);
})();

function sampleBezel(t: number): number {
  const pos = clamp(t, 0, 1) * (BEZEL_SAMPLES.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, BEZEL_SAMPLES.length - 1);
  const a = BEZEL_SAMPLES[lo]!;
  return a + (BEZEL_SAMPLES[hi]! - a) * (pos - lo);
}

// A cache slot and each attached element own one reference. Eviction doesn't
// invalidate a filter still used by an element.
function releaseLens(lens: Lens | null) {
  if (lens && --lens.refs === 0) lens.node.remove();
}

function cached<T>(map: Map<string, T>, key: string, create: () => T | null, evict?: (value: T) => void) {
  const value = map.get(key) ?? create();
  if (value == null) return null;
  map.delete(key);
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value!;
    evict?.(map.get(oldest)!);
    map.delete(oldest);
  }
  map.set(key, value);
  return value;
}

function createSvg<K extends keyof SVGElementTagNameMap>(name: K, attrs: Record<string, string | number>) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

function ensureDefs(): SVGDefsElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  if (svgDefs?.isConnected) return svgDefs;
  lensFilterCache.forEach(releaseLens);
  lensFilterCache.clear();
  const root = createSvg("svg", { width: 0, height: 0, "aria-hidden": "true" });
  root.style.cssText = "position:absolute;width:0;height:0;pointer-events:none;overflow:hidden";
  svgDefs = createSvg("defs", {});
  root.append(svgDefs);
  document.body.append(root);
  return svgDefs;
}

export function supportsBackdropRefraction(): boolean {
  return typeof navigator !== "undefined" && /Chrom(?:e|ium)\//.test(navigator.userAgent);
}

function transparencyMedia() {
  return typeof window !== "undefined" ? window.matchMedia?.(TRANSPARENCY_QUERY) : undefined;
}

function getCanvas2d(width: number, height: number) {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    return {
      ctx,
      image: () => ctx.createImageData(width, height),
      encode(image: ImageData) {
        ctx.putImageData(image, 0, 0);
        return canvas.toDataURL();
      },
    };
  } catch {
    return null;
  }
}

function parseColour(ctx: CanvasRenderingContext2D, colour: string): Colour {
  ctx.fillStyle = "#0000";
  ctx.fillStyle = colour;
  const value = String(ctx.fillStyle);
  if (value.startsWith("#")) {
    const channel = (i: number) => parseInt(value.slice(i, i + 2), 16) || 0;
    return [channel(1), channel(3), channel(5), 1];
  }
  const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
  return [r, g, b, a];
}

function cornerSquareness(style: CSSStyleDeclaration): number {
  const shape = style.getPropertyValue("corner-top-left-shape").trim();
  if (shape === "squircle") return 2;
  if (shape === "square") return Infinity;
  const k = /^superellipse\(\s*(.+?)\s*\)$/.exec(shape)?.[1];
  // All named shapes at or below round use the circular approximation.
  if (!k) return 1;
  if (k.endsWith("infinity")) return k.startsWith("-") ? -Infinity : Infinity;
  const value = parseFloat(k);
  return Number.isFinite(value) ? value : 1;
}

function shapeOf(width: number, height: number, style: CSSStyleDeclaration) {
  const k = cornerSquareness(style);
  const rawRadius = parseFloat(style.borderTopLeftRadius) || 0;
  const radius = k >= 10 ? 0 : clamp(Math.round(rawRadius), 0, Math.min(width, height) / 2);
  const exponent = k > 1 && radius > 0 ? 2 ** k : 2;
  return { width, height, radius, exponent };
}

function edgeOf(x: number, y: number, shape: Shape, out: Edge, radius = shape.radius) {
  const { width, height, exponent } = shape;
  const qx = Math.abs(x) - width / 2 + radius;
  const qy = Math.abs(y) - height / 2 + radius;
  if (qx <= 0 || qy <= 0) {
    out.distance = Math.max(qx, qy) - radius;
    out.x = qx > qy ? 1 : 0;
    out.y = 1 - out.x;
  } else if (exponent === 2) {
    const length = Math.hypot(qx, qy);
    out.distance = length - radius;
    out.x = qx / length;
    out.y = qy / length;
  } else {
    const most = Math.max(qx, qy);
    const across = qx / most;
    const down = qy / most;
    const level = most * (across ** exponent + down ** exponent) ** (1 / exponent);
    const nx = across ** (exponent - 1);
    const ny = down ** (exponent - 1);
    const length = Math.hypot(nx, ny);
    const slope = length / (level / most) ** (exponent - 1);
    const depth = radius - level;
    const eased = depth > 0 ? slope + ((1 - slope) * depth) / radius : slope;
    out.distance = -Math.min(radius, depth / eased);
    out.x = nx / length;
    out.y = ny / length;
  }
}

const coordinate = (index: number, count: number, size: number) => ((index + 0.5) / count) * size - size / 2;
const packed = ({ data }: ImageData) => new Uint32Array(data.buffer, data.byteOffset, data.length / 4);

function paintDiagonalRim(shape: Shape, shine: number, edge: Colour, density: number, image: ImageData) {
  const { width: columns, height: rows, data } = image;
  const pixels = packed(image);
  const halfWidth = shape.width / 2;
  const halfHeight = shape.height / 2;
  const corner = shape.radius;
  const half = 0.5 / density;
  const band = 2 * RIM_WIDTH + 2 / density;
  const at: Edge = { distance: 0, x: 0, y: 0 };

  for (let row = 0; row < Math.ceil(rows / 2); row++) {
    const y = coordinate(row, rows, shape.height);
    const down = halfHeight - Math.abs(y);
    const inner = down > band ? halfWidth - Math.max(band, down < corner ? corner : 0) : 0;
    const from = inner > 0 ? Math.ceil(((halfWidth - inner) / shape.width) * columns) : columns;
    const to = columns - from;

    for (let col = 0; col < columns; col++) {
      if (col === from && to > from) col = to;
      const x = coordinate(col, columns, shape.width);
      edgeOf(x, y, shape, at);
      const depth = -at.distance;
      if (depth < -half || depth > 2 * RIM_WIDTH) continue;

      const nx = Math.sign(x) * at.x;
      const ny = Math.sign(y) * at.y;
      const facing = Math.abs(nx + ny);
      const along = Math.max(0, depth) / (RIM_WIDTH * Math.sqrt(Math.max(1, facing)));
      const cover = clamp((depth + half) * density, 0, 1);
      const lined = clamp((Math.min(EDGE_WIDTH, depth + half) - Math.max(0, depth - half)) * density, 0, 1);
      const light = along < 1 ? shine * Math.min(1, facing) ** 1.5 * (1 - along ** 1.5) * cover : 0;
      const line = edge[3] * lined * (1 - light);
      const alpha = light + line;
      if (alpha <= 0) continue;

      const pixel = row * columns + col;
      const idx = pixel * 4;
      for (let channel = 0; channel < 3; channel++) {
        data[idx + channel] = Math.round((255 * light + edge[channel]! * line) / alpha);
      }
      data[idx + 3] = Math.round(255 * alpha);
      pixels[pixels.length - 1 - pixel] = pixels[pixel]!;
    }
  }
}

// Both along-rim light and lens displacement vary in two dimensions only at
// corners. Fill straight runs from one sample and mirror the corner quadrants.
// A painter returns false at rounding or geometry seams: sample the other
// three coordinates independently there, using the original pixel centres.
function paintSymmetricBorder(
  shape: Shape,
  image: ImageData,
  band: number,
  vertical: Uint32Array,
  horizontal: Uint32Array | null,
  paint: (x: number, y: number, pixel: number, dx: number, dy: number) => boolean,
) {
  const { width: cols, height: rows } = image;
  const { width, height, radius } = shape;
  const bound = Math.max(radius, band) + SEAM_EPS;
  const span = Math.min(Math.ceil(cols / 2), Math.ceil(bound / width * cols));
  const rowLimit = horizontal ? bound : band;
  const fillRun = (offset: number, y: number) => {
    const start = offset + span;
    paint(0, y, start, 0, 0);
    vertical.fill(vertical[start]!, start, offset + cols - span);
  };
  for (let row = 0; row < Math.ceil(rows / 2); row++) {
    const opposite = rows - 1 - row;
    const y = coordinate(row, rows, height);
    const mirrorY = coordinate(opposite, rows, height);
    const top = row * cols;
    const bottom = opposite * cols;
    if (height / 2 - Math.max(Math.abs(y), Math.abs(mirrorY)) > rowLimit) {
      // The remaining side strips are identical, with neutral Y displacement.
      if (!horizontal) break;
      const side = Math.min(span, Math.ceil((band + SEAM_EPS) / width * cols));
      for (let col = 0; col < side; col++) {
        const right = cols - 1 - col;
        paint(coordinate(col, cols, width), y, top + col, 0, 0);
        paint(coordinate(right, cols, width), y, top + right, 0, 0);
      }
      for (let offset = top + cols; offset <= bottom; offset += cols) {
        horizontal.copyWithin(offset, top, top + side);
        horizontal.copyWithin(offset + cols - side, top + cols - side, top + cols);
      }
      break;
    }
    if (2 * span < cols) {
      fillRun(top, y);
      if (top !== bottom) fillRun(bottom, mirrorY);
    }
    for (let col = 0; col < span; col++) {
      const right = cols - 1 - col;
      const x = coordinate(col, cols, width);
      if (paint(x, y, top + col, right - col, bottom - top)) continue;
      const mirrorX = coordinate(right, cols, width);
      if (right !== col) paint(mirrorX, y, top + right, 0, 0);
      if (top === bottom) continue;
      paint(x, mirrorY, bottom + col, 0, 0);
      if (right !== col) paint(mirrorX, mirrorY, bottom + right, 0, 0);
    }
  }
}

function paintAlongRim(shape: Shape, shine: number, density: number, image: ImageData) {
  if (!shine) return;
  const pixels = packed(image);
  const half = 0.5 / density;
  const at: Edge = { distance: 0, x: 0, y: 0 };
  const band = GLOW_REACH + 2 / density;
  paintSymmetricBorder(shape, image, band, pixels, null, (x, y, i, dx, dy) => {
    const down = shape.height / 2 - Math.abs(y);
    if (down > band) return false;
    edgeOf(x, y, shape, at);
    const depth = -at.distance;
    if (depth < -half - SEAM_EPS || depth > GLOW_REACH + SEAM_EPS) return true;
    const across = shape.width / 2 - Math.abs(x);
    const seam = Math.abs(across - down) < SEAM_EPS
      || Math.abs(across - shape.radius) < SEAM_EPS || Math.abs(down - shape.radius) < SEAM_EPS
      || Math.abs(down - band) < SEAM_EPS || depth <= -half + SEAM_EPS || depth >= GLOW_REACH - SEAM_EPS;
    if (depth < -half || depth > GLOW_REACH || at.y <= 0) return !seam;
    const inside = Math.max(0, depth);
    const along = inside / RIM_WIDTH;
    const line = along < 1 ? 1 - along ** 1.5 : 0;
    const glow = GLOW * Math.exp(-inside / GLOW_FALL) * (1 - inside / GLOW_REACH);
    const alpha = shine * at.y ** 3 * Math.max(line, glow) * clamp((depth + half) * density, 0, 1);
    if (alpha <= 0) return false;
    const raw = 255 * alpha;
    const px = whitePixels[clamp(Math.round(raw), 0, 255)]!;
    pixels[i] = px;
    if (seam || raw <= SEAM_EPS || nearHalfInteger(raw)) return false;
    pixels[i + dx] = px;
    pixels[i + dy] = px;
    pixels[i + dx + dy] = px;
    return true;
  });
}

function paintBezelDisplacement(shape: Shape, depth: number, acrossImage: ImageData, downImage: ImageData) {
  const across = packed(acrossImage);
  const down = packed(downImage);
  const neutral = greyPixels[128]!;
  across.fill(neutral);
  down.fill(neutral);
  const round = Math.max(shape.radius, depth);
  const at: Edge = { distance: 0, x: 0, y: 0 };
  const grey = (raw: number) => greyPixels[clamp(Math.round(raw), 0, 255)]!;
  paintSymmetricBorder(shape, acrossImage, depth, down, across, (x, y, i, dx, dy) => {
    edgeOf(x, y, shape, at);
    const dist = -at.distance;
    if (dist <= 0 || dist >= depth) return dist < -SEAM_EPS || dist > depth + SEAM_EPS;
    if (round !== shape.radius) edgeOf(x, y, shape, at, round);
    const amount = sampleBezel(dist / depth);
    const u = Math.sign(x) * at.x * amount;
    const v = Math.sign(y) * at.y * amount;
    const rawX = (0.5 - 0.5 * u) * 255;
    const rawY = (0.5 - 0.5 * v) * 255;
    across[i] = grey(rawX);
    down[i] = grey(rawY);
    if (!dx && !dy) return true;
    const left = shape.width / 2 - Math.abs(x);
    const top = shape.height / 2 - Math.abs(y);
    if (dist <= SEAM_EPS || dist >= depth - SEAM_EPS
      || Math.abs(left - round) < SEAM_EPS || Math.abs(top - round) < SEAM_EPS
      || Math.abs(left - shape.radius) < SEAM_EPS || Math.abs(top - shape.radius) < SEAM_EPS
      || (at.x > 0 && nearHalfInteger(rawX)) || (at.y > 0 && nearHalfInteger(rawY))) return false;
    // Round the opposite displacement separately: Math.round breaks ties toward +Infinity.
    across[i + dx] = grey((0.5 + 0.5 * u) * 255);
    across[i + dy] = across[i]!;
    across[i + dx + dy] = across[i + dx]!;
    down[i + dx] = down[i]!;
    down[i + dy] = grey((0.5 + 0.5 * v) * 255);
    down[i + dy + dx] = down[i + dy]!;
    return true;
  });
}

function getRimPicture(shape: Shape, shine: number, edge: Colour | null, density: number) {
  const key = [shape.width, shape.height, shape.radius, shape.exponent.toFixed(3), shine.toFixed(3), edge?.join(",") ?? "along", density].join("|");
  return cached(rimCache, key, () => {
    const columns = Math.max(1, Math.round(shape.width * density));
    const rows = Math.max(1, Math.round(shape.height * density));
    const surface = getCanvas2d(columns, rows);
    if (!surface) return null;
    const image = surface.image();
    if (edge) paintDiagonalRim(shape, shine, edge, density, image);
    else paintAlongRim(shape, shine, density, image);
    return surface.encode(image);
  });
}

function getSlicedRim(shape: Shape, shine: number, edge: Colour | null, density: number) {
  const span = 2 * (shape.radius + (edge ? PAST : GLOW_REACH)) + BETWEEN;
  const width = Math.min(shape.width, span);
  const height = Math.min(shape.height, span);
  const picture = getRimPicture({ ...shape, width, height }, shine, edge, density);
  if (!picture || (width === shape.width && height === shape.height)) return picture;

  const sliceAxis = (size: number, tiled: number) => {
    const stretched = tiled < size;
    const end = stretched ? (tiled - BETWEEN) / 2 : size / 2;
    const pieces = [
      [0, end, 0, end],
      [size - end, end, tiled - end, end],
    ];
    if (stretched) pieces.push([end, size - 2 * end, end, BETWEEN]);
    return pieces;
  };

  let pieces = "";
  const rows = sliceAxis(shape.height, height);
  for (const [x, w, fx, fw] of sliceAxis(shape.width, width)) {
    for (const [y, h, fy, fh] of rows) {
      pieces += `<svg x='${x}' y='${y}' width='${w}' height='${h}' viewBox='${fx} ${fy} ${fw} ${fh}' preserveAspectRatio='none'><use href='#t'/></svg>`;
    }
  }
  const svg = `<svg xmlns='${SVG_NS}' width='${shape.width}' height='${shape.height}'>` +
    `<defs><image id='t' width='${width}' height='${height}' preserveAspectRatio='none' href='${picture}'/></defs>${pieces}</svg>`;
  return "data:image/svg+xml," + encodeURIComponent(svg);
}

function paintRim(element: HTMLElement, width: number, height: number, mode: "along" | "diagonal", moving: boolean) {
  const style = getComputedStyle(element);
  const shape = shapeOf(width, height, style);
  if (paletteCtx === undefined) paletteCtx = getCanvas2d(1, 1)?.ctx ?? null;
  if (!paletteCtx) return null;

  const rawShine = parseFloat(style.getPropertyValue("--lg-rim-shine"));
  const shine = Number.isFinite(rawShine) ? clamp(rawShine, 0, 1) : 0.25;
  const edge = mode === "along" ? null : parseColour(paletteCtx, style.getPropertyValue("--lg-edge").trim() || "transparent");
  const density = Math.min(window.devicePixelRatio || 1, 2);
  const render = moving || width * height > VAST_AREA ? getSlicedRim : getRimPicture;
  const url = render(shape, shine, edge, density);
  if (url) {
    element.style.setProperty("--lg-rim", `url("${url}")`);
    element.setAttribute("data-lg-rim", "");
  }
  return shape;
}

function ensureBezelFilter(shape: Shape) {
  const defs = ensureDefs();
  const { width, height, radius, exponent } = shape;
  const depth = Math.min(Math.min(width, height) * 0.34, 28);
  if (!defs || depth < 2) return null;
  const key = `${width}x${height}r${radius}e${exponent.toFixed(3)}`;
  return cached<Lens>(lensFilterCache, key, () => {
    const surface = getCanvas2d(width, height);
    if (!surface) return null;

    // Display-P3 conversion can distort X and Y offsets packed into separate color channels.
    const across = surface.image();
    const down = surface.image();
    paintBezelDisplacement(shape, depth, across, down);
    const bounds = { x: 0, y: 0, width, height };
    const node = createSvg("filter", {
      id: `nb-lg-${nextFilterId++}`,
      ...bounds,
      filterUnits: "userSpaceOnUse",
      primitiveUnits: "userSpaceOnUse",
      "color-interpolation-filters": "sRGB",
    });
    const image = (pixels: ImageData, result: string) => createSvg("feImage", {
      href: surface.encode(pixels), ...bounds, preserveAspectRatio: "none", result,
    });
    // Canvas premultiplies alpha, so neutralize the unused axis after decoding (0kzh/glisse).
    const half = (axis: string) => {
      const transfer = createSvg("feComponentTransfer", { in: `${axis}raw`, result: `${axis}map` });
      transfer.append(createSvg("feFuncA", { type: "linear", slope: 0, intercept: 0.5 }));
      return transfer;
    };
    const displace = (axis: "x" | "y") => createSvg("feDisplacementMap", {
      in: axis === "x" ? "SourceGraphic" : "dx",
      in2: `${axis}map`,
      scale: Math.round(depth * 1.85),
      xChannelSelector: axis === "x" ? "R" : "A",
      yChannelSelector: axis === "y" ? "R" : "A",
    });
    const horizontal = displace("x");
    horizontal.setAttribute("result", "dx");
    node.append(image(across, "xraw"), image(down, "yraw"), half("x"), half("y"), horizontal, displace("y"));
    defs.append(node);
    return { node, refs: 1, shape };
  }, releaseLens);
}

const deferredFits = new Set<() => void>();
const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | undefined;
let themeMedia: MediaQueryList | undefined;

function notifyThemeChange() {
  for (const fit of themeListeners) fit();
}

function isDeferredTransition(): boolean {
  const root = document.documentElement;
  return root.hasAttribute("data-session-hero") || root.hasAttribute("data-theme-snapshot");
}

function isPlainBackgroundMode(): boolean {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  return !root.hasAttribute("data-theme-style") && !root.hasAttribute("data-custom-background");
}

function isLiquidGlassDisabled(): boolean {
  return Boolean(transparencyMedia()?.matches) || isPlainBackgroundMode();
}

function subscribeThemeChanges(listener: () => void): () => void {
  themeListeners.add(listener);
  if (!themeObserver && typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
    themeObserver = new MutationObserver(records => {
      if (records.some(({ attributeName }) =>
        attributeName === "class"
        || attributeName === "data-custom-background"
        || attributeName === "data-theme-style"
      )) {
        notifyThemeChange();
      }
      if (!isDeferredTransition()) deferredFits.forEach(fit => fit());
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-custom-background", "data-theme-style", "data-session-hero", "data-theme-snapshot"],
    });
    themeMedia = transparencyMedia();
    themeMedia?.addEventListener?.("change", notifyThemeChange);
  }
  return () => {
    themeListeners.delete(listener);
    deferredFits.delete(listener);
    if (themeListeners.size) return;
    themeObserver?.disconnect();
    themeObserver = undefined;
    themeMedia?.removeEventListener?.("change", notifyThemeChange);
    themeMedia = undefined;
  };
}

export function attachLiquidGlass(
  element: HTMLElement,
  { rim = "diagonal", refract = false }: Omit<LiquidGlassOptions, "enabled"> = {},
): () => void {
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let width = 0;
  let height = 0;
  let active: Lens | null = null;
  let observing = false;

  const clearRefraction = () => {
    releaseLens(active);
    active = null;
    element.style.removeProperty("--lg-filter");
    element.removeAttribute("data-lg-refract");
  };
  const clear = () => {
    clearRefraction();
    element.style.removeProperty("--lg-rim");
    element.removeAttribute("data-lg-rim");
  };

  const fitFull = () => {
    // The two snapshots use different widths or theme palettes. Avoid encoding a canvas mid-snapshot.
    if (isDeferredTransition()) {
      deferredFits.add(sync);
      return;
    }
    deferredFits.delete(sync);
    if (width < 4 || height < 4) return;
    if (isLiquidGlassDisabled()) return clear();
    const shape = paintRim(element, width, height, rim, false);
    if (!refract || !shape || !supportsBackdropRefraction() || width * height > VAST_AREA) return clearRefraction();
    const lens = ensureBezelFilter(shape);
    if (!lens) return;
    if (lens !== active) {
      releaseLens(active);
      lens.refs++;
      active = lens;
    }
    element.style.setProperty("--lg-filter", `url("#${lens.node.id}") var(--lg-finish)`);
    element.setAttribute("data-lg-refract", "");
  };

  const resize = (box?: ResizeObserverSize) => {
    const nextWidth = Math.round(box?.inlineSize ?? element.offsetWidth);
    const nextHeight = Math.round(box?.blockSize ?? element.offsetHeight);
    if (nextWidth === width && nextHeight === height) return;
    const firstFit = width < 4 || height < 4;
    width = nextWidth;
    height = nextHeight;
    clearTimeout(settleTimer);
    if (width < 4 || height < 4) return;
    if (firstFit || isLiquidGlassDisabled() || isDeferredTransition()) return fitFull();
    const shape = paintRim(element, width, height, rim, true);
    if (active && shape && (Math.abs(width - active.shape.width) > 1 || Math.abs(height - active.shape.height) > 1)) {
      clearRefraction();
    }
    settleTimer = setTimeout(fitFull, SETTLE_MS);
  };
  const observer = typeof ResizeObserver === "undefined" ? null
    : new ResizeObserver(([entry]) => resize(entry.borderBoxSize?.[0]));
  const sync = () => {
    if (isDeferredTransition()) {
      deferredFits.add(sync);
      return;
    }
    deferredFits.delete(sync);
    if (isLiquidGlassDisabled()) {
      clearTimeout(settleTimer);
      if (observing) {
        observer?.disconnect();
        observing = false;
        width = 0;
        height = 0;
      }
      if (active || element.hasAttribute("data-lg-rim")) clear();
      return;
    }
    if (!observing) {
      observing = true;
      if (observer) observer.observe(element, { box: "border-box" });
      else resize();
    } else {
      fitFull();
    }
  };
  sync();
  const stopTheme = subscribeThemeChanges(sync);
  return () => {
    clearTimeout(settleTimer);
    if (observing) {
      observer?.disconnect();
      observing = false;
    }
    stopTheme();
    if (active || element.hasAttribute("data-lg-rim")) clear();
  };
}

export function useLiquidGlass(
  ref: RefObject<HTMLElement | null>,
  { rim = "diagonal", refract = false, enabled = true }: LiquidGlassOptions = {},
): void {
  const attached = useRef<LiquidGlassOptions & { element: HTMLElement; detach: () => void } | null>(null);

  useLayoutEffect(() => {
    const element = enabled ? ref.current : null;
    const current = attached.current;
    if (current && current.element === element && current.rim === rim && current.refract === refract) return;
    current?.detach();
    attached.current = element ? { element, rim, refract, detach: attachLiquidGlass(element, { rim, refract }) } : null;
  });

  useLayoutEffect(() => () => {
    attached.current?.detach();
    attached.current = null;
  }, []);
}

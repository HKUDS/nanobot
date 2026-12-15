import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Lightweight Liquid Glass optical engine inspired by 0kzh/glisse:
 * - Cross-browser directional specular rim bitmaps (works identically in Chrome, Safari, iOS, Firefox)
 * - 9-slice SVG stretch during continuous resize to avoid per-frame canvas allocation
 * - Progressive Chromium-only SVG bezel displacement (Snell's law over a squircle profile, grayscale
 *   channels to avoid Display-P3 chromatic drift) for compact floating controls & panels
 */

export interface LiquidGlassOptions {
  /** Specular rim lighting style: "along" for toolbar capsules/pills, "diagonal" for panels/cards. */
  rim?: "along" | "diagonal";
  /** Enable Chromium SVG bezel optical refraction when settled and compact. */
  refract?: boolean;
  /** Disable the effect conditionally (e.g. mobile or hidden elements). */
  enabled?: boolean;
}

interface Shape {
  width: number;
  height: number;
  radius: number;
  /** Superellipse exponent e (2 for circular corners, 2**k for CSS corner-shape: superellipse(k)). */
  exponent: number;
}

interface Edge {
  distance: number;
  x: number;
  y: number;
}

type Colour = readonly [number, number, number, number];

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

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const nearHalfInteger = (value: number) => Math.abs(value - Math.floor(value) - 0.5) < SEAM_EPS;

// Endian-independent packed RGBA [g, g, g, 255] and [255, 255, 255, a] tables for 32-bit pixel fills/writes.
const GREY_PIXEL_LUT = (() => {
  const bytes = new Uint8Array(256 * 4);
  for (let g = 0; g < 256; g++) {
    const idx = g * 4;
    bytes[idx] = g;
    bytes[idx + 1] = g;
    bytes[idx + 2] = g;
    bytes[idx + 3] = 255;
  }
  return new Uint32Array(bytes.buffer);
})();

const WHITE_PIXEL_LUT = (() => {
  const bytes = new Uint8Array(256 * 4);
  bytes.fill(255);
  for (let a = 0; a < 256; a++) bytes[a * 4 + 3] = a;
  return new Uint32Array(bytes.buffer);
})();

let svgDefs: SVGDefsElement | undefined;
let nextFilterId = 0;
let paletteCtx: CanvasRenderingContext2D | null | undefined;

const rimCache = new Map<string, string>();
const lensFilterCache = new Map<string, string>();
const filterRefs = new Map<string, { node: SVGElement; count: number; cached: boolean }>();
const themeListeners = new Set<() => void>();
let stopThemeObserver: (() => void) | undefined;

// Snell's-law refraction profile over a squircle bezel (index n = 1.5), normalized to [0, 1].
const BEZEL_SAMPLES = (() => {
  const samples = new Float32Array(128);
  let max = 0;
  for (let i = 0; i < samples.length; i++) {
    const t = Math.max(0.004, i / (samples.length - 1));
    const surface = (1 - (1 - t) ** 4) ** 0.25;
    const incident = Math.atan((1 - t) ** 3 / surface ** 3);
    const refracted = Math.asin(Math.sin(incident) / 1.5);
    samples[i] = Math.tan(incident - refracted) * (0.6 + surface);
    if (samples[i]! > max) max = samples[i]!;
  }
  if (max > 0) {
    for (let i = 0; i < samples.length; i++) samples[i] = samples[i]! / max;
  }
  return samples;
})();

function sampleBezel(t: number): number {
  const pos = clamp(t, 0, 1) * (BEZEL_SAMPLES.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, BEZEL_SAMPLES.length - 1);
  const a = BEZEL_SAMPLES[lo]!;
  return a + (BEZEL_SAMPLES[hi]! - a) * (pos - lo);
}

function createSvg(name: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

function ensureDefs(): SVGDefsElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  if (svgDefs?.isConnected) return svgDefs;
  lensFilterCache.clear();
  filterRefs.clear();
  const root = createSvg("svg", { width: 0, height: 0, "aria-hidden": "true" });
  root.style.cssText = "position:absolute;width:0;height:0;pointer-events:none;overflow:hidden";
  svgDefs = createSvg("defs", {}) as SVGDefsElement;
  root.append(svgDefs);
  document.body.append(root);
  return svgDefs;
}

export function supportsBackdropRefraction(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Chrom(?:e|ium)\//.test(navigator.userAgent);
}

function prefersReducedTransparency(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-transparency: reduce), (prefers-contrast: more)").matches;
}

function getCanvas2d(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    return { canvas, ctx };
  } catch {
    return null;
  }
}

function getPaletteContext(): CanvasRenderingContext2D | null {
  if (paletteCtx !== undefined) return paletteCtx;
  paletteCtx = getCanvas2d(1, 1)?.ctx ?? null;
  return paletteCtx;
}

function parseColour(ctx: CanvasRenderingContext2D, colour: string): Colour {
  ctx.fillStyle = "#0000";
  ctx.fillStyle = colour;
  const value = String(ctx.fillStyle);
  if (value.startsWith("#")) {
    const r = parseInt(value.slice(1, 3), 16) || 0;
    const g = parseInt(value.slice(3, 5), 16) || 0;
    const b = parseInt(value.slice(5, 7), 16) || 0;
    return [r, g, b, 1];
  }
  const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
  return [r, g, b, a];
}

const CORNER_SHAPES = new Map([
  ["round", 1],
  ["squircle", 2],
  ["square", Infinity],
  ["bevel", 0],
  ["scoop", -1],
  ["notch", -Infinity],
]);

function cornerSquareness(style: CSSStyleDeclaration): number {
  const shape = style.getPropertyValue("corner-top-left-shape").trim();
  if (!shape) return 1;
  const named = CORNER_SHAPES.get(shape);
  if (named !== undefined) return named;
  const k = /^superellipse\(\s*(.+?)\s*\)$/.exec(shape)?.[1];
  if (!k) return 1;
  if (k.endsWith("infinity")) return k.startsWith("-") ? -Infinity : Infinity;
  const value = parseFloat(k);
  return Number.isFinite(value) ? value : 1;
}

function squarer(x: number, y: number, radius: number, exponent: number, out: Edge): void {
  const most = Math.max(x, y);
  const across = x / most;
  const down = y / most;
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

function edgeOf(
  x: number,
  y: number,
  halfWidth: number,
  halfHeight: number,
  radius: number,
  exponent: number,
  out: Edge,
): void {
  const qx = Math.abs(x) - halfWidth + radius;
  const qy = Math.abs(y) - halfHeight + radius;
  if (qx > 0 && qy > 0) {
    if (exponent === 2 || radius <= 0) {
      const length = Math.hypot(qx, qy);
      out.distance = length - radius;
      out.x = qx / length;
      out.y = qy / length;
    } else {
      squarer(qx, qy, radius, exponent, out);
    }
  } else if (qx > qy) {
    out.distance = qx - radius;
    out.x = 1;
    out.y = 0;
  } else {
    out.distance = qy - radius;
    out.x = 0;
    out.y = 1;
  }
}

function shapeOf(width: number, height: number, style: CSSStyleDeclaration): Shape {
  const k = cornerSquareness(style);
  const rawRadius = parseFloat(style.borderTopLeftRadius) || 0;
  const radius = k >= 10 ? 0 : clamp(Math.round(rawRadius), 0, Math.min(width, height) / 2);
  const exponent = k > 1 && radius > 0 ? 2 ** k : 2;
  return { width, height, radius, exponent };
}

function putCached(map: Map<string, string>, key: string, value: string, onEvict?: (evictedValue: string) => void): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      const evicted = map.get(oldest);
      map.delete(oldest);
      if (evicted !== undefined) onEvict?.(evicted);
    }
  }
  map.set(key, value);
}

/** Diagonal key+fill rim highlight + 0.5px edge line (for panels and cards). */
function renderDiagonalRim(shape: Shape, shine: number, edge: Colour, density: number): string | undefined {
  const columns = Math.max(1, Math.round(shape.width * density));
  const rows = Math.max(1, Math.round(shape.height * density));
  const surface = getCanvas2d(columns, rows);
  if (!surface) return undefined;

  const image = surface.ctx.createImageData(columns, rows);
  const data = image.data;
  const pixels = new Uint32Array(data.buffer, data.byteOffset, columns * rows);
  const halfWidth = shape.width / 2;
  const halfHeight = shape.height / 2;
  const corner = clamp(shape.radius, 0, Math.min(halfWidth, halfHeight));
  const half = 0.5 / density;
  const band = 2 * RIM_WIDTH + 2 / density;
  const at: Edge = { distance: 0, x: 0, y: 0 };

  // At the opposite pixel both normal signs reverse, so |nx + ny| and the edge color are identical.
  for (let row = 0; row < Math.ceil(rows / 2); row++) {
    const y = ((row + 0.5) / rows) * shape.height - halfHeight;
    const down = halfHeight - Math.abs(y);
    const inner = down > band ? halfWidth - Math.max(band, down < corner ? corner : 0) : 0;
    const from = inner > 0 ? Math.ceil(((halfWidth - inner) / shape.width) * columns) : columns;
    const to = columns - from;

    for (let col = 0; col < columns; col++) {
      if (col === from && to > from) col = to;
      const x = ((col + 0.5) / columns) * shape.width - halfWidth;
      edgeOf(x, y, halfWidth, halfHeight, corner, shape.exponent, at);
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
      data[idx] = Math.round((255 * light + edge[0] * line) / alpha);
      data[idx + 1] = Math.round((255 * light + edge[1] * line) / alpha);
      data[idx + 2] = Math.round((255 * light + edge[2] * line) / alpha);
      data[idx + 3] = Math.round(255 * alpha);
      pixels[pixels.length - 1 - pixel] = pixels[pixel]!;
    }
  }

  surface.ctx.putImageData(image, 0, 0);
  return surface.canvas.toDataURL();
}

function alongRimRawAlpha(depth: number, facing: number, shine: number, half: number, density: number): number {
  if (depth < -half || depth > GLOW_REACH || facing <= 0) return -1;
  const inside = Math.max(0, depth);
  const along = inside / RIM_WIDTH;
  const line = along < 1 ? 1 - along ** 1.5 : 0;
  const glow = GLOW * Math.exp(-inside / GLOW_FALL) * (1 - inside / GLOW_REACH);
  const alpha = shine * facing ** 3 * Math.max(line, glow) * clamp((depth + half) * density, 0, 1);
  return alpha <= 0 ? -1 : 255 * alpha;
}

function writeAlongRimPixel(
  x: number,
  y: number,
  halfWidth: number,
  halfHeight: number,
  corner: number,
  exponent: number,
  shine: number,
  half: number,
  density: number,
  at: Edge,
  pixels: Uint32Array,
  pixelIdx: number,
): void {
  edgeOf(x, y, halfWidth, halfHeight, corner, exponent, at);
  const raw = alongRimRawAlpha(-at.distance, at.y, shine, half, density);
  if (raw >= 0) pixels[pixelIdx] = WHITE_PIXEL_LUT[clamp(Math.round(raw), 0, 255)]!;
}

function writeAlongRimQuad(
  col: number,
  mirrorCol: number,
  columns: number,
  width: number,
  x: number,
  y: number,
  mirrorY: number,
  row: number,
  mirrorRow: number,
  downTop: number,
  downBot: number,
  band: number,
  topRowOffset: number,
  botRowOffset: number,
  halfWidth: number,
  halfHeight: number,
  corner: number,
  exponent: number,
  shine: number,
  half: number,
  density: number,
  at: Edge,
  pixels: Uint32Array,
): void {
  const mirrorX = ((mirrorCol + 0.5) / columns) * width - halfWidth;
  if (downTop <= band) {
    writeAlongRimPixel(x, y, halfWidth, halfHeight, corner, exponent, shine, half, density, at, pixels, topRowOffset + col);
    if (mirrorCol !== col) {
      writeAlongRimPixel(mirrorX, y, halfWidth, halfHeight, corner, exponent, shine, half, density, at, pixels, topRowOffset + mirrorCol);
    }
  }
  if (mirrorRow !== row && downBot <= band) {
    writeAlongRimPixel(x, mirrorY, halfWidth, halfHeight, corner, exponent, shine, half, density, at, pixels, botRowOffset + col);
    if (mirrorCol !== col) {
      writeAlongRimPixel(mirrorX, mirrorY, halfWidth, halfHeight, corner, exponent, shine, half, density, at, pixels, botRowOffset + mirrorCol);
    }
  }
}

/** Top & bottom specular rim + 7px inner glow fading round vertical sides (for capsules/pills). */
function renderAlongRim(shape: Shape, shine: number, density: number): string | undefined {
  const columns = Math.max(1, Math.round(shape.width * density));
  const rows = Math.max(1, Math.round(shape.height * density));
  const surface = getCanvas2d(columns, rows);
  if (!surface) return undefined;

  const image = surface.ctx.createImageData(columns, rows);
  if (shine > 0) {
    const data = image.data;
    const pixels = new Uint32Array(data.buffer, data.byteOffset, columns * rows);
    const halfWidth = shape.width / 2;
    const halfHeight = shape.height / 2;
    const corner = clamp(shape.radius, 0, Math.min(halfWidth, halfHeight));
    const half = 0.5 / density;
    const band = GLOW_REACH + 2 / density;
    const halfRows = Math.ceil(rows / 2);
    const halfCols = Math.ceil(columns / 2);
    const at: Edge = { distance: 0, x: 0, y: 0 };

    // Along-rim distance and vertical normal magnitude at.y are 4-way quadrant symmetric,
    // and constant across the straight horizontal span past the rounded corners.
    for (let row = 0; row < halfRows; row++) {
      const mirrorRow = rows - 1 - row;
      const y = ((row + 0.5) / rows) * shape.height - halfHeight;
      const mirrorY = ((mirrorRow + 0.5) / rows) * shape.height - halfHeight;
      const absY = Math.abs(y);
      const absMirrorY = Math.abs(mirrorY);
      const downTop = halfHeight - absY;
      const downBot = halfHeight - absMirrorY;
      if (downTop > band && downBot > band) break;

      const rowSeam = Math.abs(downTop - band) < SEAM_EPS || Math.abs(absY - (halfHeight - corner)) < SEAM_EPS;
      const inner = halfWidth - (Math.max(corner, downTop) + SEAM_EPS);
      const spanCol = !rowSeam && inner > 0
        ? Math.min(halfCols, Math.ceil(((halfWidth - inner) / shape.width) * columns))
        : halfCols;

      const topRowOffset = row * columns;
      const botRowOffset = mirrorRow * columns;

      if (spanCol < halfCols) {
        if (downTop <= band) {
          const depthTop = -((absY - halfHeight + corner) - corner);
          const rawTop = alongRimRawAlpha(depthTop, 1, shine, half, density);
          if (rawTop >= 0) {
            pixels.fill(WHITE_PIXEL_LUT[clamp(Math.round(rawTop), 0, 255)]!, topRowOffset + spanCol, topRowOffset + columns - spanCol);
          }
        }
        if (mirrorRow !== row && downBot <= band) {
          const depthBot = -((absMirrorY - halfHeight + corner) - corner);
          const rawBot = alongRimRawAlpha(depthBot, 1, shine, half, density);
          if (rawBot >= 0) {
            pixels.fill(WHITE_PIXEL_LUT[clamp(Math.round(rawBot), 0, 255)]!, botRowOffset + spanCol, botRowOffset + columns - spanCol);
          }
        }
      }

      for (let col = 0; col < spanCol; col++) {
        const mirrorCol = columns - 1 - col;
        const x = ((col + 0.5) / columns) * shape.width - halfWidth;
        const absX = Math.abs(x);
        if (rowSeam || Math.abs(absX - (halfWidth - corner)) < SEAM_EPS || Math.abs(absX - absY - (halfWidth - halfHeight)) < SEAM_EPS) {
          writeAlongRimQuad(
            col, mirrorCol, columns, shape.width, x, y, mirrorY, row, mirrorRow, downTop, downBot, band,
            topRowOffset, botRowOffset, halfWidth, halfHeight, corner, shape.exponent, shine, half, density, at, pixels,
          );
          continue;
        }

        edgeOf(x, y, halfWidth, halfHeight, corner, shape.exponent, at);
        const depth = -at.distance;
        if (depth <= -half + SEAM_EPS || depth >= GLOW_REACH - SEAM_EPS || at.y <= SEAM_EPS) {
          if (depth >= -half - SEAM_EPS && depth <= GLOW_REACH + SEAM_EPS && at.y >= -SEAM_EPS) {
            writeAlongRimQuad(
              col, mirrorCol, columns, shape.width, x, y, mirrorY, row, mirrorRow, downTop, downBot, band,
              topRowOffset, botRowOffset, halfWidth, halfHeight, corner, shape.exponent, shine, half, density, at, pixels,
            );
          }
          continue;
        }

        const raw = alongRimRawAlpha(depth, at.y, shine, half, density);
        if (raw <= SEAM_EPS || nearHalfInteger(raw)) {
          if (raw >= -SEAM_EPS) {
            writeAlongRimQuad(
              col, mirrorCol, columns, shape.width, x, y, mirrorY, row, mirrorRow, downTop, downBot, band,
              topRowOffset, botRowOffset, halfWidth, halfHeight, corner, shape.exponent, shine, half, density, at, pixels,
            );
          }
          continue;
        }

        const px = WHITE_PIXEL_LUT[clamp(Math.round(raw), 0, 255)]!;
        pixels[topRowOffset + col] = px;
        pixels[topRowOffset + mirrorCol] = px;
        pixels[botRowOffset + col] = px;
        pixels[botRowOffset + mirrorCol] = px;
      }
    }
  }

  surface.ctx.putImageData(image, 0, 0);
  return surface.canvas.toDataURL();
}

function getRimPicture(shape: Shape, shine: number, edge: Colour | null, density: number): string | undefined {
  const key = [shape.width, shape.height, shape.radius, shape.exponent.toFixed(3), shine.toFixed(3), edge ? edge.join(",") : "along", density].join("|");
  const cached = rimCache.get(key);
  if (cached) {
    rimCache.delete(key);
    rimCache.set(key, cached);
    return cached;
  }
  const url = edge ? renderDiagonalRim(shape, shine, edge, density) : renderAlongRim(shape, shine, density);
  if (url) putCached(rimCache, key, url);
  return url;
}

/** 9-slice SVG wrapper so straight edges stretch cheaply while an element resizes. */
function getSlicedRim(shape: Shape, shine: number, edge: Colour | null, density: number): string | undefined {
  const corner = clamp(shape.radius, 0, Math.min(shape.width, shape.height) / 2);
  const past = edge ? PAST : GLOW_REACH;
  const minSpan = 2 * (corner + past) + BETWEEN;
  const wide = shape.width > minSpan;
  const tall = shape.height > minSpan;
  if (!wide && !tall) return getRimPicture(shape, shine, edge, density);

  const tile: Shape = {
    width: wide ? Math.ceil(minSpan) : shape.width,
    height: tall ? Math.ceil(minSpan) : shape.height,
    radius: corner,
    exponent: shape.exponent,
  };
  const picture = getRimPicture(tile, shine, edge, density);
  if (!picture) return undefined;

  const sliceAxis = (size: number, tiled: number, stretched: boolean): [number, number, number, number][] => {
    const end = stretched ? (tiled - BETWEEN) / 2 : size / 2;
    const pieces: [number, number, number, number][] = [
      [0, end, 0, end],
      [size - end, end, tiled - end, end],
    ];
    if (stretched) pieces.push([end, size - 2 * end, end, BETWEEN]);
    return pieces;
  };

  let pieces = "";
  for (const [x, w, fx, fw] of sliceAxis(shape.width, tile.width, wide)) {
    for (const [y, h, fy, fh] of sliceAxis(shape.height, tile.height, tall)) {
      pieces += `<svg x='${x}' y='${y}' width='${w}' height='${h}' viewBox='${fx} ${fy} ${fw} ${fh}' preserveAspectRatio='none'><use href='#t'/></svg>`;
    }
  }
  return (
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns='http://www.w3.org/2000/svg' width='${shape.width}' height='${shape.height}'>` +
        `<defs><image id='t' width='${tile.width}' height='${tile.height}' preserveAspectRatio='none' href='${picture}'/></defs>${pieces}</svg>`,
    )
  );
}

function paintRim(element: HTMLElement, width: number, height: number, mode: "along" | "diagonal", moving: boolean): Shape | null {
  const style = getComputedStyle(element);
  const shape = shapeOf(width, height, style);
  const palette = getPaletteContext();
  if (!palette) return null;

  const rawShine = parseFloat(style.getPropertyValue("--lg-rim-shine"));
  const shine = Number.isFinite(rawShine) ? clamp(rawShine, 0, 1) : 0.25;
  const edge = mode === "along" ? null : parseColour(palette, style.getPropertyValue("--lg-edge").trim() || "transparent");
  const density = Math.min(window.devicePixelRatio || 1, 2);
  // Use 9-slice SVG for large surfaces even when settled to avoid huge per-size canvas allocations.
  const useSliced = moving || shape.width * shape.height > VAST_AREA;
  const url = (useSliced ? getSlicedRim : getRimPicture)(shape, shine, edge, density);
  if (!url) return shape;

  element.style.setProperty("--lg-rim", `url("${url}")`);
  element.setAttribute("data-lg-rim", "");
  return shape;
}

function writeBezelPixel(
  x: number,
  y: number,
  halfW: number,
  halfH: number,
  radius: number,
  round: number,
  depth: number,
  exponent: number,
  at: Edge,
  acrossPx: Uint32Array,
  downPx: Uint32Array,
  pixelIdx: number,
): void {
  edgeOf(x, y, halfW, halfH, radius, exponent, at);
  const dist = -at.distance;
  if (dist <= 0 || dist >= depth) return;

  const qx = Math.abs(x) - halfW + round;
  const qy = Math.abs(y) - halfH + round;
  let px = 0;
  let py = 0;
  if (qx > 0 && qy > 0) {
    const most = Math.max(qx, qy);
    const tx = exponent === 2 ? qx : (qx / most) ** (exponent - 1);
    const ty = exponent === 2 ? qy : (qy / most) ** (exponent - 1);
    const len = Math.hypot(tx, ty);
    px = (Math.sign(x) * tx) / len;
    py = (Math.sign(y) * ty) / len;
  } else if (qx > qy) {
    px = Math.sign(x);
  } else {
    py = Math.sign(y);
  }
  const amount = sampleBezel(dist / depth);
  acrossPx[pixelIdx] = GREY_PIXEL_LUT[clamp(Math.round((0.5 - 0.5 * px * amount) * 255), 0, 255)]!;
  downPx[pixelIdx] = GREY_PIXEL_LUT[clamp(Math.round((0.5 - 0.5 * py * amount) * 255), 0, 255)]!;
}

function writeBezelQuad(
  col: number,
  mirrorCol: number,
  cols: number,
  width: number,
  x: number,
  y: number,
  mirrorY: number,
  row: number,
  mirrorRow: number,
  topRowOffset: number,
  botRowOffset: number,
  halfW: number,
  halfH: number,
  radius: number,
  round: number,
  depth: number,
  exponent: number,
  at: Edge,
  acrossPx: Uint32Array,
  downPx: Uint32Array,
): void {
  const mirrorX = ((mirrorCol + 0.5) / cols) * width - halfW;
  writeBezelPixel(x, y, halfW, halfH, radius, round, depth, exponent, at, acrossPx, downPx, topRowOffset + col);
  if (mirrorCol !== col) {
    writeBezelPixel(mirrorX, y, halfW, halfH, radius, round, depth, exponent, at, acrossPx, downPx, topRowOffset + mirrorCol);
  }
  if (mirrorRow !== row) {
    writeBezelPixel(x, mirrorY, halfW, halfH, radius, round, depth, exponent, at, acrossPx, downPx, botRowOffset + col);
    if (mirrorCol !== col) {
      writeBezelPixel(mirrorX, mirrorY, halfW, halfH, radius, round, depth, exponent, at, acrossPx, downPx, botRowOffset + mirrorCol);
    }
  }
}

function paintBezelDisplacement(
  acrossData: Uint8ClampedArray,
  downData: Uint8ClampedArray,
  cols: number,
  rows: number,
  shape: Shape,
  depth: number,
): void {
  const { width, height, radius, exponent } = shape;
  const acrossPx = new Uint32Array(acrossData.buffer, acrossData.byteOffset, cols * rows);
  const downPx = new Uint32Array(downData.buffer, downData.byteOffset, cols * rows);
  const neutral = GREY_PIXEL_LUT[128]!;
  acrossPx.fill(neutral);
  downPx.fill(neutral);

  const halfW = width / 2;
  const halfH = height / 2;
  const round = clamp(Math.max(radius, depth), 0, Math.min(halfW, halfH));
  const bound = Math.max(radius, round, depth);
  const halfRows = Math.ceil(rows / 2);
  const halfCols = Math.ceil(cols / 2);
  const at: Edge = { distance: 0, x: 0, y: 0 };
  let templateRowOffset = -1;
  let templateCols = 0;

  // Exploit 4-way quadrant symmetry, flat interior rectangle skipping, horizontal straight-edge
  // fills, and vertical border-row copying while preserving exact IEEE-754 rounding at seams.
  for (let row = 0; row < halfRows; row++) {
    const mirrorRow = rows - 1 - row;
    const y = ((row + 0.5) / rows) * height - halfH;
    const mirrorY = ((mirrorRow + 0.5) / rows) * height - halfH;
    const absY = Math.abs(y);
    const absMirrorY = Math.abs(mirrorY);
    const downTop = halfH - absY;
    const downBot = halfH - absMirrorY;
    const topRowOffset = row * cols;
    const botRowOffset = mirrorRow * cols;

    // Middle straight rows (past corner/round/depth on Y): downPx stays neutral (128) and
    // acrossPx repeats the exact same left/right bezel border slices on every middle row.
    if (downTop > bound + SEAM_EPS && downBot > bound + SEAM_EPS) {
      if (templateRowOffset >= 0) {
        if (templateCols > 0) {
          acrossPx.copyWithin(topRowOffset, templateRowOffset, templateRowOffset + templateCols);
          acrossPx.copyWithin(topRowOffset + cols - templateCols, templateRowOffset + cols - templateCols, templateRowOffset + cols);
          if (mirrorRow !== row) {
            acrossPx.copyWithin(botRowOffset, templateRowOffset, templateRowOffset + templateCols);
            acrossPx.copyWithin(botRowOffset + cols - templateCols, templateRowOffset + cols - templateCols, templateRowOffset + cols);
          }
        }
        continue;
      }
      const innerMid = halfW - depth;
      const midMaxCol = innerMid > SEAM_EPS ? Math.min(halfCols, Math.ceil(((halfW - innerMid + SEAM_EPS) / width) * cols)) : halfCols;
      for (let col = 0; col < midMaxCol; col++) {
        const mirrorCol = cols - 1 - col;
        const x = ((col + 0.5) / cols) * width - halfW;
        const mirrorX = ((mirrorCol + 0.5) / cols) * width - halfW;
        writeBezelPixel(x, y, halfW, halfH, radius, round, depth, exponent, at, acrossPx, downPx, topRowOffset + col);
        if (mirrorCol !== col) {
          writeBezelPixel(mirrorX, y, halfW, halfH, radius, round, depth, exponent, at, acrossPx, downPx, topRowOffset + mirrorCol);
        }
      }
      if (mirrorRow !== row && midMaxCol > 0) {
        acrossPx.copyWithin(botRowOffset, topRowOffset, topRowOffset + midMaxCol);
        acrossPx.copyWithin(botRowOffset + cols - midMaxCol, topRowOffset + cols - midMaxCol, topRowOffset + cols);
      }
      templateRowOffset = topRowOffset;
      templateCols = midMaxCol;
      continue;
    }

    const qy = absY - halfH + round;
    const rowSeam = Math.abs(qy) < SEAM_EPS || Math.abs(absY - (halfH - radius)) < SEAM_EPS || Math.abs(downTop - depth) < SEAM_EPS;

    let maxCol = halfCols;
    if (!rowSeam && row < mirrorRow && downTop > SEAM_EPS && downTop < depth - SEAM_EPS && downBot > SEAM_EPS && downBot < depth - SEAM_EPS) {
      const innerSpan = halfW - (bound + SEAM_EPS);
      if (innerSpan > 0) {
        const spanCol = Math.min(halfCols, Math.ceil(((halfW - innerSpan) / width) * cols));
        if (spanCol < halfCols) {
          const distTop = -((absY - halfH + radius) - radius);
          const distBot = -((absMirrorY - halfH + radius) - radius);
          const gyTop = GREY_PIXEL_LUT[clamp(Math.round((0.5 + 0.5 * sampleBezel(distTop / depth)) * 255), 0, 255)]!;
          const gyBot = GREY_PIXEL_LUT[clamp(Math.round((0.5 - 0.5 * sampleBezel(distBot / depth)) * 255), 0, 255)]!;
          downPx.fill(gyTop, topRowOffset + spanCol, topRowOffset + cols - spanCol);
          downPx.fill(gyBot, botRowOffset + spanCol, botRowOffset + cols - spanCol);
          maxCol = spanCol;
        }
      }
    } else if (!rowSeam && downTop > depth + SEAM_EPS && downBot > depth + SEAM_EPS) {
      const innerSkip = halfW - Math.max(depth, downTop < radius ? radius : 0) - SEAM_EPS;
      if (innerSkip > 0) {
        maxCol = Math.min(halfCols, Math.ceil(((halfW - innerSkip) / width) * cols));
      }
    }

    for (let col = 0; col < maxCol; col++) {
      const mirrorCol = cols - 1 - col;
      const x = ((col + 0.5) / cols) * width - halfW;
      const absX = Math.abs(x);
      const qx = absX - halfW + round;

      if (rowSeam || Math.abs(qx) < SEAM_EPS || Math.abs(absX - (halfW - radius)) < SEAM_EPS || Math.abs(halfW - absX - depth) < SEAM_EPS) {
        writeBezelQuad(
          col, mirrorCol, cols, width, x, y, mirrorY, row, mirrorRow,
          topRowOffset, botRowOffset, halfW, halfH, radius, round, depth, exponent, at, acrossPx, downPx,
        );
        continue;
      }

      edgeOf(x, y, halfW, halfH, radius, exponent, at);
      const dist = -at.distance;
      if (dist <= SEAM_EPS || dist >= depth - SEAM_EPS) {
        if (dist >= -SEAM_EPS && dist <= depth + SEAM_EPS) {
          writeBezelQuad(
            col, mirrorCol, cols, width, x, y, mirrorY, row, mirrorRow,
            topRowOffset, botRowOffset, halfW, halfH, radius, round, depth, exponent, at, acrossPx, downPx,
          );
        }
        continue;
      }

      let ux = 0;
      let uy = 0;
      if (qx > 0 && qy > 0) {
        const most = Math.max(qx, qy);
        const tx = exponent === 2 ? qx : (qx / most) ** (exponent - 1);
        const ty = exponent === 2 ? qy : (qy / most) ** (exponent - 1);
        const len = Math.hypot(tx, ty);
        ux = (col === mirrorCol ? 0 : tx) / len;
        uy = (row === mirrorRow ? 0 : ty) / len;
      } else if (qx > qy) {
        ux = col === mirrorCol ? 0 : 1;
      } else {
        uy = row === mirrorRow ? 0 : 1;
      }
      const amount = sampleBezel(dist / depth);
      const rawXLeft = (0.5 + 0.5 * ux * amount) * 255;
      const rawYTop = (0.5 + 0.5 * uy * amount) * 255;
      if ((ux > 0 && nearHalfInteger(rawXLeft)) || (uy > 0 && nearHalfInteger(rawYTop))) {
        writeBezelQuad(
          col, mirrorCol, cols, width, x, y, mirrorY, row, mirrorRow,
          topRowOffset, botRowOffset, halfW, halfH, radius, round, depth, exponent, at, acrossPx, downPx,
        );
        continue;
      }

      // Evaluate Math.round separately for + and - signs since JS rounds .5 toward +Infinity.
      const gxLeft = GREY_PIXEL_LUT[clamp(Math.round(rawXLeft), 0, 255)]!;
      const gxRight = GREY_PIXEL_LUT[clamp(Math.round((0.5 - 0.5 * ux * amount) * 255), 0, 255)]!;
      const gyTop = GREY_PIXEL_LUT[clamp(Math.round(rawYTop), 0, 255)]!;
      const gyBot = GREY_PIXEL_LUT[clamp(Math.round((0.5 - 0.5 * uy * amount) * 255), 0, 255)]!;

      acrossPx[topRowOffset + col] = gxLeft;
      acrossPx[topRowOffset + mirrorCol] = gxRight;
      acrossPx[botRowOffset + col] = gxLeft;
      acrossPx[botRowOffset + mirrorCol] = gxRight;

      downPx[topRowOffset + col] = gyTop;
      downPx[topRowOffset + mirrorCol] = gyTop;
      downPx[botRowOffset + col] = gyBot;
      downPx[botRowOffset + mirrorCol] = gyBot;
    }
  }
}

/**
 * Generates and caches a Chromium SVG `<filter>` performing Snell's-law squircle bezel
 * refraction on the live backdrop, using separate grayscale X/Y maps to stay Display-P3 safe.
 */
function ensureBezelFilter(shape: Shape): string | null {
  const defs = ensureDefs();
  if (!defs) return null;

  const { width, height, radius, exponent } = shape;
  const depth = Math.min(Math.min(width, height) * 0.34, 28);
  if (depth < 2) return null;
  const reach = Math.round(depth * 1.85);
  const key = `${width}x${height}r${radius}e${exponent.toFixed(3)}`;
  const cached = lensFilterCache.get(key);
  if (cached) {
    lensFilterCache.delete(key);
    lensFilterCache.set(key, cached);
    return cached;
  }

  const density = 1;
  const cols = Math.max(1, Math.round(width * density));
  const rows = Math.max(1, Math.round(height * density));
  const surface = getCanvas2d(cols, rows);
  if (!surface) return null;

  const acrossImg = surface.ctx.createImageData(cols, rows);
  const downImg = surface.ctx.createImageData(cols, rows);
  paintBezelDisplacement(acrossImg.data, downImg.data, cols, rows, shape, depth);

  surface.ctx.putImageData(acrossImg, 0, 0);
  const acrossUrl = surface.canvas.toDataURL();
  surface.ctx.putImageData(downImg, 0, 0);
  const downUrl = surface.canvas.toDataURL();

  const id = `nb-lg-${nextFilterId++}`;
  const filter = createSvg("filter", {
    id,
    x: 0,
    y: 0,
    width,
    height,
    filterUnits: "userSpaceOnUse",
    primitiveUnits: "userSpaceOnUse",
    "color-interpolation-filters": "sRGB",
  });
  // Keep PNG pixels fully opaque to avoid Canvas premultiplied-alpha distortion,
  // then set orthogonal channel A = 0.5 inside SVG (exact glisse technique).
  const xHalf = createSvg("feComponentTransfer", { in: "xraw", result: "xmap" });
  xHalf.append(createSvg("feFuncA", { type: "linear", slope: 0, intercept: 0.5 }));
  const yHalf = createSvg("feComponentTransfer", { in: "yraw", result: "ymap" });
  yHalf.append(createSvg("feFuncA", { type: "linear", slope: 0, intercept: 0.5 }));
  filter.append(
    createSvg("feImage", { href: acrossUrl, x: 0, y: 0, width, height, preserveAspectRatio: "none", result: "xraw" }),
    createSvg("feImage", { href: downUrl, x: 0, y: 0, width, height, preserveAspectRatio: "none", result: "yraw" }),
    xHalf,
    yHalf,
    createSvg("feDisplacementMap", {
      in: "SourceGraphic",
      in2: "xmap",
      scale: reach,
      xChannelSelector: "R",
      yChannelSelector: "A",
      result: "dx",
    }),
    createSvg("feDisplacementMap", {
      in: "dx",
      in2: "ymap",
      scale: reach,
      xChannelSelector: "A",
      yChannelSelector: "R",
    }),
  );
  defs.append(filter);
  filterRefs.set(id, { node: filter, count: 0, cached: true });
  putCached(lensFilterCache, key, id, (evictedId) => {
    const entry = filterRefs.get(evictedId);
    if (!entry) return;
    entry.cached = false;
    if (entry.count === 0) {
      entry.node.remove();
      filterRefs.delete(evictedId);
    }
  });
  return id;
}

function subscribeThemeChanges(listener: () => void): () => void {
  themeListeners.add(listener);
  if (!stopThemeObserver && typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
    const notify = () => {
      for (const each of themeListeners) each();
    };
    const observer = new MutationObserver(notify);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-custom-background"],
    });
    const media = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-transparency: reduce), (prefers-contrast: more)")
      : null;
    media?.addEventListener?.("change", notify);
    stopThemeObserver = () => {
      observer.disconnect();
      media?.removeEventListener?.("change", notify);
    };
  }
  return () => {
    themeListeners.delete(listener);
    if (!themeListeners.size) {
      stopThemeObserver?.();
      stopThemeObserver = undefined;
    }
  };
}

/**
 * Imperatively attaches Liquid Glass specular rim painting (all browsers) and optional Chromium
 * bezel optical refraction to an element. Returns a cleanup function.
 */
export function attachLiquidGlass(
  element: HTMLElement,
  { rim = "diagonal", refract = false }: Omit<LiquidGlassOptions, "enabled"> = {},
): () => void {
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let fittedWidth = 0;
  let fittedHeight = 0;
  let activeFilterId: string | null = null;

  const releaseFilter = () => {
    if (!activeFilterId) return;
    const entry = filterRefs.get(activeFilterId);
    if (entry) {
      entry.count = Math.max(0, entry.count - 1);
      if (entry.count === 0 && !entry.cached) {
        entry.node.remove();
        filterRefs.delete(activeFilterId);
      }
    }
    activeFilterId = null;
  };

  const clearRefraction = () => {
    releaseFilter();
    element.style.removeProperty("--lg-filter");
    element.removeAttribute("data-lg-refract");
    fittedWidth = 0;
    fittedHeight = 0;
  };

  const applyRefraction = (shape: Shape | null) => {
    if (!refract || !shape || !supportsBackdropRefraction() || prefersReducedTransparency() || shape.width * shape.height > VAST_AREA) {
      clearRefraction();
      return;
    }
    const filterId = ensureBezelFilter(shape);
    if (filterId) {
      if (filterId !== activeFilterId) {
        releaseFilter();
        const entry = filterRefs.get(filterId);
        if (entry) entry.count++;
        activeFilterId = filterId;
      }
      element.style.setProperty("--lg-filter", `url("#${filterId}") var(--lg-finish)`);
      element.setAttribute("data-lg-refract", "");
      fittedWidth = shape.width;
      fittedHeight = shape.height;
    }
  };

  let width = 0;
  let height = 0;

  const fitFull = () => {
    if (width < 4 || height < 4) return;
    if (prefersReducedTransparency()) {
      element.style.removeProperty("--lg-rim");
      element.removeAttribute("data-lg-rim");
      clearRefraction();
      return;
    }
    applyRefraction(paintRim(element, width, height, rim, false));
  };

  // ResizeObserver delivers the laid-out border box before paint. Reading offsetWidth
  // in the React commit instead forces layout of the whole page opening behind the glass.
  const observer = typeof ResizeObserver !== "undefined"
    ? new ResizeObserver(([entry]) => {
        const box = entry.borderBoxSize?.[0];
        const nextWidth = Math.round(box?.inlineSize ?? element.offsetWidth);
        const nextHeight = Math.round(box?.blockSize ?? element.offsetHeight);
        if (nextWidth === width && nextHeight === height) return;
        const firstFit = width < 4 || height < 4;
        width = nextWidth;
        height = nextHeight;
        clearTimeout(settleTimer);
        if (width < 4 || height < 4) return;
        if (firstFit || prefersReducedTransparency()) return fitFull();
        const shape = paintRim(element, width, height, rim, true);
        // Drop stale displacement filter whenever bounds diverge from its fitted filter size.
        if (fittedWidth && shape && (Math.abs(shape.width - fittedWidth) > 1 || Math.abs(shape.height - fittedHeight) > 1)) {
          clearRefraction();
        }
        settleTimer = setTimeout(fitFull, SETTLE_MS);
      })
    : undefined;

  if (observer) {
    observer.observe(element, { box: "border-box" });
  } else {
    width = element.offsetWidth;
    height = element.offsetHeight;
    fitFull();
  }
  const stopTheme = subscribeThemeChanges(fitFull);

  return () => {
    clearTimeout(settleTimer);
    observer?.disconnect();
    stopTheme();
    clearRefraction();
    element.style.removeProperty("--lg-rim");
    element.removeAttribute("data-lg-rim");
  };
}

/**
 * Attaches Liquid Glass specular rim painting (all browsers) and optional Chromium bezel
 * optical refraction to an element ref. Safe in SSR and test environments.
 */
export function useLiquidGlass(
  ref: RefObject<HTMLElement | null>,
  { rim = "diagonal", refract = false, enabled = true }: LiquidGlassOptions = {},
): void {
  const attachedRef = useRef<{
    element: HTMLElement | null;
    rim: "along" | "diagonal";
    refract: boolean;
    detach: (() => void) | null;
  }>({ element: null, rim, refract, detach: null });

  useLayoutEffect(() => {
    const nextElement = enabled ? ref.current : null;
    const current = attachedRef.current;
    if (
      current.element === nextElement
      && current.rim === rim
      && current.refract === refract
    ) {
      return;
    }
    current.detach?.();
    current.detach = nextElement ? attachLiquidGlass(nextElement, { rim, refract }) : null;
    current.element = nextElement;
    current.rim = rim;
    current.refract = refract;
  });

  useLayoutEffect(() => () => {
    attachedRef.current.detach?.();
    attachedRef.current.detach = null;
    attachedRef.current.element = null;
  }, []);
}

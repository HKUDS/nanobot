import daylight from "@/assets/sunset-light-ridges.webp";
import dusk from "@/assets/sunset-dark.webp";
import layers from "@/assets/sunset-mountain-layers.webp";
import wind from "@/assets/sunset-wind.webp";
import fragment from "./sunset.frag?raw";

const vertex = `#version 300 es
precision highp float;
uniform float time;
uniform bool dark;
uniform bool reading;
uniform sampler2D wind;
flat out vec2 vSun;
flat out float vWarmth;

float field(vec2 p) { return texture(wind, p).r - .5; }
float gust(vec2 p, float t) {
  return field(p * vec2(.62, .45) - vec2(t * .0032, 0.)) + .45 * field(p * 1.45 - vec2(t * .0055, 0.));
}
float vapor(vec2 p, float t) {
  vec2 q = p * vec2(.48, 1.55) - vec2(.0016 * t, 0.);
  q.y += .052 * field(q * .68 - vec2(.0007 * t, -.0003 * t)) + .024 * gust(p, t);
  float mass = field(q) + .42 * field(q * vec2(1.75, 1.85) - vec2(t * .0014, .0004 * t));
  return mass + .10 * field(q * vec2(2.6, 4.2) - vec2(.0022 * t, 0.));
}

void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2. - 1., 0., 1.);
  if (dark) {
    vSun = vec2(0.);
    vWarmth = 0.;
    return;
  }
  float t = reading ? time * .48 : time;
  float set = 1. - exp(-t / 115.);
  vec2 sun = vec2(.747 + .024 * set, .657 + .058 * set);
  float veil = smoothstep(.06, .46, vapor(sun, t));
  vSun = sun;
  vWarmth = (1. - .39 * veil) * (1. - .17 * set);
}`;

async function loadImage(url: string) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

const READING_SETTLED_TIME_MS = 1200;

export interface SunsetPaintHandle {
  setReading: (reading: boolean) => void;
  setActive: (active: boolean) => void;
}

export async function paintSunset(
  canvas: HTMLCanvasElement,
  dark: boolean,
  reading: boolean,
  signal: AbortSignal,
  initialActive = true,
): Promise<SunsetPaintHandle | undefined> {
  const sources = Object.entries({ wind, art: dark ? dusk : daylight, layers });
  const textures = await Promise.all(sources.map(([, url]) => loadImage(url)));
  if (signal.aborted) return undefined;
  const gl = canvas.getContext("webgl2", { alpha: dark, depth: false, antialias: false, powerPreference: "low-power" });
  if (!gl) throw new Error("WebGL 2 unavailable");
  const debugRenderer = gl.getExtension?.("WEBGL_debug_renderer_info");
  const rendererName = String(
    (debugRenderer && gl.getParameter(debugRenderer.UNMASKED_RENDERER_WEBGL))
    || gl.getParameter(gl.RENDERER)
    || "",
  );
  const softwareGl = /SwiftShader|llvmpipe|Software|Microsoft Basic Render/i.test(rendererName);
  const renderMode = (reading: boolean) => ({
    reading,
    interval: 1000 / (softwareGl ? (reading ? 8 : 12) : (reading ? 12 : 24)),
    budget: softwareGl ? (reading ? 240_000 : 360_000) : (reading ? 520_000 : 1_200_000),
  });
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(message || "Sunset shader failed to link");
  }
  gl.useProgram(program);
  const maps = textures.map((image, index) => {
    const [name] = sources[index];
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + index);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    if (name !== "wind") {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.uniform1i(gl.getUniformLocation(program, name), index);
    return texture;
  });
  let mode = renderMode(reading);
  let latestSize: DOMRectReadOnly | undefined;
  let disposed = false;
  gl.uniform1i(gl.getUniformLocation(program, "dark"), Number(dark));
  const readingUniform = gl.getUniformLocation(program, "reading");
  gl.uniform1i(readingUniform, Number(mode.reading));
  const portrait = gl.getUniformLocation(program, "portrait");
  const resolution = gl.getUniformLocation(program, "resolution");
  const time = gl.getUniformLocation(program, "time");
  let last = 0;
  let elapsed = 0;
  let frame = 0;
  let timer = 0;
  let visible = false;
  let active = initialActive;
  const cancelLoop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    clearTimeout(timer);
    timer = 0;
  };
  const canRun = () => visible && active && !document.hidden && !disposed;
  const queueNext = (delayMs = 0) => {
    if (!canRun()) return;
    if (delayMs <= 0) frame = requestAnimationFrame(draw);
    else timer = window.setTimeout(() => {
      timer = 0;
      queueNext();
    }, delayMs);
  };
  const applySize = (size = latestSize) => {
    if (!size?.width || !size.height || disposed) return;
    latestSize = size;
    const { width, height } = size;
    const scale = Math.min(devicePixelRatio, 1.5, Math.sqrt(mode.budget / (width * height)));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform1i(portrait, Number(!dark && !mode.reading && width < 640 && width <= height * .9));
    gl.uniform2f(resolution, canvas.width, canvas.height);
    last = 0;
    if (mode.reading && canRun()) schedule();
  };
  const draw = (now: number) => {
    frame = 0;
    if (!canRun()) return;
    if (mode.reading) {
      if (!latestSize?.width || !latestSize.height) return;
      elapsed = Math.max(elapsed, READING_SETTLED_TIME_MS);
      gl.uniform1f(time, elapsed / 1000);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      canvas.dataset.ready = "";
      last = now;
      return;
    }
    const { interval } = mode;
    const wait = last ? interval - 1 - (now - last) : 0;
    if (wait > 0) {
      queueNext(Math.ceil(wait));
      return;
    }
    const frameSpan = last ? now - last : interval;
    elapsed += last ? Math.min(now - last, 150) : 0;
    gl.uniform1f(time, elapsed / 1000);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!last) canvas.dataset.ready = "";
    const finished = Math.max(now, performance.now());
    last = finished;
    const recovery = frameSpan > interval * 2 ? Math.min(250, Math.round(frameSpan)) : 0;
    queueNext(Math.max(0, Math.floor(interval - 16), Math.ceil(finished - now), recovery));
  };
  const schedule = () => {
    cancelLoop();
    last = 0;
    queueNext();
  };
  const resize = new ResizeObserver(([entry]) => applySize(entry.contentRect));
  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    schedule();
  });
  resize.observe(canvas);
  intersection.observe(canvas);
  document.addEventListener("visibilitychange", schedule);
  const dispose = () => {
    disposed = true;
    cancelLoop();
    resize.disconnect();
    intersection.disconnect();
    document.removeEventListener("visibilitychange", schedule);
    signal.removeEventListener("abort", dispose);
    canvas.removeEventListener("webglcontextlost", dispose);
    delete canvas.dataset.ready;
    if (!signal.aborted) canvas.dataset.fallback = "";
    for (const map of maps) gl.deleteTexture(map);
    gl.useProgram(null);
    gl.deleteProgram(program);
  };
  signal.addEventListener("abort", dispose);
  canvas.addEventListener("webglcontextlost", dispose);
  return {
    setReading(nextReading: boolean) {
      if (disposed || signal.aborted || nextReading === mode.reading) return;
      mode = renderMode(nextReading);
      gl.useProgram(program);
      gl.uniform1i(readingUniform, Number(mode.reading));
      applySize();
      schedule();
    },
    setActive(nextActive: boolean) {
      if (disposed || signal.aborted || nextActive === active) return;
      active = nextActive;
      schedule();
    },
  };
}

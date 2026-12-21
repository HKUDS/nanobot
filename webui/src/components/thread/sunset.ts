import daylight from "@/assets/sunset-light-ridges.webp";
import dusk from "@/assets/sunset-dark.webp";
import layers from "@/assets/sunset-mountain-layers.webp";
import wind from "@/assets/sunset-wind.webp";
import fragment from "./sunset.frag?raw";

const vertex = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2. - 1., 0., 1.);
}`;

async function loadImage(url: string) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

export interface SunsetPaintHandle {
  setReading: (reading: boolean) => void;
}

export async function paintSunset(
  canvas: HTMLCanvasElement,
  dark: boolean,
  reading: boolean,
  signal: AbortSignal,
): Promise<SunsetPaintHandle | undefined> {
  const sources = Object.entries({ wind, art: dark ? dusk : daylight, layers });
  const textures = await Promise.all(sources.map(([, url]) => loadImage(url)));
  if (signal.aborted) return undefined;
  const gl = canvas.getContext("webgl2", { alpha: dark, depth: false, antialias: false, powerPreference: "low-power" });
  if (!gl) throw new Error("WebGL 2 unavailable");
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
  let isReading = reading;
  let interval = 1000 / (isReading ? 12 : 24);
  let latestWidth = 0;
  let latestHeight = 0;
  let disposed = false;
  gl.uniform1i(gl.getUniformLocation(program, "dark"), Number(dark));
  const readingUniform = gl.getUniformLocation(program, "reading");
  gl.uniform1i(readingUniform, Number(isReading));
  const portrait = gl.getUniformLocation(program, "portrait");
  const resolution = gl.getUniformLocation(program, "resolution");
  const time = gl.getUniformLocation(program, "time");
  let last = 0;
  let elapsed = 0;
  let frame = 0;
  let visible = false;
  const applySize = (width: number, height: number) => {
    if (!width || !height || disposed) return;
    latestWidth = width;
    latestHeight = height;
    const budget = isReading ? 520_000 : 1_200_000;
    const scale = Math.min(devicePixelRatio, 1.5, Math.sqrt(budget / (width * height)));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform1i(portrait, Number(!dark && !isReading && width < 640 && width <= height * .9));
    gl.uniform2f(resolution, canvas.width, canvas.height);
    last = 0;
  };
  const draw = (now: number) => {
    frame = requestAnimationFrame(draw);
    if (now - last < interval - 1) return;
    elapsed += last ? Math.min(now - last, 150) : 0;
    gl.uniform1f(time, elapsed / 1000);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!last) canvas.dataset.ready = "";
    last = now;
  };
  const schedule = () => {
    cancelAnimationFrame(frame);
    last = 0;
    if (visible && !document.hidden && !disposed) frame = requestAnimationFrame(draw);
  };
  const resize = new ResizeObserver(([{ contentRect: { width, height } }]) => {
    applySize(width, height);
  });
  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    schedule();
  });
  resize.observe(canvas);
  intersection.observe(canvas);
  document.addEventListener("visibilitychange", schedule);
  const dispose = () => {
    disposed = true;
    cancelAnimationFrame(frame);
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
      if (disposed || signal.aborted || nextReading === isReading) return;
      isReading = nextReading;
      interval = 1000 / (isReading ? 12 : 24);
      gl.useProgram(program);
      gl.uniform1i(readingUniform, Number(isReading));
      if (latestWidth && latestHeight) applySize(latestWidth, latestHeight);
      schedule();
    },
  };
}

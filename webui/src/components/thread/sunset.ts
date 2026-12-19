import cloudsHigh from "@/assets/sunset-clouds-high-dark.webp";
import cloudsValley from "@/assets/sunset-clouds-valley-dark.webp";
import daylight from "@/assets/sunset-light-ridges.webp";
import dusk from "@/assets/sunset-dark.webp";
import ridgeFar from "@/assets/sunset-dark-ridge-far.webp";
import ridgeNear from "@/assets/sunset-dark-ridge-near.webp";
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

export async function paintSunset(canvas: HTMLCanvasElement, dark: boolean, reading: boolean, signal: AbortSignal) {
  const sources = Object.entries(dark
    ? { wind, art: dusk, cloudsHigh, cloudsValley, ridgeFar, ridgeNear }
    : { wind, art: daylight });
  const textures = await Promise.all(sources.map(([, url]) => loadImage(url)));
  if (signal.aborted) return;
  const gl = canvas.getContext("webgl2", { alpha: dark, depth: false, antialias: false, powerPreference: "low-power" });
  if (!gl) return;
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
    console.warn(gl.getProgramInfoLog(program));
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  const maps = textures.map((image, index) => {
    const [name] = sources[index];
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + index);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    // Clouds tile horizontally. Only the painted ridges' occlusion masks are needed here.
    const mask = name === "ridgeFar" || name === "ridgeNear";
    const format = mask ? gl.ALPHA : gl.RGBA;
    if (mask || name === "art") gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    if (name !== "wind") gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, format, gl.UNSIGNED_BYTE, image);
    gl.uniform1i(gl.getUniformLocation(program, name), index);
    return texture;
  });
  gl.uniform1i(gl.getUniformLocation(program, "dark"), Number(dark));
  gl.uniform1i(gl.getUniformLocation(program, "reading"), Number(reading));
  const portrait = gl.getUniformLocation(program, "portrait");
  const resolution = gl.getUniformLocation(program, "resolution");
  const cell = gl.getUniformLocation(program, "cell");
  const time = gl.getUniformLocation(program, "time");
  const interval = 1000 / (reading ? 12 : 30);
  let last = 0;
  let elapsed = 0;
  let frame = 0;
  let visible = false;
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
    if (visible && !document.hidden) frame = requestAnimationFrame(draw);
  };
  const resize = new ResizeObserver(([{ contentRect: { width, height } }]) => {
    if (!width || !height) return;
    const budget = reading ? 520_000 : 1_200_000;
    const scale = Math.min(devicePixelRatio, 1.5, Math.sqrt(budget / (width * height)));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform1i(portrait, Number(!dark && !reading && width < 640 && width <= height * .9));
    gl.uniform2f(resolution, canvas.width, canvas.height);
    gl.uniform1f(cell, Math.max(2, Math.round(scale * 4)));
    last = 0;
  });
  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    schedule();
  });
  resize.observe(canvas);
  intersection.observe(canvas);
  document.addEventListener("visibilitychange", schedule);
  const dispose = () => {
    cancelAnimationFrame(frame);
    resize.disconnect();
    intersection.disconnect();
    document.removeEventListener("visibilitychange", schedule);
    canvas.removeEventListener("webglcontextlost", dispose);
    delete canvas.dataset.ready;
    for (const map of maps) gl.deleteTexture(map);
    gl.useProgram(null);
    gl.deleteProgram(program);
  };
  signal.addEventListener("abort", dispose, { once: true });
  canvas.addEventListener("webglcontextlost", dispose);
}

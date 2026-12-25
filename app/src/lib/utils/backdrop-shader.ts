export const VERTEX = `#version 300 es
void main() {
  // One triangle that covers everything.
  vec2 at = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(at, 0.0, 1.0);
}`

/**
 * A ground gives every place a colour and a density. An effect reads the
 * density once for each of its cells and draws it in its own way. At time
 * zero everything is where it is without motion.
 */
export const FRAGMENT = `#version 300 es
precision highp float;

uniform vec2 size;
uniform float scale;
uniform float time;
uniform int ground;
uniform int effect;
uniform float cell;
uniform float strength;
uniform float blur;
uniform vec3 ink;
uniform float dark;
uniform sampler2D image;
uniform vec2 imageSize;
uniform sampler2D glyphs;
uniform float glyphCount;
out vec4 color;

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

float cloud(vec2 p) {
  float sum = 0.0;
  float part = 0.5;
  for (int i = 0; i < 4; i++) {
    sum += part * noise(p);
    p = p * 2.03 + 17.1;
    part *= 0.5;
  }
  return sum / 0.9375;
}

// It leans a little to all sides, and gives way as if under water.
vec2 afloat(vec2 p, vec2 view) {
  float begun = smoothstep(0.0, 8.0, time);
  vec2 lean = vec2(sin(time * 0.2), sin(time * 0.15)) * 0.03;
  float t = time * 0.16;
  vec2 q = p / 360.0;
  vec2 give = vec2(noise(q + t), noise(q + 9.4 - t)) - 0.5;
  vec2 near = (p - view * 0.5) * (1.0 - 0.09 * begun) + view * 0.5;
  return near + (lean * view + give * 34.0) * begun;
}

vec4 imageAt(vec2 p, float spread) {
  vec2 view = size / scale;
  float fit = max(view.x / imageSize.x, view.y / imageSize.y);
  vec2 uv = (afloat(p, view) - view * 0.5) / (imageSize * fit) + 0.5;
  float reach = max(blur, spread * 0.5);
  float lod = log2(max(1.0, reach / fit));
  vec3 sum = vec3(0.0);
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 step = vec2(x, y) * reach * 0.7 / (imageSize * fit);
      sum += textureLod(image, uv + step, lod).rgb;
    }
  }
  vec3 tone = sum / 9.0;
  float light = dot(tone, vec3(0.2126, 0.7152, 0.0722));
  return vec4(tone, mix(1.0 - light, light, dark));
}

// The markings of the coat: bands that bend, part and run out.
float tabby(vec2 p) {
  vec2 q = p / 420.0;
  vec2 bend = vec2(cloud(q * 1.6 + time * 0.02), cloud(q * 1.6 + 7.3 - time * 0.015));
  q += (bend - 0.5) * 0.9;
  float band = 0.5 + 0.5 * sin(q.x * 17.0 + q.y * 5.0);
  float breaks = smoothstep(0.3, 0.6, cloud(q * vec2(3.0, 1.4) + 3.7));
  return smoothstep(0.52, 0.86, band) * breaks;
}

float drift(vec2 p) {
  vec2 q = p / 520.0;
  float t = time * 0.035;
  vec2 warp = vec2(cloud(q + t), cloud(q + 5.2 - t));
  float value = cloud(q * 1.4 + warp * 1.8 + t * 0.5);
  return smoothstep(0.32, 0.78, value);
}

vec4 sourceAt(vec2 p, float spread) {
  if (ground == 1) return imageAt(p, spread);
  if (ground == 2) {
    vec2 at = floor(p * scale) + 0.5;
    // Each comes and goes in its own time, so there are always as many.
    float pace = time * (0.03 + 0.05 * hash(at + 31.7));
    float speck = abs(fract(hash(at) * 0.5 + pace) * 2.0 - 1.0);
    float lie = cloud(p / 240.0 + time * 0.03);
    return vec4(ink, effect == 0 ? speck : speck * lie * 1.1);
  }
  return vec4(ink, ground == 3 ? tabby(p) : drift(p));
}

float bayer2(vec2 p) {
  p = floor(p);
  return fract(p.x / 2.0 + p.y * p.y * 0.75);
}

float bayer4(vec2 p) {
  return bayer2(p * 0.5) * 0.25 + bayer2(p);
}

float bayer8(vec2 p) {
  return bayer4(p * 0.5) * 0.25 + bayer2(p);
}

// Dithered with letters: a tone between two of them takes some of each.
vec4 written(vec2 p) {
  vec2 box = vec2(0.6, 1.0) * (cell * 1.5 + 3.0);
  vec2 at = floor(p / box);
  vec4 source = sourceAt((at + 0.5) * box, box.y);
  float tone = clamp(source.a, 0.0, 1.0) * (glyphCount - 1.0);
  float which = min(floor(tone + bayer8(at)), glyphCount - 1.0);
  vec2 within = fract(p / box);
  vec2 uv = vec2((which + within.x) / glyphCount, within.y);
  return vec4(source.rgb, textureLod(glyphs, uv, 0.0).a);
}

vec4 dotted(vec2 p) {
  mat2 turn = mat2(0.906, 0.423, -0.423, 0.906);
  float box = cell * 1.4;
  vec2 q = turn * p;
  vec2 centre = (floor(q / box) + 0.5) * box;
  vec4 source = sourceAt(centre * turn, box);
  float radius = sqrt(clamp(source.a, 0.0, 1.0)) * box * 0.62;
  float edge = 0.75 / scale;
  float gap = distance(q, centre);
  return vec4(
    source.rgb,
    radius < edge ? 0.0 : 1.0 - smoothstep(radius - edge, radius + edge, gap)
  );
}

vec4 plain(vec2 p) {
  vec4 source = sourceAt(p, 0.0);
  return ground == 1 ? vec4(source.rgb, 1.0) : source;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y) / scale;
  vec4 drawn = effect == 1 ? written(p)
    : effect == 2 ? dotted(p)
    : plain(p);
  float cover = clamp(drawn.a, 0.0, 1.0) * strength;
  color = vec4(drawn.rgb * cover, cover);
}`

import { GLYPH } from './glyphs.js'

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
uniform sampler2D before;
uniform vec2 beforeSize;
uniform float shown;
uniform sampler2D glyphs;
out vec4 color;

const vec3 LIGHT = vec3(0.2126, 0.7152, 0.0722);
const vec2 GLYPH = vec2(${GLYPH.width}.0, ${GLYPH.height}.0);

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

vec3 lookUp(sampler2D from, vec2 whole, vec2 p, float spread) {
  vec2 view = size / scale;
  float fit = max(view.x / whole.x, view.y / whole.y);
  vec2 uv = (p - view * 0.5) / (whole * fit) + 0.5;
  float reach = max(blur, spread * 0.5);
  float lod = log2(max(1.0, reach / fit));
  vec3 sum = vec3(0.0);
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 step = vec2(x, y) * reach * 0.7 / (whole * fit);
      sum += textureLod(from, uv + step, lod).rgb;
    }
  }
  return sum / 9.0;
}

vec4 imageAt(vec2 p, float spread) {
  vec3 tone = lookUp(image, imageSize, afloat(p, size / scale), spread);
  float light = dot(tone, LIGHT);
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

// One dot of the letter for a tone, none for 0 and the fullest for 1.
float letter(float tone, vec2 within) {
  float last = float(textureSize(glyphs, 0).x) / GLYPH.x - 1.0;
  float which = floor(clamp(tone, 0.0, 0.999) * (last + 1.0));
  vec2 place = vec2(which * GLYPH.x, 0.0) + floor(within * GLYPH);
  return texelFetch(glyphs, ivec2(place), 0).r;
}

// The letters turn over in slow clusters, as grain does on film.
float boil(vec2 at) {
  float slow = noise(at * 0.16 + vec2(time * 0.4, -time * 0.25));
  return (slow - 0.5) * 0.11 + (hash(at) - 0.5) * 0.03;
}

// Kept near to the page, so that what is written over it is always read. At
// night a bright sky sinks into mist, and by day a dark wood fades to paper.
vec3 graded(vec3 tone) {
  float light = dot(tone, LIGHT);
  vec3 rich = clamp(mix(vec3(light), tone, 1.12), 0.0, 1.0);
  float mist = mix(1.0, 0.24, smoothstep(0.52, 0.94, light));
  vec3 night = vec3(0.042, 0.044, 0.043) + pow(rich, vec3(1.25)) * 0.58 * mist;
  vec3 day = 1.0 - (1.0 - rich) * mix(0.31, 0.46, light);
  return mix(day, night, dark);
}

// Few steps of light, and the hue as it was. Stepping red, green and blue
// each on its own would leave cells of colours that are not in the image.
vec3 stepped(vec3 tone) {
  float light = max(dot(tone, LIGHT), 0.001);
  return tone * (floor(light * 26.0 + 0.5) / 26.0) / light;
}

// The image stays, in flat cells of few colours. The letters only lie on it,
// a shade apart: dense where it is dark, and none where it is bright.
vec3 printed(sampler2D from, vec2 whole, vec2 at, vec2 within, vec2 box, float gain) {
  vec2 centre = (at + 0.5) * box;
  float sway = (cloud(vec2(centre.y / 300.0, time * 0.09)) - 0.5) * 12.0;
  float begun = smoothstep(0.0, 8.0, time);
  vec3 tone = lookUp(from, whole, centre + vec2(sway * begun, 0.0), box.y * 0.6);

  // Any image is brought to the same middle, or a dark one is all letters.
  float middle = dot(textureLod(from, vec2(0.5), 16.0).rgb, LIGHT);
  float lift = clamp(log(0.46) / log(clamp(middle, 0.02, 0.98)), 0.9, 1.35);
  tone = pow(tone, vec3(lift));
  float light = dot(tone, LIGHT);

  vec3 soft = graded(tone);
  vec3 plate = stepped(soft);
  float air = cloud(centre / vec2(520.0, 260.0) + vec2(time * 0.03, 0.0));
  float veil = smoothstep(0.5, 0.85, air) * 0.16;
  float dense = clamp((1.0 - light) * 1.12 - 0.08 + boil(at) - veil, 0.0, 1.0);

  vec3 shade = plate * mix(0.88, 0.62, dark);
  vec3 raised = mix(plate, vec3(0.42), 0.26);
  float deep = smoothstep(0.42, 0.1, light) * dark;
  vec3 drawn = mix(plate, mix(shade, raised, deep), letter(dense * gain, within) * 0.85);
  return mix(drawn, soft, smoothstep(0.8, 0.96, light) * 0.72);
}

// Dithered with letters. They come from the middle outwards, in the order of
// the Bayer matrix, and one image gives way to the next like that.
vec4 written(vec2 p) {
  // A dot of a letter is a whole number of the screen's, or it blurs.
  vec2 box = max(1.0, floor((cell + 1.0) * scale / GLYPH.x + 0.5)) * GLYPH / scale;
  vec2 at = floor(p / box);
  vec2 within = fract(p / box);
  vec2 view = size / scale;
  vec2 off = (at + 0.5) * box / view - 0.5;

  float far = min(length(off * vec2(view.x / view.y, 1.0)) * 0.42, 0.46);
  float turn = far + bayer8(at) * 0.36 + hash(at * 1.7) * 0.08;
  float here = clamp((shown * 1.3 - turn) / 0.3, 0.0, 1.0);

  if (ground != 1) {
    vec4 source = sourceAt((at + 0.5) * box, box.y);
    float dense = clamp(source.a, 0.0, 1.0) * here;
    return vec4(source.rgb, max(letter(dense, within), dense * 0.16));
  }
  bool had = beforeSize.x > 0.0;
  float cover = had ? 1.0 : smoothstep(0.0, 0.2, here);
  float gain = had ? mix(0.45, 1.0, abs(here * 2.0 - 1.0)) : floor(here * 4.0 + 0.5) / 4.0;
  vec3 tone = had && here < 0.5
    ? printed(before, beforeSize, at, within, box, gain)
    : printed(image, imageSize, at, within, box, gain);
  float grain = (hash(floor(p * scale * 0.5)) - 0.5) * 0.02;
  return vec4(tone + grain, cover * (1.0 - dot(off, off) * 0.5));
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
  // What is printed is a third as far from the page as the image would be,
  // so it is as calm with three times as much of it.
  bool calm = effect == 1 && ground == 1;
  float most = calm ? 1.0 - pow(1.0 - strength, 3.0) : strength;
  float cover = clamp(drawn.a, 0.0, 1.0) * most;
  color = vec4(drawn.rgb * cover, cover);
}`

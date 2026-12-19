#version 300 es
precision highp float;

uniform vec2 resolution;
uniform float time;
uniform bool dark;
uniform bool reading;
uniform bool portrait;
uniform sampler2D wind;
uniform sampler2D ridges;
out vec4 pixel;

float field(vec2 p) { return texture(wind, p).r - .5; }
float hash(vec2 p) { return fract(52.982 * fract(dot(p, vec2(.06711056, .00583715)))); }
vec3 tone(vec3 day, vec3 dusk) { return (dark ? dusk : day) / 255.; }

// Sample the same moving front at different scales, from the cloud deck to the trees.
float gust(vec2 p, float t) {
  return field(p * vec2(.72, .5) - vec2(t * .014, 0.)) + .5 * field(p * 1.9 - vec2(t * .025, 0.));
}

float vapor(vec2 p, float t) {
  vec2 q = p * vec2(.8, 2.6) - vec2(.0042 * t, 0.);
  q.y += .105 * field(q * .72 + vec2(.001 * t, .005 * t)) + .047 * gust(p, t);
  float mass = field(q) + .48 * field(q * 2.2 - vec2(t * .005, .003 * t));
  return mass + .18 * field(q * vec2(3., 8.) + vec2(.009 * t, 0.));
}

float stars(vec2 p, float t) {
  vec2 cell = p * 44.;
  vec2 id = floor(cell);
  float n = hash(id);
  vec2 d = fract(cell) - .2 - .6 * vec2(hash(id.yx + 87.), hash(id + 43.));
  float spark = .62 + .24 * sin(t * (1.1 + n) + n * 821.) + .14 * sin(.77 * t + id.x);
  return smoothstep(.80, 1., n) * spark * exp(-dot(d,d) * 300.);
}

// Leave a gap before the last bird. The two sides of the formation recede at different depths.
const vec3 flock[5] = vec3[](
  vec3(0., 0., .88), vec3(-.031, .012, 1.), vec3(-.057, .026, .85),
  vec3(-.019, -.014, .67), vec3(-.104, .036, .72)
);

float birds(vec2 p, float t, float height) {
  float u = mod(t + 5., 93.) / 49.;
  if (u >= 1.) return 0.;
  float x = u * (1.45 - .59*u) - .018;
  vec2 group = p - vec2(x, .514 - .226*sin(3.55*x) - .042*x);
  if (abs(group.x) > .14 || abs(group.y) > .08) return 0.;

  float depth = 1. - .54*u;
  for (int i = 0; i < 5; i++) {
    float k = float(i);
    vec2 q = (group - flock[i].xy * depth) * vec2(1.6, 1.);
    q.y += .003 * sin(t*.74 + k*2.1);
    float scale = max(height / 820., .65) * depth * flock[i].z;
    q *= height / scale;
    if (abs(q.x) > 10. || abs(q.y) > 8.) continue;

    // Two unequal brush marks, pressed together at the root and lifted to a fine point.
    float sweep = abs(q.x) / (q.x < 0. ? 8.5 : 4.5);
    float beat = sin(t*4.3 - k*1.7) * smoothstep(-.45,.7,sin(t*1.3 - k));
    float bank = .14 + .2*sin(t*.85 + k*2.);
    float stroke = (2.5 + 1.9*beat) * sweep * (2.2 - 1.4*sweep) + bank*q.x;
    float weight = .95 * (1. - smoothstep(.05,1.,sweep));
    float ink = clamp(.5 + (weight - abs(q.y + stroke)) * scale, 0., 1.);
    return ink * (1. - smoothstep(.68,1.,sweep)) * (1. - smoothstep(.45,1.,u));
  }
  return 0.;
}

void main() {
  vec2 uv = vec2(gl_FragCoord.x, resolution.y - gl_FragCoord.y) / resolution;
  // In portrait the horizon sits above Topics. Keep the sky in proportion and extend only the foothills.
  float horizon = portrait ? .40 : .70;
  vec2 size = vec2(1.6, 1.) * max(resolution.x/1.6, resolution.y * horizon/.70);
  vec2 p = (uv - vec2(.78, horizon)) * resolution/size + vec2(.78, .70);
  float t = reading ? time * .48 : time;
  float set = 1. - exp(-t / 115.);
  vec2 sun = dark ? vec2(.756 + .014 * set, .679 + .045 * set) : vec2(.747 + .024 * set, .657 + .058 * set);
  float r = length((p-sun)*vec2(1.6,1.));
  float veil = smoothstep(.06, .46, vapor(sun,t));
  float warmth = (1. - .39*veil) * (1. - .17*set);
  float glow = exp(-r*r*(dark ? 49. : 31.)) * warmth;
  vec3 sky;
  if (dark) {
    // Sampled from sunset-dark.webp. Keep the amber band below the charcoal sky.
    sky = mix(vec3(22,28,35), vec3(36,41,48), clamp(p.y/.30,0.,1.));
    sky = mix(sky,vec3(61,52,55),smoothstep(.28,.56,p.y));
    sky = mix(sky,vec3(157,86,69),smoothstep(.52,.72,p.y));
    sky = mix(sky,vec3(232,144,55),glow) / 255.;
    if (p.y < .5) sky += stars(p,time) * (1.-smoothstep(.15,.5,p.y)) * .28;
  } else {
    sky = mix(vec3(198,216,227)/255.,vec3(255,240,222)/255.,smoothstep(-.13,.53,p.y));
    sky = mix(sky,vec3(255,188,132)/255.,smoothstep(.42,.75,p.y));
    sky = mix(sky,vec3(255,232,163)/255.,glow);
    sky += vec3(.09,.08,.045)*exp(-r*17.)*warmth;
  }
  sky = mix(sky,tone(vec3(255,254,225),vec3(253,215,138)),1.-smoothstep(.0425,.044,r));

  if (p.y < .78) {
    float n = vapor(p,t);
    float high = smoothstep(.10,.41,n) * (.14 + .51*smoothstep(.13,.59,p.y));
    float streak = field(p * vec2(.9,10.) - vec2(.0031*t, .002*t) + n*.17);
    float edge = smoothstep(.085,.26,n) * (1.-smoothstep(.24,.42,n));
    vec3 shadow = tone(vec3(208,152,156),vec3(49,44,47));
    vec3 rim = tone(vec3(255,247,213),vec3(212,145,104));
    float gilding = clamp(.14 + .53*smoothstep(.22,.65,p.y) + .6*edge + streak - n + glow*.52,0.,1.);
    vec3 cloud = mix(shadow,rim,gilding);
    float cloudOpacity = dark ? .27 : 1.;
    sky = mix(sky,cloud,high * cloudOpacity);
    sky = mix(sky,rim,.26 * cloudOpacity * smoothstep(.045,.36,streak + .37*n) * smoothstep(.23,.57,p.y));
    if (!reading) sky = mix(sky, tone(vec3(65,56,61),vec3(9,6,17)), birds(p,t,size.y) * (.77 - .38*high));
  }

  if (portrait && uv.y > horizon) {
    p.y = min(.999, .70 + 1.1 * (uv.y - horizon));
  }
  if (p.y > .65) {
    // Two 1920 x 396 strips share one atlas. Fog goes between them, not over the foreground.
    float y = max(0.,(p.y - .67) / .33);
    vec4 far = texture(ridges, vec2(p.x, min(.499, y*.5)));
    float front = gust(p,t);
    vec3 light = tone(vec3(255,220,153),vec3(188,104,64));
    vec3 hill = mix(far.rgb,light,.28*glow) * (1. + .15*front);
    sky = mix(sky,hill,far.a);
    float fog = field(p * vec2(1.2,10.) - vec2(.005*t,0.) + front*.21);
    float bank = 1.-smoothstep(.016,.085,abs(p.y-.75-.044*front));
    sky = mix(sky,tone(vec3(255,231,202),vec3(170,108,84)),bank * smoothstep(-.17,.42,fog) * .53);
    float wave = smoothstep(-.08,.35,front);
    float pine = smoothstep(.8,.97,p.y);
    float rustle = field(vec2(p.x*14. - .14*t,p.y*8. + t*.08));
    float sway = pine * (.0002 + .0019*wave) * (.55 + rustle + .35*sin(3.*t + p.x*23.));
    vec4 near = texture(ridges,vec2(p.x-sway, max(.501,.5+.5*y)));
    vec3 forest = near.rgb * (1. + .14*front + pine*wave*(.12 + .38*rustle));
    forest += (dark ? vec3(.035,.023,.012) : vec3(.11,.065,.027)) * pine * wave * (.55 + rustle);
    sky = mix(sky,forest,near.a);
    if (portrait && uv.y > .55) {
      // Bring the western slopes into the foreground rather than stretching the last row of pines.
      vec4 foothills = texture(ridges, vec2(.02 + uv.x * .51 - sway, .5 + (uv.y - .55) / .9));
      vec3 shade = tone(vec3(55,55,71),vec3(29,31,35)) * (1. + .18*front);
      sky = mix(sky, shade, smoothstep(.61,.67,uv.y));
      vec3 pines = mix(shade,foothills.rgb * vec3(.66,.71,.82),.74);
      sky = mix(sky, pines, foothills.a * smoothstep(.57,.70,uv.y));
    }
  }

  if (reading) {
    float side = smoothstep(.16,.53,abs(uv.x-.5));
    float detail = .42 + .38*side + .15*smoothstep(.77,1.,uv.y);
    // Keep the ink column quiet without erasing the horizon or desaturating the margins.
    vec3 paper = mix(tone(vec3(249,249,247),vec3(29,30,33)),tone(vec3(255,239,221),vec3(37,33,32)),smoothstep(.2,.82,uv.y));
    vec3 pigment = dark ? sky * .76 : mix(sky, vec3(1.,.88,.78),.16);
    sky = mix(paper,pigment,detail);
  }
  pixel = vec4(sky + (hash(gl_FragCoord.xy)-.5)/210.,1.);
}

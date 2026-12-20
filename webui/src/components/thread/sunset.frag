#version 300 es
precision highp float;

uniform vec2 resolution;
uniform float time;
uniform bool dark;
uniform bool reading;
uniform bool portrait;
uniform sampler2D wind;
uniform sampler2D art;
uniform sampler2D layers;
out vec4 pixel;

float field(vec2 p) { return texture(wind, p).r - .5; }
float hash(vec2 p) { return fract(52.982 * fract(dot(p, vec2(.06711056, .00583715)))); }

// Composite a straight color over a premultiplied layer.
vec4 over(vec4 dst, vec3 rgb, float a) {
  float alpha = clamp(a, 0., 1.);
  return vec4(clamp(rgb, 0., 1.) * alpha, alpha) + dst * (1. - alpha);
}

// Sample the same calm moving atmospheric front across the sky and mountain valleys.
float gust(vec2 p, float t) {
  return field(p * vec2(.62, .45) - vec2(t * .0032, 0.)) + .45 * field(p * 1.45 - vec2(t * .0055, 0.));
}

float vapor(vec2 p, float t) {
  vec2 q = p * vec2(.48, 1.55) - vec2(.0016 * t, 0.);
  q.y += .052 * field(q * .68 - vec2(.0007 * t, -.0003 * t)) + .024 * gust(p, t);
  float mass = field(q) + .42 * field(q * vec2(1.75, 1.85) - vec2(t * .0014, .0004 * t));
  return mass + .10 * field(q * vec2(2.6, 4.2) - vec2(.0022 * t, 0.));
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

// Sample twice, towards the sun, to light the edges of the cloud bank.
float duskCloudMass(vec2 p, float t) {
  vec2 q = p * vec2(.24, .78) - vec2(.0006 * t, 0.);
  vec2 drift = vec2(
    field(q * .55 + vec2(-.00035 * t, .00018 * t)),
    field(q * .62 + vec2(.41 + .00022 * t, -.00020 * t))
  );
  float body = field(q + drift * vec2(.12, .07));
  float swell = field(q * vec2(1.45, 1.60) + drift * vec2(.08, .05) - vec2(.00045 * t, 0.));
  return body * .78 + swell * .28;
}

// Soften 4:2:0 WebP sky chroma blocks completely while keeping pinpoint stars untouched.
vec3 deblockSky(vec2 p, vec3 basePx) {
  vec2 s1 = vec2(10. / 1920., 6. / 1200.);
  vec2 s2 = vec2(-6. / 1920., 10. / 1200.);
  vec3 cap = basePx + .035;
  vec3 t1 = min(texture(art, p - s1).rgb, cap);
  vec3 t2 = min(texture(art, p + s1).rgb, cap);
  vec3 t3 = min(texture(art, p - s2).rgb, cap);
  vec3 t4 = min(texture(art, p + s2).rgb, cap);
  vec3 smoothSky = (t1 + t2 + t3 + t4) * .25;
  float isStar = smoothstep(.035, .075, basePx.r - smoothSky.r);
  return mix(smoothSky, basePx, isStar);
}

// Return density and core brightness. Mist collects below a moving ceiling.
vec2 valleyPool(vec2 p, float t, float yCeil, float yFloor, float speed, float scaleX, float phase, float coverage) {
  float env = field(vec2(p.x * (scaleX * .55) - speed * .85 * t + phase, p.y * 1.4 + phase * .37));
  float drift = field(vec2(p.x * (scaleX * .85) - speed * 1.05 * t - phase * .6, p.y * 1.8));
  float billow = field(vec2(p.x * (scaleX * 1.25) - speed * t + phase * 1.2, p.y * 3.4) + drift * vec2(.16, .10));
  float detail = field(vec2(p.x * (scaleX * 2.10) - speed * 1.22 * t - phase * .7, p.y * 5.2) - drift * vec2(.10, .06));

  float raw = env * .64 + billow * .42 + detail * .18;
  float pocket = smoothstep(coverage, coverage + .32, raw);

  float topUndulate = (billow * .55 + drift * .45) * (yFloor - yCeil) * .48;
  float ySoftCeil = mix(yFloor, yCeil, .35 + .65 * pocket) + topUndulate;
  float settled = smoothstep(ySoftCeil, yFloor, p.y);

  float core = smoothstep(.34, .88, pocket * settled);
  float density = clamp(pocket * settled * .46 + core * .62, 0., 1.);
  return vec2(density, core);
}

// Each channel is the coverage of one ridge, ordered from the horizon to the viewer.
// The mask atlas uses the same two strips as the daylight artwork.
vec4 ridgeMasks(vec2 p) {
  float y = max(0., (p.y - .67) / .33);
  vec3 back = texture(layers, vec2(p.x, min(.499, y * .5))).rgb;
  float front = texture(layers, vec2(p.x, max(.501, .5 + .5 * y))).r;
  return vec4(back, front);
}

// Only the part of each ridge not covered by the next one can hold mist.
vec4 valleyMist(vec2 p, vec4 ridges, float halo, float disc, float t, float intro) {
  vec4 mist = vec4(0.);
  if (intro < .001 || p.y < .71) return mist;
  vec3 gap = ridges.xyz * (1. - ridges.yzw);
  if (gap.x > .001 && p.y < .84) {
    vec2 m = valleyPool(p, t, .736, .792, .0012, .85, .11, -.02);
    float a = m.x * (dark ? .54 : .58) * gap.x * (1. - .88 * disc) * intro;
    vec3 veil = (dark ? vec3(194,132,128) : vec3(252,216,188)) / 255.;
    vec3 core = (dark ? vec3(244,182,144) : vec3(255,240,212)) / 255.;
    mist = over(mist, mix(veil, core, clamp(halo * .50 + m.y * .52, 0., 1.)), a);
  }
  if (gap.y > .001 && p.y > .76 && p.y < .89) {
    vec2 m = valleyPool(p, t, .784, .842, .0014, .95, .67, .06);
    float a = m.x * (dark ? .42 : .38) * gap.y * intro;
    vec3 veil = (dark ? vec3(154,104,116) : vec3(236,188,170)) / 255.;
    vec3 core = (dark ? vec3(216,152,134) : vec3(255,226,196)) / 255.;
    mist = over(mist, mix(veil, core, clamp(halo * .45 + m.y * .52, 0., 1.)), a);
  }
  if (gap.z > .001 && p.y > .82 && p.y < .94) {
    vec2 m = valleyPool(p, t, .838, .894, .0016, 1.05, .29, .14);
    float a = m.x * (dark ? .30 : .26) * gap.z * intro;
    vec3 veil = (dark ? vec3(118,92,110) : vec3(210,170,166)) / 255.;
    vec3 core = (dark ? vec3(178,130,130) : vec3(242,206,188)) / 255.;
    mist = over(mist, mix(veil, core, clamp(halo * .40 + m.y * .50, 0., 1.)), a);
  }
  return mist;
}

// Night overlays the CSS artwork; leave the sun and mountain silhouettes in place.
vec4 nightMotion(vec2 px, vec2 size, vec2 p, float t, float intro) {
  vec4 ridges = p.y >= .67 ? ridgeMasks(p) : vec4(0.);
  float skyMask = 1. - ridges.x;

  float sunR = length((p - vec2(.756, .689)) * vec2(1.6, 1.));
  if (sunR < .036 && ridges.x < .001) return vec4(0.);
  float sunDisc = 1. - smoothstep(.036, .056, sunR);
  float sunHalo = exp(-sunR * sunR * 15.);

  vec4 outCol = vec4(0.);

  if (skyMask > .001) {
    vec3 basePx = texture(art, p).rgb;
    float deblockMask = (1. - smoothstep(.60, .68, p.y)) * smoothstep(.055, .10, sunR) * skyMask;
    if (deblockMask > .001) {
      vec3 cleanSky = deblockSky(p, basePx) + (hash(px) - .5) / 220.;
      outCol = over(outCol, cleanSky, deblockMask);
    }
    if (p.y < .40) {
      float star = smoothstep(.24, .42, basePx.r) * skyMask;
      float spark = star * (.10 + .10 * sin(1.8 * t + 30. * hash(floor(p * 128.)))) * intro;
      outCol = over(outCol, vec3(1.), spark);
    }
    if (p.y > .14 && p.y < .75) {
      float n = duskCloudMass(p, t);
      vec2 toSun = normalize(vec2(.756, .689) - p) * vec2(.032, .022);
      float nLit = duskCloudMass(p + toSun, t);
      float belly = smoothstep(-.14, .18, n - nLit);
      float softEdge = smoothstep(.02, .24, n) * (1. - smoothstep(.20, .44, n));

      vec3 shadow = vec3(58., 48., 64.) / 255.;
      vec3 rim = vec3(236., 146., 96.) / 255.;
      float gilding = clamp(.10 + .46 * smoothstep(.24, .64, p.y) + .40 * belly + .24 * softEdge + sunHalo * .50, 0., 1.);
      vec3 cloudCol = mix(shadow, rim, gilding);

      float band = smoothstep(.14, .34, p.y) * (1. - smoothstep(.60, .74, p.y));
      float cloudA = smoothstep(-.08, .32, n) * (.26 + .38 * smoothstep(.20, .60, p.y)) * band * skyMask * (1. - .86 * sunDisc) * intro;
      outCol = over(outCol, cloudCol, cloudA);
    }
    if (!reading && p.y > .15 && p.y < .72) {
      float birdA = birds(p, t, size.y) * .76 * skyMask * intro;
      outCol = over(outCol, vec3(9., 6., 17.) / 255., birdA);
    }
  }

  vec4 mist = valleyMist(p, ridges, sunHalo, sunDisc, t, intro);
  return mist + outCol * (1. - mist.a);
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, resolution.y - gl_FragCoord.y);
  vec2 uv = px / resolution;
  // In portrait the horizon sits above Topics. Keep the sky in proportion and extend only the foothills.
  float horizon = portrait ? .40 : .70;
  vec2 size = vec2(1.6, 1.) * max(resolution.x/1.6, resolution.y * horizon/.70);
  vec2 p = (uv - vec2(.78, horizon)) * resolution/size + vec2(.78, .70);
  float t = reading ? time * .48 : time;
  float intro = smoothstep(0., 1.2, time);
  if (dark) {
    pixel = nightMotion(px, size, p, t, intro);
    return;
  }

  float set = 1. - exp(-t / 115.);
  vec2 sun = vec2(.747 + .024 * set, .657 + .058 * set);
  float r = length((p-sun)*vec2(1.6,1.));
  float veil = smoothstep(.06, .46, vapor(sun,t));
  float warmth = (1. - .39*veil) * (1. - .17*set);
  float glow = exp(-r*r*31.) * warmth;
  vec3 sky = mix(vec3(198,216,227)/255.,vec3(255,240,222)/255.,smoothstep(-.13,.53,p.y));
  sky = mix(sky,vec3(255,188,132)/255.,smoothstep(.42,.75,p.y));
  sky = mix(sky,vec3(255,232,163)/255.,glow);
  sky += vec3(.09,.08,.045)*exp(-r*17.)*warmth;
  sky = mix(sky,vec3(255,254,225)/255.,1.-smoothstep(.0425,.044,r));

  if (p.y < .78) {
    float n = vapor(p,t);
    float high = smoothstep(.10,.41,n) * (.14 + .51*smoothstep(.13,.59,p.y));
    float streak = field(p * vec2(.45,4.2) - vec2(.0014*t, .0004*t) + n*.12);
    float edge = smoothstep(.085,.26,n) * (1.-smoothstep(.24,.42,n));
    vec3 shadow = vec3(208,152,156)/255.;
    vec3 rim = vec3(255,247,213)/255.;
    float gilding = clamp(.14 + .53*smoothstep(.22,.65,p.y) + .6*edge + streak - n + glow*.52,0.,1.);
    vec3 cloud = mix(shadow,rim,gilding);
    sky = mix(sky,cloud,high);
    sky = mix(sky,rim,.24 * smoothstep(.045,.36,streak + .37*n) * smoothstep(.23,.57,p.y));
    if (!reading) sky = mix(sky, vec3(65,56,61)/255., birds(p,t,size.y) * (.77 - .38*high));
  }

  if (portrait && uv.y > horizon) {
    p.y = min(.999, .70 + 1.1 * (uv.y - horizon));
  }
  if (p.y > .65) {
    float y = max(0., (p.y - .67) / .33);
    vec4 far = texture(art, vec2(p.x, min(.499, y * .5)));
    vec4 near = texture(art, vec2(p.x, max(.501, .5 + .5 * y)));
    vec4 ridges = ridgeMasks(p);
    vec3 light = vec3(255,220,153)/255.;
    vec3 hill = mix(far.rgb, light, .24 * glow);
    sky = mix(sky, hill, far.a);

    float sunDisc = 1. - smoothstep(.040, .052, r);
    // Paint the distant valley before the front strip, then its interior valleys.
    if (ridges.y < .999) {
      vec4 outerMist = valleyMist(p, vec4(ridges.xy, 1., 1.), glow, sunDisc, t, 1.);
      sky = outerMist.rgb + sky * (1. - outerMist.a);
    }
    sky = mix(sky, near.rgb, near.a);
    if (near.a > .001 && ridges.w < .999) {
      vec4 innerMist = valleyMist(p, vec4(ridges.x, near.a, ridges.zw), glow, sunDisc, t, 1.);
      sky = innerMist.rgb + sky * (1. - innerMist.a);
    }

    if (portrait && uv.y > .55) {
      // Bring the western slopes into the foreground rather than stretching the last row of pines.
      vec2 footUv = vec2(.02 + uv.x * .51, .5 + (uv.y - .55) / .9);
      vec4 foothills = texture(art, footUv);
      vec3 shade = vec3(55,55,71)/255.;
      sky = mix(sky, shade, smoothstep(.61,.67,uv.y));
      vec3 pines = mix(shade, foothills.rgb * vec3(.66,.71,.82), .74);
      sky = mix(sky, pines, foothills.a * smoothstep(.57,.70,uv.y));
    }
  }

  if (reading) {
    float side = smoothstep(.16,.53,abs(uv.x-.5));
    float detail = .42 + .38*side + .15*smoothstep(.77,1.,uv.y);
    // Keep the ink column quiet without erasing the horizon or desaturating the margins.
    vec3 paper = mix(vec3(249,249,247)/255.,vec3(255,239,221)/255.,smoothstep(.2,.82,uv.y));
    vec3 pigment = mix(sky, vec3(1.,.88,.78),.16);
    sky = mix(paper,pigment,detail);
  }
  pixel = vec4(sky + (hash(gl_FragCoord.xy)-.5)/210.,1.);
}

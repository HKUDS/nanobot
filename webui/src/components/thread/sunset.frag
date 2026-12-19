#version 300 es
precision highp float;

uniform vec2 resolution;
uniform float time;
uniform float cell;
uniform bool dark;
uniform bool reading;
uniform bool portrait;
uniform sampler2D wind;
uniform sampler2D art;
uniform sampler2D cloudsHigh;
uniform sampler2D cloudsValley;
uniform sampler2D ridgeFar;
uniform sampler2D ridgeNear;
out vec4 pixel;

float field(vec2 p) { return texture(wind, p).r - .5; }
float hash(vec2 p) { return fract(52.982 * fract(dot(p, vec2(.06711056, .00583715)))); }
float luma(vec3 c) { return dot(c, vec3(.299, .587, .114)); }

float bayer2(vec2 q) {
  vec2 m = mod(floor(q), 2.);
  return mod(m.x * 2. + m.y * 3., 4.);
}

// 8x8 ordered threshold spanning 64 distinct steps for smooth clustered dot transitions.
float bayer8(vec2 q) {
  return (bayer2(q) * 16. + bayer2(floor(q * .5)) * 4. + bayer2(floor(q * .25))) / 80.;
}

// Premultiplied source-over composition onto the transparent dark-mode overlay.
vec4 over(vec4 dst, vec3 rgb, float a) {
  float alpha = clamp(a, 0., 1.);
  return vec4(clamp(rgb, 0., 1.) * alpha, alpha) + dst * (1. - alpha);
}

float ditherDot(float density, float threshold, vec2 local) {
  vec2 d = abs(local - .5);
  float pin = step(d.x, .27) * step(d.y, .27);
  float weave = max(step(d.x, .27) * step(d.y, .48), step(d.y, .27) * step(d.x, .48));
  float core = smoothstep(threshold - .10, threshold + .14, density);
  float dense = smoothstep(threshold + .18, threshold + .44, density);
  return clamp(core * pin + dense * .55 * (weave - pin), 0., 1.);
}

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

// Night is a premultiplied overlay over the original dark artwork. Sky, sun and ridges stay faithful.
vec4 nightMotion(vec2 px, vec2 uv, vec2 size, vec2 p, float t) {
  vec3 base = texture(art, p).rgb;
  float farA = p.y > .67 ? texture(ridgeFar, p).a : 0.;
  float nearA = p.y > .69 ? texture(ridgeNear, p).a : 0.;
  float skyMask = (1. - farA) * (1. - nearA);
  float valleyMask = 1. - nearA;

  // Fixed screen-space dot grid: cluster density evolves smoothly per cell without random flicker.
  vec2 cellId = floor(px / cell);
  vec2 local = fract(px / cell);
  vec2 cp = p + (.5 - local) * cell / size;
  float threshold = bayer8(cellId);

  float sunR = length((p - vec2(.756, .689)) * vec2(1.6, 1.));
  float sunCore = 1. - smoothstep(.036, .056, sunR);
  float sunHalo = exp(-sunR * sunR * 15.);
  float sunQuiet = 1. - smoothstep(.04, .23, sunR);

  vec4 outCol = vec4(0.);

  // Twinkling pinpoints restricted strictly to stars already painted in the original night sky.
  if (p.y < .40 && skyMask > .001) {
    float star = smoothstep(.24, .42, base.r) * skyMask;
    float spark = star * (.09 + .09 * sin(1.8 * t + 30. * hash(floor(p * 128.))));
    outCol = over(outCol, vec3(1.), spark);
  }

  // Domain-warped wind & slow coherent print-boil field shared by the ordered dither clusters.
  vec2 cw = vec2(
    field(vec2(cp.x * .95 - t * .025, cp.y * 1.9 + t * .014)),
    field(vec2(cp.x * 1.05 + .41 + t * .017, cp.y * 2.1 - t * .019))
  );
  float boil = field(cellId * .026 + vec2(t * .042, -t * .028)) * .34;

  // High clouds: two counter-shearing domain-warped layers that continuously billow, curl and morph.
  if (p.y > .08 && p.y < .78 && skyMask > .001) {
    float cy = (p.y - .12) / .66;
    vec2 q = p * vec2(.85, 1.85);
    vec2 wA = vec2(
      field(q * vec2(.65, .75) + vec2(-t * .016, t * .010)),
      field(q * vec2(.72, .85) + vec2(.37 + t * .012, -t * .014))
    );
    vec2 wB = vec2(
      field(q * vec2(1.55, 1.85) + wA * vec2(.55, .42) + vec2(-t * .031, -t * .013)),
      field(q * vec2(1.70, 1.95) + vec2(-wA.y * .45 + .61 - t * .020, wA.x * .38 + t * .020))
    );
    vec2 flow = wA * vec2(.088, .044) + wB * vec2(.040, .022);

    vec4 c1 = texture(cloudsHigh, vec2(p.x * .90 - t * .011, cy) + flow);
    vec4 c2 = texture(
      cloudsHigh,
      vec2(p.x * 1.24 - t * .021 + .47 - flow.x * .65 + wB.y * .038,
           cy * 1.04 - .02 + flow.y * .75 - wA.x * .030)
    );
    float billow = field(q * vec2(1.10, 1.35) + wA * vec2(.75, .62) + vec2(-t * .024, t * .014))
                 + .52 * field(q * vec2(2.25, 2.75) + wB * vec2(.52, .45) + vec2(-t * .038, -t * .017));
    float condense = smoothstep(-.40, .42, billow);

    float cTexA = clamp(c1.a * (.38 + .88 * condense) + c2.a * (.26 + .66 * (1. - .30 * condense)), 0., .85);
    float cWisp = smoothstep(.16, .58, billow) * smoothstep(.18, .34, p.y) * (1. - smoothstep(.58, .72, p.y)) * .16;
    float cBand = smoothstep(.11, .21, p.y) * (1. - smoothstep(.64, .76, p.y));
    float cloudA = clamp(cTexA * .84 + cWisp, 0., .68) * cBand * skyMask * (1. - .60 * sunCore);

    float wSum = c1.a + c2.a;
    vec3 cRgb = wSum > .01 ? (c1.rgb * c1.a + c2.rgb * c2.a) / wSum : vec3(.78, .50, .36);
    float shade = .36 + .42 * smoothstep(.22, .62, p.y) + .22 * smoothstep(-.20, .42, wB.y + billow * .45);
    vec3 cloudCol = mix(cRgb * vec3(.68, .64, .72), cRgb * (.96 + .16 * sunHalo), shade);

    // Clustered ordered dither across cloud folds and open sky flanks; quiet over the sun halo.
    float cCluster = field(cp * vec2(1.55, 2.9) + cw * vec2(.85, .75) + vec2(-t * .040, t * .017))
                   + .48 * field(cp * vec2(3.1, 4.8) + vec2(cw.y * .55 - t * .060, -cw.x * .50 - t * .025))
                   + boil;
    float flank = .48 + .52 * smoothstep(.10, .42, abs(uv.x - .5));
    float skyEnv = smoothstep(.08, .22, p.y) * (1. - smoothstep(.66, .76, p.y)) * skyMask * (1. - .75 * sunQuiet);
    float cPos = smoothstep(.03, .54, cCluster);
    float cNeg = smoothstep(.03, .54, -cCluster);
    float sLd = ditherDot(clamp(cloudA * 1.18 * (.45 + .75 * cPos) + cPos * .70 * flank * skyEnv, 0., .92), threshold, local);
    float sDd = ditherDot(clamp((cloudA * .95 + .62 * flank * skyEnv) * cNeg, 0., .88), threshold, local);

    outCol = over(outCol, cloudCol, cloudA * (.89 + .17 * sLd - .13 * sDd));
    outCol = over(outCol, base * 1.28 + cloudCol * .24 + .03, sLd * skyEnv * (.16 * cPos * flank + .16 * cloudA));
    outCol = over(outCol, base * .48, sDd * skyEnv * (.17 * cNeg * flank + .15 * cloudA));

    if (!reading) {
      float birdA = birds(p, t, size.y) * .78 * skyMask;
      outCol = over(outCol, vec3(9., 6., 17.) / 255., birdA);
    }
  }

  // Valley mist: flowing ribbons forming and dissipating between far and near ridges, occluded by near.
  if (p.y > .64 && p.y < .87 && valleyMask > .001) {
    float vy = (p.y - .65) / .21;
    vec2 vq = p * vec2(1.25, 5.8);
    vec2 vw1 = vec2(
      field(vq * vec2(.80, .45) + vec2(-t * .026, t * .013)),
      field(vq * vec2(.92, .55) + vec2(.29 + t * .016, -t * .017))
    );
    float vw2x = field(vq * vec2(1.85, .90) + vw1 * vec2(.55, .40) - vec2(t * .045, 0.));

    vec4 v1 = texture(cloudsValley, vec2(p.x * .88 - t * .017 + vw1.x * .10 + vw2x * .045, vy + vw1.y * .14));
    vec4 v2 = texture(cloudsValley, vec2(p.x * 1.36 + t * .010 + .51 - vw1.x * .075 + vw2x * .045, vy * 1.08 - .04 - vw1.y * .12));

    float puff = field(vq * vec2(1.05, .65) + vw1 * vec2(.78, .55) + vec2(-t * .035, t * .013))
               + .52 * field(vq * vec2(2.35, 1.30) + vec2(-vw1.y * .50 - t * .056, t * .019));
    float life = smoothstep(-.30, .36, puff);
    float vBand = smoothstep(.65, .71, p.y) * (1. - smoothstep(.81, .86, p.y));
    float ridgeHug = .26 + .74 * farA;
    float vTex = v1.a * (.30 + .95 * life) + v2.a * (.22 + .74 * life);
    float mistA = clamp(vTex * .72 + smoothstep(.08, .50, puff) * .26 * farA, 0., .66)
                * vBand * ridgeHug * valleyMask * (1. - .78 * sunCore);

    float vwSum = v1.a + v2.a;
    vec3 mistCol = (vwSum > .01 ? (v1.rgb * v1.a + v2.rgb * v2.a) / vwSum : vec3(.79, .47, .37)) * (.94 + .16 * sunHalo);

    float vmCluster = field(cp * vec2(2.0, 5.4) + cw * vec2(.78, .55) + vec2(-t * .046, t * .016))
                    + .45 * field(cp * vec2(4.2, 8.0) + vec2(-cw.y * .48 - t * .072, -t * .022))
                    + boil;
    float vmPos = smoothstep(.02, .50, vmCluster);
    float vmNeg = smoothstep(.02, .50, -vmCluster);
    float vmLd = ditherDot(clamp(mistA * (1.15 + 1.35 * vmPos), 0., .92), threshold, local);
    float vmDd = ditherDot(clamp(mistA * (.65 + 1.25 * vmNeg), 0., .86), threshold, local);

    outCol = over(outCol, mistCol, mistA * (.88 + .18 * vmLd - .12 * vmDd));
    outCol = over(outCol, mistCol * 1.16 + .03, vmLd * mistA * (.18 + .26 * vmPos) * (1. - .65 * sunQuiet));
    outCol = over(outCol, base * .50, vmDd * mistA * (.15 + .22 * vmNeg));
  }

  // Foreground tree canopies: local staggered sway in traveling wind waves while mountain bodies stay fixed.
  if (p.y > .76 && nearA > .001) {
    float l0 = luma(base);
    float lUp1 = luma(texture(art, p - vec2(0., .009)).rgb);
    float lUp2 = luma(texture(art, p - vec2(0., .022)).rgb);
    float lDn1 = luma(texture(art, p + vec2(0., .009)).rgb);
    float lDn2 = luma(texture(art, p + vec2(0., .016)).rgb);

    float fgBoost = 1. + .55 * smoothstep(.87, .96, p.y);
    float drop = fgBoost * (max(lUp1 - l0, 0.) * 4.6 + max(lUp1 - lDn1, 0.) * 4.4 + max(lUp2 - lDn2, 0.) * 5.8);
    float darkPine = 1. - smoothstep(.14, .28, min(l0, lDn2));
    float crown = clamp(drop, 0., 1.) * darkPine * smoothstep(.77, .83, p.y) * nearA;
    float lowCrown = smoothstep(.90, .97, p.y) * clamp(max(lUp2 - lDn2, 0.) * 9. + .28, 0., 1.) * darkPine * nearA;
    crown = max(crown, lowCrown * .90);

    float front = gust(p * vec2(1.15, .55), t * 1.55);
    float cluster = field(vec2(p.x * 10.5 - t * .13, p.y * 5.5 + t * .04));
    float flutter = .44 * sin(t * 2.6 + p.x * 48. + front * 5.8)
                  + .31 * sin(t * 4.2 - p.x * 86. + cluster * 6.2)
                  + .25 * sin(t * 1.45 + p.x * 21.);
    float gustEnv = .48 + .52 * smoothstep(-.32, .40, front);
    float bend = gustEnv * (.42 * front + .58 * flutter) + .22 * cluster;

    float swayX = crown * bend * (.0056 + .0020 * smoothstep(.84, .97, p.y));
    float swayY = abs(swayX) * .28;
    vec3 swayed = texture(art, clamp(p - vec2(swayX, swayY), 0., 1.)).rgb;
    swayed *= 1. + crown * gustEnv * (.06 * front + .08 * cluster);

    outCol = over(outCol, swayed, smoothstep(.02, .22, crown) * nearA);

    // Coherent wind-wave micro-stipple across the dark pine foliage.
    float fWave = field(cp * vec2(2.4, 5.0) + vec2(cw.x * .55 - t * .082, t * .022))
                + .48 * field(cp * vec2(5.2, 8.5) + vec2(-t * .118, -t * .026))
                + boil;
    float fZone = smoothstep(.79, .86, p.y) * darkPine * nearA;
    float fPos = smoothstep(.03, .54, fWave);
    float fNeg = smoothstep(.03, .54, -fWave);
    float fLd = ditherDot(clamp(fPos * .88 * fZone, 0., .90), threshold, local);
    float fDd = ditherDot(clamp(fNeg * .88 * fZone, 0., .90), threshold, local);

    outCol = over(outCol, swayed * 1.58 + .045, fLd * fZone * (.16 + .20 * crown) * fPos);
    outCol = over(outCol, swayed * .40, fDd * fZone * (.18 + .18 * crown) * fNeg);
  }

  return outCol;
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, resolution.y - gl_FragCoord.y);
  vec2 uv = px / resolution;
  // In portrait the horizon sits above Topics. Keep the sky in proportion and extend only the foothills.
  float horizon = portrait ? .40 : .70;
  vec2 size = vec2(1.6, 1.) * max(resolution.x/1.6, resolution.y * horizon/.70);
  vec2 p = (uv - vec2(.78, horizon)) * resolution/size + vec2(.78, .70);
  float t = reading ? time * .48 : time;
  if (dark) {
    pixel = nightMotion(px, uv, size, p, t);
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
    float streak = field(p * vec2(.9,10.) - vec2(.0031*t, .002*t) + n*.17);
    float edge = smoothstep(.085,.26,n) * (1.-smoothstep(.24,.42,n));
    vec3 shadow = vec3(208,152,156)/255.;
    vec3 rim = vec3(255,247,213)/255.;
    float gilding = clamp(.14 + .53*smoothstep(.22,.65,p.y) + .6*edge + streak - n + glow*.52,0.,1.);
    vec3 cloud = mix(shadow,rim,gilding);
    sky = mix(sky,cloud,high);
    sky = mix(sky,rim,.26 * smoothstep(.045,.36,streak + .37*n) * smoothstep(.23,.57,p.y));
    if (!reading) sky = mix(sky, vec3(65,56,61)/255., birds(p,t,size.y) * (.77 - .38*high));
  }

  if (portrait && uv.y > horizon) {
    p.y = min(.999, .70 + 1.1 * (uv.y - horizon));
  }
  if (p.y > .65) {
    // Two 1920 x 396 strips share one atlas. Fog goes between them, not over the foreground.
    float y = max(0.,(p.y - .67) / .33);
    vec4 far = texture(art, vec2(p.x, min(.499, y*.5)));
    float front = gust(p,t);
    vec3 light = vec3(255,220,153)/255.;
    vec3 hill = mix(far.rgb,light,.28*glow) * (1. + .15*front);
    sky = mix(sky,hill,far.a);
    float fog = field(p * vec2(1.2,10.) - vec2(.005*t,0.) + front*.21);
    float bank = 1.-smoothstep(.016,.085,abs(p.y-.75-.044*front));
    sky = mix(sky,vec3(255,231,202)/255.,bank * smoothstep(-.17,.42,fog) * .53);
    float wave = smoothstep(-.08,.35,front);
    float pine = smoothstep(.8,.97,p.y);
    float rustle = field(vec2(p.x*14. - .14*t,p.y*8. + t*.08));
    float sway = pine * (.0002 + .0019*wave) * (.55 + rustle + .35*sin(3.*t + p.x*23.));
    vec4 near = texture(art,vec2(p.x-sway, max(.501,.5+.5*y)));
    vec3 forest = near.rgb * (1. + .14*front + pine*wave*(.12 + .38*rustle));
    forest += vec3(.11,.065,.027) * pine * wave * (.55 + rustle);
    sky = mix(sky,forest,near.a);
    if (portrait && uv.y > .55) {
      // Bring the western slopes into the foreground rather than stretching the last row of pines.
      vec4 foothills = texture(art, vec2(.02 + uv.x * .51 - sway, .5 + (uv.y - .55) / .9));
      vec3 shade = vec3(55,55,71)/255. * (1. + .18*front);
      sky = mix(sky, shade, smoothstep(.61,.67,uv.y));
      vec3 pines = mix(shade,foothills.rgb * vec3(.66,.71,.82),.74);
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

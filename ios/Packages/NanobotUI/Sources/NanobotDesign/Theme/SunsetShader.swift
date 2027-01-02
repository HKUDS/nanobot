import Synchronization
import Metal

/// The WebUI's Sunset shader, `sunset.frag` and the vertex stage in `sunset.ts` (both in
/// `webui/src/components/thread`), ported line for line. Two things differ:
/// - The WebUI's reading mode isn't here. The app keeps one scene behind the window: while a topic is
///   open it runs at half speed under the topic's veil, and `birds` fades the flock out.
/// - The maps arrive premultiplied, so the ridges are laid over as premultiplied colour.
///
/// It's compiled when the scene first moves, as the WebUI compiles its own, so building the app
/// needs no Metal toolchain.
enum SunsetShader {
    static let pixelFormat = MTLPixelFormat.bgra8Unorm

    private static let compiled = Mutex<MTLRenderPipelineState?>(nil)

    /// The pipeline, compiled once and kept for the app's life.
    static func pipeline(device: MTLDevice) throws -> MTLRenderPipelineState {
        try compiled.withLock { compiled in
            if let compiled { return compiled }
            let library = try device.makeLibrary(source: source, options: nil)
            let descriptor = MTLRenderPipelineDescriptor()
            descriptor.vertexFunction = library.makeFunction(name: "sunsetVertex")
            descriptor.fragmentFunction = library.makeFunction(name: "sunsetFragment")
            descriptor.colorAttachments[0].pixelFormat = pixelFormat
            let pipeline = try device.makeRenderPipelineState(descriptor: descriptor)
            compiled = pipeline
            return pipeline
        }
    }

    static let source = """
    #include <metal_stdlib>
    using namespace metal;

    struct SunsetUniforms {
        float2 resolution;
        float time;
        float birds;
        int dark;
        int portrait;
    };

    struct SunsetCorner {
        float4 position [[position]];
        float2 sun [[flat]];
        float warmth [[flat]];
    };

    constexpr sampler tiled(address::repeat, filter::linear);
    constexpr sampler clamped(address::clamp_to_edge, filter::linear);

    static float field(texture2d<float> wind, float2 p) { return wind.sample(tiled, p).r - .5; }
    static float hash(float2 p) { return fract(52.982 * fract(dot(p, float2(.06711056, .00583715)))); }
    static float glslMod(float x, float y) { return x - y * floor(x / y); }

    // Composite a straight color over a premultiplied layer.
    static float4 over(float4 dst, float3 rgb, float a) {
        float alpha = saturate(a);
        return float4(saturate(rgb) * alpha, alpha) + dst * (1. - alpha);
    }

    // Sample the same calm moving atmospheric front across the sky and mountain valleys.
    static float gust(texture2d<float> wind, float2 p, float t) {
        return field(wind, p * float2(.62, .45) - float2(t * .0032, 0.)) + .45 * field(wind, p * 1.45 - float2(t * .0055, 0.));
    }

    static float vapor(texture2d<float> wind, float2 p, float t) {
        float2 q = p * float2(.48, 1.55) - float2(.0016 * t, 0.);
        q.y += .052 * field(wind, q * .68 - float2(.0007 * t, -.0003 * t)) + .024 * gust(wind, p, t);
        float mass = field(wind, q) + .42 * field(wind, q * float2(1.75, 1.85) - float2(t * .0014, .0004 * t));
        return mass + .10 * field(wind, q * float2(2.6, 4.2) - float2(.0022 * t, 0.));
    }

    // Leave a gap before the last bird. The two sides of the formation recede at different depths.
    constant float3 flock[5] = {
        float3(0., 0., .88), float3(-.031, .012, 1.), float3(-.057, .026, .85),
        float3(-.019, -.014, .67), float3(-.104, .036, .72),
    };

    static float birds(float2 p, float t, float height) {
        float u = glslMod(t + 5., 93.) / 49.;
        if (u >= 1.) return 0.;
        float x = u * (1.45 - .59 * u) - .018;
        float2 group = p - float2(x, .514 - .226 * sin(3.55 * x) - .042 * x);
        if (abs(group.x) > .14 || abs(group.y) > .08) return 0.;

        float depth = 1. - .54 * u;
        for (int i = 0; i < 5; i++) {
            float k = float(i);
            float2 q = (group - flock[i].xy * depth) * float2(1.6, 1.);
            q.y += .003 * sin(t * .74 + k * 2.1);
            float scale = max(height / 820., .65) * depth * flock[i].z;
            q *= height / scale;
            if (abs(q.x) > 10. || abs(q.y) > 8.) continue;

            // Two unequal brush marks, pressed together at the root and lifted to a fine point.
            float sweep = abs(q.x) / (q.x < 0. ? 8.5 : 4.5);
            float beat = sin(t * 4.3 - k * 1.7) * smoothstep(-.45, .7, sin(t * 1.3 - k));
            float bank = .14 + .2 * sin(t * .85 + k * 2.);
            float stroke = (2.5 + 1.9 * beat) * sweep * (2.2 - 1.4 * sweep) + bank * q.x;
            float weight = .95 * (1. - smoothstep(.05, 1., sweep));
            float ink = saturate(.5 + (weight - abs(q.y + stroke)) * scale);
            return ink * (1. - smoothstep(.68, 1., sweep)) * (1. - smoothstep(.45, 1., u));
        }
        return 0.;
    }

    // Sample twice, towards the sun, to light the edges of the cloud bank.
    static float duskCloudMass(texture2d<float> wind, float2 p, float t) {
        float2 q = p * float2(.24, .78) - float2(.0006 * t, 0.);
        float2 drift = float2(
            field(wind, q * .55 + float2(-.00035 * t, .00018 * t)),
            field(wind, q * .62 + float2(.41 + .00022 * t, -.00020 * t))
        );
        float body = field(wind, q + drift * float2(.12, .07));
        float swell = field(wind, q * float2(1.45, 1.60) + drift * float2(.08, .05) - float2(.00045 * t, 0.));
        return body * .78 + swell * .28;
    }

    // Soften 4:2:0 WebP sky chroma blocks completely while keeping pinpoint stars untouched.
    static float3 deblockSky(texture2d<float> art, float2 p, float3 basePx) {
        float2 s1 = float2(10. / 1920., 6. / 1200.);
        float2 s2 = float2(-6. / 1920., 10. / 1200.);
        float3 cap = basePx + .035;
        float3 t1 = min(art.sample(clamped, p - s1).rgb, cap);
        float3 t2 = min(art.sample(clamped, p + s1).rgb, cap);
        float3 t3 = min(art.sample(clamped, p - s2).rgb, cap);
        float3 t4 = min(art.sample(clamped, p + s2).rgb, cap);
        float3 smoothSky = (t1 + t2 + t3 + t4) * .25;
        float isStar = smoothstep(.035, .075, basePx.r - smoothSky.r);
        return mix(smoothSky, basePx, isStar);
    }

    // Return density and core brightness. Mist collects below a moving ceiling.
    static float2 valleyPool(texture2d<float> wind, float2 p, float t, float yCeil, float yFloor, float speed,
                             float scaleX, float phase, float coverage) {
        float env = field(wind, float2(p.x * (scaleX * .55) - speed * .85 * t + phase, p.y * 1.4 + phase * .37));
        float drift = field(wind, float2(p.x * (scaleX * .85) - speed * 1.05 * t - phase * .6, p.y * 1.8));
        float billow = field(wind, float2(p.x * (scaleX * 1.25) - speed * t + phase * 1.2, p.y * 3.4) + drift * float2(.16, .10));
        float detail = field(wind, float2(p.x * (scaleX * 2.10) - speed * 1.22 * t - phase * .7, p.y * 5.2) - drift * float2(.10, .06));

        float raw = env * .64 + billow * .42 + detail * .18;
        float pocket = smoothstep(coverage, coverage + .32, raw);

        float topUndulate = (billow * .55 + drift * .45) * (yFloor - yCeil) * .48;
        float ySoftCeil = mix(yFloor, yCeil, .35 + .65 * pocket) + topUndulate;
        float settled = smoothstep(ySoftCeil, yFloor, p.y);

        float core = smoothstep(.34, .88, pocket * settled);
        float density = saturate(pocket * settled * .46 + core * .62);
        return float2(density, core);
    }

    // Each channel is the coverage of one ridge, ordered from the horizon to the viewer.
    // The mask atlas uses the same two strips as the daylight artwork.
    static float4 ridgeMasks(texture2d<float> layers, float2 p) {
        float y = max(0., (p.y - .67) / .33);
        float3 back = layers.sample(clamped, float2(p.x, min(.499, y * .5))).rgb;
        float front = layers.sample(clamped, float2(p.x, max(.501, .5 + .5 * y))).r;
        return float4(back, front);
    }

    // Only the part of each ridge not covered by the next one can hold mist.
    static float4 valleyMist(texture2d<float> wind, bool dark, float2 p, float4 ridges, float halo, float disc,
                             float t, float intro) {
        float4 mist = float4(0.);
        if (intro < .001 || p.y < .71) return mist;
        float3 gap = ridges.xyz * (1. - ridges.yzw);
        if (gap.x > .001 && p.y < .84) {
            float2 m = valleyPool(wind, p, t, .736, .792, .0012, .85, .11, -.02);
            float a = m.x * (dark ? .54 : .58) * gap.x * (1. - .88 * disc) * intro;
            float3 veil = (dark ? float3(194., 132., 128.) : float3(252., 216., 188.)) / 255.;
            float3 core = (dark ? float3(244., 182., 144.) : float3(255., 240., 212.)) / 255.;
            mist = over(mist, mix(veil, core, saturate(halo * .50 + m.y * .52)), a);
        }
        if (gap.y > .001 && p.y > .76 && p.y < .89) {
            float2 m = valleyPool(wind, p, t, .784, .842, .0014, .95, .67, .06);
            float a = m.x * (dark ? .42 : .38) * gap.y * intro;
            float3 veil = (dark ? float3(154., 104., 116.) : float3(236., 188., 170.)) / 255.;
            float3 core = (dark ? float3(216., 152., 134.) : float3(255., 226., 196.)) / 255.;
            mist = over(mist, mix(veil, core, saturate(halo * .45 + m.y * .52)), a);
        }
        if (gap.z > .001 && p.y > .82 && p.y < .94) {
            float2 m = valleyPool(wind, p, t, .838, .894, .0016, 1.05, .29, .14);
            float a = m.x * (dark ? .30 : .26) * gap.z * intro;
            float3 veil = (dark ? float3(118., 92., 110.) : float3(210., 170., 166.)) / 255.;
            float3 core = (dark ? float3(178., 130., 130.) : float3(242., 206., 188.)) / 255.;
            mist = over(mist, mix(veil, core, saturate(halo * .40 + m.y * .50)), a);
        }
        return mist;
    }

    // Night overlays the still artwork; leave the sun and mountain silhouettes in place.
    static float4 nightMotion(texture2d<float> wind, texture2d<float> art, texture2d<float> layers, float2 px,
                              float2 size, float2 p, float t, float intro, float shownBirds) {
        float4 ridges = p.y >= .67 ? ridgeMasks(layers, p) : float4(0.);
        float skyMask = 1. - ridges.x;

        float sunR = length((p - float2(.756, .689)) * float2(1.6, 1.));
        if (sunR < .036 && ridges.x < .001) return float4(0.);
        float sunDisc = 1. - smoothstep(.036, .056, sunR);
        float sunHalo = exp(-sunR * sunR * 15.);

        float4 outCol = float4(0.);

        if (skyMask > .001) {
            float3 basePx = art.sample(clamped, p).rgb;
            float deblockMask = (1. - smoothstep(.60, .68, p.y)) * smoothstep(.055, .10, sunR) * skyMask;
            if (deblockMask > .001) {
                float3 cleanSky = deblockSky(art, p, basePx) + (hash(px) - .5) / 220.;
                outCol = over(outCol, cleanSky, deblockMask);
            }
            if (p.y < .40) {
                float star = smoothstep(.24, .42, basePx.r) * skyMask;
                float spark = star * (.10 + .10 * sin(1.8 * t + 30. * hash(floor(p * 128.)))) * intro;
                outCol = over(outCol, float3(1.), spark);
            }
            if (p.y > .14 && p.y < .75) {
                float n = duskCloudMass(wind, p, t);
                float2 toSun = normalize(float2(.756, .689) - p) * float2(.032, .022);
                float nLit = duskCloudMass(wind, p + toSun, t);
                float belly = smoothstep(-.14, .18, n - nLit);
                float softEdge = smoothstep(.02, .24, n) * (1. - smoothstep(.20, .44, n));

                float3 shadow = float3(58., 48., 64.) / 255.;
                float3 rim = float3(236., 146., 96.) / 255.;
                float gilding = saturate(.10 + .46 * smoothstep(.24, .64, p.y) + .40 * belly + .24 * softEdge + sunHalo * .50);
                float3 cloudCol = mix(shadow, rim, gilding);

                float band = smoothstep(.14, .34, p.y) * (1. - smoothstep(.60, .74, p.y));
                float cloudA = smoothstep(-.08, .32, n) * (.26 + .38 * smoothstep(.20, .60, p.y)) * band * skyMask
                    * (1. - .86 * sunDisc) * intro;
                outCol = over(outCol, cloudCol, cloudA);
            }
            if (shownBirds > 0. && p.y > .15 && p.y < .72) {
                float birdA = birds(p, t, size.y) * .76 * skyMask * intro * shownBirds;
                outCol = over(outCol, float3(9., 6., 17.) / 255., birdA);
            }
        }

        float4 mist = valleyMist(wind, true, p, ridges, sunHalo, sunDisc, t, intro);
        return mist + outCol * (1. - mist.a);
    }

    // The daylight sun and its warmth are the same for every pixel, so they're worked out here.
    vertex SunsetCorner sunsetVertex(uint id [[vertex_id]], constant SunsetUniforms& u [[buffer(0)]],
                                     texture2d<float> wind [[texture(0)]]) {
        float2 p = float2(float((id << 1) & 2), float(id & 2));
        SunsetCorner corner;
        corner.position = float4(p * 2. - 1., 0., 1.);
        corner.sun = float2(0.);
        corner.warmth = 0.;
        if (u.dark != 0) return corner;
        float set = 1. - exp(-u.time / 115.);
        corner.sun = float2(.747 + .024 * set, .657 + .058 * set);
        float veil = smoothstep(.06, .46, vapor(wind, corner.sun, u.time));
        corner.warmth = (1. - .39 * veil) * (1. - .17 * set);
        return corner;
    }

    fragment float4 sunsetFragment(SunsetCorner in [[stage_in]], constant SunsetUniforms& u [[buffer(0)]],
                                   texture2d<float> wind [[texture(0)]], texture2d<float> art [[texture(1)]],
                                   texture2d<float> layers [[texture(2)]]) {
        bool portrait = u.portrait != 0;
        // Metal counts rows from the top, as the WebUI's `px` does.
        float2 px = in.position.xy;
        float2 uv = px / u.resolution;
        // In portrait the horizon sits above Topics. Keep the sky in proportion and extend only the foothills.
        float horizon = portrait ? .40 : .70;
        float2 size = float2(1.6, 1.) * max(u.resolution.x / 1.6, u.resolution.y * horizon / .70);
        float2 p = (uv - float2(.78, horizon)) * u.resolution / size + float2(.78, .70);
        float t = u.time;
        float intro = smoothstep(0., 1.2, u.time);
        if (u.dark != 0) {
            return nightMotion(wind, art, layers, px, size, p, t, intro, u.birds);
        }

        float2 sun = in.sun;
        float r = length((p - sun) * float2(1.6, 1.));
        float warmth = in.warmth;
        float glow = exp(-r * r * 31.) * warmth;
        float3 sky = mix(float3(198., 216., 227.) / 255., float3(255., 240., 222.) / 255., smoothstep(-.13, .53, p.y));
        sky = mix(sky, float3(255., 188., 132.) / 255., smoothstep(.42, .75, p.y));
        sky = mix(sky, float3(255., 232., 163.) / 255., glow);
        sky += float3(.09, .08, .045) * exp(-r * 17.) * warmth;
        sky = mix(sky, float3(255., 254., 225.) / 255., 1. - smoothstep(.0425, .044, r));

        if (p.y < .78) {
            float n = vapor(wind, p, t);
            float high = smoothstep(.10, .41, n) * (.14 + .51 * smoothstep(.13, .59, p.y));
            float streak = field(wind, p * float2(.45, 4.2) - float2(.0014 * t, .0004 * t) + n * .12);
            float edge = smoothstep(.085, .26, n) * (1. - smoothstep(.24, .42, n));
            float3 shadow = float3(208., 152., 156.) / 255.;
            float3 rim = float3(255., 247., 213.) / 255.;
            float gilding = saturate(.14 + .53 * smoothstep(.22, .65, p.y) + .6 * edge + streak - n + glow * .52);
            float3 cloud = mix(shadow, rim, gilding);
            sky = mix(sky, cloud, high);
            sky = mix(sky, rim, .24 * smoothstep(.045, .36, streak + .37 * n) * smoothstep(.23, .57, p.y));
            if (u.birds > 0.) sky = mix(sky, float3(65., 56., 61.) / 255., birds(p, t, size.y) * (.77 - .38 * high) * u.birds);
        }

        if (portrait && uv.y > horizon) {
            p.y = min(.999, .70 + 1.1 * (uv.y - horizon));
        }
        if (p.y > .65) {
            float y = max(0., (p.y - .67) / .33);
            float4 far = art.sample(clamped, float2(p.x, min(.499, y * .5)));
            float4 near = art.sample(clamped, float2(p.x, max(.501, .5 + .5 * y)));
            float4 ridges = ridgeMasks(layers, p);
            float3 light = float3(255., 220., 153.) / 255.;
            // mix(sky, mix(far.rgb, light, .24 * glow), far.a), with `far` premultiplied.
            sky = sky * (1. - far.a) + mix(far.rgb, light * far.a, .24 * glow);

            float sunDisc = 1. - smoothstep(.040, .052, r);
            // Paint the distant valley before the front strip, then its interior valleys.
            if (ridges.y < .999) {
                float4 outerMist = valleyMist(wind, false, p, float4(ridges.xy, 1., 1.), glow, sunDisc, t, 1.);
                sky = outerMist.rgb + sky * (1. - outerMist.a);
            }
            sky = sky * (1. - near.a) + near.rgb;
            if (near.a > .001 && ridges.w < .999) {
                float4 innerMist = valleyMist(wind, false, p, float4(ridges.x, near.a, ridges.zw), glow, sunDisc, t, 1.);
                sky = innerMist.rgb + sky * (1. - innerMist.a);
            }

            if (portrait && uv.y > .55) {
                // Bring the western slopes into the foreground rather than stretching the last row of pines.
                float2 footUv = float2(.02 + uv.x * .51, .5 + (uv.y - .55) / .9);
                float4 foothills = art.sample(clamped, footUv);
                float3 shade = float3(55., 55., 71.) / 255.;
                sky = mix(sky, shade, smoothstep(.61, .67, uv.y));
                // mix(sky, mix(shade, foothills.rgb * tint, .74), foothills.a * s), with `foothills` premultiplied.
                float s = smoothstep(.57, .70, uv.y);
                float3 pines = mix(shade * foothills.a, foothills.rgb * float3(.66, .71, .82), .74);
                sky = sky * (1. - foothills.a * s) + pines * s;
            }
        }

        return float4(sky + (hash(px) - .5) / 210., 1.);
    }
    """
}

import type { FXOptions, FXPlugin, FrostedHandBlendMode } from '../../core/types';

const INTERACTIVE_SELECTOR =
    'a, button, input, textarea, select, option, label, summary, [contenteditable="true"], [role="button"], [role="link"], [data-fx-no-grab]';

const FIXED_DT = 1 / 120;
const MAX_FRAME_DT = 0.05;
// Tall portrait heightfield FBO (3:4.2 ratio) to hold full slender human hand + extended fading forearm
const HEIGHT_FBO_W = 384;
const HEIGHT_FBO_H = 512;

function clamp(v: number, min: number, max: number): number {
    return v < min ? min : v > max ? max : v;
}

function lerp(a: number, b: number, t: number): number {
    return a + (b - a) * t;
}

function normalizeBlendMode(raw: unknown): FrostedHandBlendMode {
    if (raw === 'normal' || raw === 'multiply' || raw === 'exclusion' || raw === 'difference') {
        return raw;
    }
    return 'difference';
}

function isDifferenceBlend(mode: FrostedHandBlendMode): boolean {
    return mode === 'difference' || mode === 'exclusion';
}

function parseHexToRgb(hex: string): [number, number, number] {
    const clean = hex.trim().replace(/^#/, '');
    if (clean.length === 3) {
        const r = parseInt(clean[0] + clean[0], 16);
        const g = parseInt(clean[1] + clean[1], 16);
        const b = parseInt(clean[2] + clean[2], 16);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            return [r / 255, g / 255, b / 255];
        }
    } else if (clean.length === 6) {
        const r = parseInt(clean.slice(0, 2), 16);
        const g = parseInt(clean.slice(2, 4), 16);
        const b = parseInt(clean.slice(4, 6), 16);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            return [r / 255, g / 255, b / 255];
        }
    }
    return [9 / 255, 11 / 255, 15 / 255];
}

function buildNoiseDataUri(): string {
    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">` +
        `<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.88" numOctaves="2" stitchTiles="stitch"/></filter>` +
        `<rect width="128" height="128" filter="url(#n)" opacity="0.46"/>` +
        `</svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

const FROSTED_NOISE_BG = buildNoiseDataUri();

function isPageContainer(el: HTMLElement): boolean {
    if (typeof document === 'undefined') return false;
    return el === document.body || el === document.documentElement;
}

function isScrollableElement(el: HTMLElement): boolean {
    if (typeof window === 'undefined') return false;
    if (isPageContainer(el)) return true;
    const cs = window.getComputedStyle(el);
    const overflowY = cs.overflowY;
    const allowsScroll = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
    return allowsScroll && el.scrollHeight > el.clientHeight + 2;
}

function isInteractiveTarget(target: EventTarget | null, root: HTMLElement): boolean {
    if (!(target instanceof Element)) return false;
    const hit = target.closest(INTERACTIVE_SELECTOR);
    if (!hit) return false;
    return hit !== root && root.contains(hit);
}

// ============================================================================
// WebGL2 Shaders: Realistic Slender Human Hand + Extended Fading Forearm,
// Solid-Occupancy Depth-Modulated Frosted Scattering (Zero Palm Donut Hole),
// Subtle Etched-Glass Contact Edge (minBlur >= 1.8px), Opt-in Micro-Condensation
// ============================================================================

const QUAD_VERT = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2( 3.0, -1.0),
  vec2(-1.0,  3.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

/**
 * Pass 1: Continuous 3D Anatomical Human Hand + Extended Forearm Heightfield
 * baked into a 384x512 portrait mipmapped FBO.
 *
 * Strictly separates SILHOUETTE OCCUPANCY (G) from GLASS-CONTACT DEPTH z(x, y) (R):
 *   R = z(x, y) in [0, 1] — distance behind frosted glass:
 *         0.02..0.10 = fingertips, thumb pad, metacarpal ridge & palm heel (closest to glass)
 *         0.28..0.36 = recessed hollow palmar arch (modest depth — NEVER a white donut hole!)
 *         0.35..1.00 = wrist & extended forearm receding smoothly into deep frost
 *   G = occupancy(x, y) in [0, 1] — SOLID 1.0 across entire palm & fingers, smoothly fading
 *         down the lower forearm only.
 *   B = contactPad(x, y) in [0, 1] — sharpest fingertip/thumb/palm-heel contact regions.
 *   A = 1.0
 */
const HEIGHT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform float uHertz;       // pow(F, 1/3) in [0..1.20]
uniform float uPress;       // raw effective press force [0..1.35]
uniform vec2 uShear;        // stick-slip drag shear (fingertips stick, palm/forearm flex)
uniform sampler2D uCustomTex;
uniform float uCustomMode;  // 0 = built-in 3D slender hand+forearm, 1 = depthMapSrc, 2 = silhouetteSrc
uniform vec2 uCustomAspect; // (texW/texH, 1.0)

float smin(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / max(k, 1e-4);
  return min(a, b) - h * h * k * 0.25;
}

float smax(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / max(k, 1e-4);
  return max(a, b) + h * h * k * 0.25;
}

// Tapered anatomical phalanx / limb capsule: returns vec2(signedDist, elevationH in [0..1])
// Narrower distal taper + organic joint contour (never rubber-glove sausage tubes)
vec2 boneCapsule(
  vec2 p,
  vec2 a,
  vec2 b,
  float ra,
  float rb,
  float hA,
  float hB,
  float domeAmp,
  float tipPad
) {
  vec2 ba = b - a;
  float len2 = max(dot(ba, ba), 1e-5);
  float t = clamp(dot(p - a, ba) / len2, 0.0, 1.0);
  // Subtle human phalanx contour: gentle taper toward distal tip, slight knuckle/pulp fullness
  float contour = 1.0 - 0.04 * sin(t * 3.14159265) - tipPad * 0.06 * smoothstep(0.76, 1.0, t);
  float r = mix(ra, rb, t) * contour;
  float d = length(p - mix(a, b, t));
  float sd = d - r;
  float u = clamp(d / max(r, 1e-4), 0.0, 1.0);
  float dome = sqrt(max(0.0, 1.0 - u * u));
  // Subtle Hertzian crest flattening when pressed against glass
  float flatDome = mix(dome, pow(dome, 0.72), clamp(uHertz * 0.48, 0.0, 0.6));
  float centerH = mix(hA, hB, t) + tipPad * 0.07 * smoothstep(0.58, 0.96, t) * dome;
  float h = clamp(centerH - domeAmp * (1.0 - flatDome), 0.0, 1.0);
  return vec2(sd, h);
}

// Smooth anatomical ellipsoid pad (thenar, hypothenar, palm body)
vec2 softEllip(vec2 p, vec2 center, vec2 radii, float angle, float hPeak, float domeAmp) {
  vec2 q = p - center;
  float c = cos(angle), s = sin(angle);
  q = mat2(c, -s, s, c) * q;
  vec2 rn = q / max(radii, vec2(1e-4));
  float m = length(rn);
  float sd = (m - 1.0) * min(radii.x, radii.y);
  float u = clamp(m, 0.0, 1.0);
  float dome = sqrt(max(0.0, 1.0 - u * u));
  float h = clamp(hPeak - domeAmp * (1.0 - dome), 0.0, 1.0);
  return vec2(sd, h);
}

void main() {
  // Custom grayscale depthMapSrc (1) or alpha silhouetteSrc (2)
  if (uCustomMode > 0.5) {
    // Portrait FBO aspect = 384 / 512 = 0.75
    vec2 fboAspect = vec2(0.75, 1.0);
    vec2 p = (vUv - 0.5) * fboAspect;

    // Gentle Hertzian press micro-splay (~3%) & stick-slip lower-forearm shear
    float scale = 1.0 / (1.0 + uHertz * 0.032);
    vec2 q = p * scale;
    float shearMask = smoothstep(0.18, -0.45, q.y);
    q -= uShear * 0.075 * shearMask;

    // Fit custom texture cleanly inside padded box [0.80] so blur never hits FBO edges
    float targetH = 0.84;
    float targetW = targetH * uCustomAspect.x;
    if (targetW > 0.66) {
      float shrink = 0.66 / targetW;
      targetW *= shrink;
      targetH *= shrink;
    }
    vec2 texUv = vec2(q.x / max(targetW, 1e-4), q.y / max(targetH, 1e-4)) + 0.5;
    if (texUv.x < 0.0 || texUv.x > 1.0 || texUv.y < 0.0 || texUv.y > 1.0) {
      fragColor = vec4(1.0, 0.0, 0.0, 1.0);
      return;
    }

    vec4 tex = texture(uCustomTex, vec2(texUv.x, 1.0 - texUv.y));
    if (uCustomMode < 1.5) {
      // Grayscale heightmap: bright (1.0) = closest to glass, dark -> receding forearm / bg
      float lum = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
      float h = lum * tex.a;
      // Solid silhouette occupancy across fingers/palm; fades smoothly along bottom forearm
      float forearmEndFade = smoothstep(0.0, 0.14, texUv.y);
      float occ = smoothstep(0.035, 0.15, h) * forearmEndFade;
      // Clamp interior palm depth modestly so there is NEVER a white donut hole inside the palm
      float zDepth = clamp(1.0 - h, 0.02, 0.98);
      // Map forearm vertical drop smoothly toward deep frost
      float forearmRecede = smoothstep(0.36, 0.02, texUv.y);
      zDepth = clamp(max(zDepth, forearmRecede * 0.88), 0.02, 1.0);
      float pad = smoothstep(0.20, 0.04, zDepth) * occ;
      fragColor = vec4(zDepth, occ, pad, 1.0);
    } else {
      // Custom alpha silhouette PNG/SVG: solid occupancy + smooth wrist-to-tip depth gradient
      float occ = tex.a;
      float forearmFade = smoothstep(0.0, 0.18, texUv.y);
      float zDepth = mix(0.82, 0.08, smoothstep(0.04, 0.72, texUv.y));
      float pad = smoothstep(0.22, 0.08, zDepth) * occ;
      fragColor = vec4(zDepth, occ * mix(0.25, 1.0, forearmFade), pad, 1.0);
    }
    return;
  }

  // ==========================================================================
  // Built-in Slender Human Right Hand + Extended Fading Forearm (Zero-Asset)
  // Coordinate system: portrait [-1.05..1.05] x [-1.85..0.95] (palm centered ~ y=0.05)
  // ==========================================================================
  vec2 p = vec2((vUv.x - 0.5) * 2.10, (vUv.y - 0.5) * 2.80 - 0.36);

  // Stick-slip drag shear: fingertips grip glass while palm & forearm trail slightly
  float shearMask = smoothstep(0.28, -0.78, p.y);
  p -= uShear * 0.11 * shearMask;

  // Natural relaxed ergonomic forearm entry angle (~-6 deg)
  float ang0 = -0.105;
  float ca = cos(ang0), sa = sin(ang0);
  p = mat2(ca, -sa, sa, ca) * p;

  // Relaxed (hover) -> gently pressed & slightly splayed (press) micro-pose (~3% spread)
  float splay = 0.030 * uHertz;
  float padFlat = 1.0 + 0.065 * uHertz;

  // ---- 1. SLENDER NATURALLY TAPERED FINGERS (narrow realistic inter-finger gaps!) ----
  // Thumb: emerges organically from lower-left thenar curve (~34 deg angle, slender & natural)
  vec2 th0 = vec2(-0.24, -0.16);
  vec2 th1 = vec2(-0.43, -0.01) + vec2(-splay * 0.9, splay * 0.15);
  vec2 th2 = vec2(-0.56, 0.145) + vec2(-splay * 1.35, splay * 0.35);
  vec2 cTh1 = boneCapsule(p, th0, th1, 0.078 * padFlat, 0.064 * padFlat, 0.86, 0.85, 0.12, 0.0);
  vec2 cTh2 = boneCapsule(p, th1, th2, 0.063 * padFlat, 0.049 * padFlat, 0.85, 0.96, 0.12, 1.0);

  // Index finger: slender, close to middle finger, gentle ergonomic curve
  vec2 ix0 = vec2(-0.185, 0.15);
  vec2 ix1 = vec2(-0.228, 0.445) + vec2(-splay * 0.70, splay * 0.30);
  vec2 ix2 = vec2(-0.242, 0.725) + vec2(-splay * 1.05, splay * 0.65);
  vec2 cIx1 = boneCapsule(p, ix0, ix1, 0.062 * padFlat, 0.053 * padFlat, 0.84, 0.80, 0.12, 0.0);
  vec2 cIx2 = boneCapsule(p, ix1, ix2, 0.052 * padFlat, 0.041 * padFlat, 0.80, 0.98, 0.11, 1.0);

  // Middle finger: longest, slender, centered axis
  vec2 md0 = vec2(-0.042, 0.18);
  vec2 md1 = vec2(-0.044, 0.505) + vec2(-splay * 0.12, splay * 0.40);
  vec2 md2 = vec2(-0.036, 0.825) + vec2(-splay * 0.18, splay * 0.75);
  vec2 cMd1 = boneCapsule(p, md0, md1, 0.064 * padFlat, 0.055 * padFlat, 0.85, 0.81, 0.12, 0.0);
  vec2 cMd2 = boneCapsule(p, md1, md2, 0.054 * padFlat, 0.042 * padFlat, 0.81, 0.99, 0.11, 1.0);

  // Ring finger: naturally close to middle finger, slender taper
  vec2 rg0 = vec2(0.098, 0.16);
  vec2 rg1 = vec2(0.132, 0.475) + vec2(splay * 0.48, splay * 0.32);
  vec2 rg2 = vec2(0.162, 0.755) + vec2(splay * 0.82, splay * 0.65);
  vec2 cRg1 = boneCapsule(p, rg0, rg1, 0.060 * padFlat, 0.051 * padFlat, 0.84, 0.79, 0.12, 0.0);
  vec2 cRg2 = boneCapsule(p, rg1, rg2, 0.050 * padFlat, 0.039 * padFlat, 0.79, 0.97, 0.11, 1.0);

  // Pinky finger: tucked naturally closer to ring finger, delicate slender taper
  vec2 pk0 = vec2(0.225, 0.085);
  vec2 pk1 = vec2(0.295, 0.315) + vec2(splay * 0.85, splay * 0.22);
  vec2 pk2 = vec2(0.358, 0.535) + vec2(splay * 1.25, splay * 0.48);
  vec2 cPk1 = boneCapsule(p, pk0, pk1, 0.052 * padFlat, 0.044 * padFlat, 0.82, 0.77, 0.11, 0.0);
  vec2 cPk2 = boneCapsule(p, pk1, pk2, 0.043 * padFlat, 0.034 * padFlat, 0.77, 0.94, 0.10, 1.0);

  // ---- 2. PROPORTIONED PALM, METACARPAL RIDGE & EXTENDED TAPERED FOREARM ----
  vec2 palmBody = softEllip(p, vec2(0.015, -0.085), vec2(0.275 * padFlat, 0.295), -0.04, 0.78, 0.14);
  vec2 metaPad = boneCapsule(p, vec2(-0.18, 0.11), vec2(0.215, 0.055), 0.088 * padFlat, 0.078 * padFlat, 0.91, 0.89, 0.12, 0.0);
  vec2 thenar = softEllip(p, vec2(-0.155, -0.205), vec2(0.145 * padFlat, 0.185 * padFlat), 0.36, 0.93, 0.14);
  vec2 hypothenar = softEllip(p, vec2(0.188, -0.185), vec2(0.112 * padFlat, 0.205 * padFlat), -0.16, 0.92, 0.14);
  vec2 thumbWeb = softEllip(p, vec2(-0.265, -0.015), vec2(0.085, 0.080), 0.52, 0.76, 0.12);
  vec2 wristNarrow = boneCapsule(p, vec2(0.01, -0.34), vec2(0.045, -0.62), 0.158, 0.148, 0.72, 0.54, 0.14, 0.0);
  // Extended tapered forearm (~50% of total silhouette height) receding continuously into frost
  vec2 forearm = boneCapsule(p, vec2(0.045, -0.60), vec2(0.145, -1.72), 0.148, 0.205, 0.54, 0.04, 0.16, 0.0);

  // ---- 3. CLEAN ANATOMICAL UNION (SOLID OCCUPANCY) ----
  float sd = cTh1.x;
  sd = smin(sd, cTh2.x, 0.022);
  sd = smin(sd, cIx1.x, 0.018);
  sd = smin(sd, cIx2.x, 0.018);
  sd = smin(sd, cMd1.x, 0.018);
  sd = smin(sd, cMd2.x, 0.018);
  sd = smin(sd, cRg1.x, 0.018);
  sd = smin(sd, cRg2.x, 0.018);
  sd = smin(sd, cPk1.x, 0.018);
  sd = smin(sd, cPk2.x, 0.016);
  sd = smin(sd, palmBody.x, 0.055);
  sd = smin(sd, metaPad.x, 0.048);
  sd = smin(sd, thenar.x, 0.062);
  sd = smin(sd, hypothenar.x, 0.058);
  sd = smin(sd, thumbWeb.x, 0.050);
  sd = smin(sd, wristNarrow.x, 0.070);
  sd = smin(sd, forearm.x, 0.085);

  // Smooth elevation height h in [0..1] (1.0 = touching glass, 0.0 = deep behind frost)
  float h = 0.0;
  h = smax(h, palmBody.y * smoothstep(0.03, -0.02, palmBody.x), 0.05);
  h = smax(h, metaPad.y * smoothstep(0.03, -0.02, metaPad.x), 0.05);
  h = smax(h, thenar.y * smoothstep(0.03, -0.02, thenar.x), 0.05);
  h = smax(h, hypothenar.y * smoothstep(0.03, -0.02, hypothenar.x), 0.05);
  h = smax(h, thumbWeb.y * smoothstep(0.03, -0.02, thumbWeb.x), 0.05);
  h = smax(h, wristNarrow.y * smoothstep(0.03, -0.02, wristNarrow.x), 0.06);
  h = smax(h, forearm.y * smoothstep(0.04, -0.02, forearm.x), 0.06);
  h = smax(h, cTh1.y * smoothstep(0.02, -0.015, cTh1.x), 0.04);
  h = smax(h, cTh2.y * smoothstep(0.02, -0.015, cTh2.x), 0.04);
  h = smax(h, cIx1.y * smoothstep(0.02, -0.015, cIx1.x), 0.035);
  h = smax(h, cIx2.y * smoothstep(0.02, -0.015, cIx2.x), 0.035);
  h = smax(h, cMd1.y * smoothstep(0.02, -0.015, cMd1.x), 0.035);
  h = smax(h, cMd2.y * smoothstep(0.02, -0.015, cMd2.x), 0.035);
  h = smax(h, cRg1.y * smoothstep(0.02, -0.015, cRg1.x), 0.035);
  h = smax(h, cRg2.y * smoothstep(0.02, -0.015, cRg2.x), 0.035);
  h = smax(h, cPk1.y * smoothstep(0.02, -0.015, cPk1.x), 0.035);
  h = smax(h, cPk2.y * smoothstep(0.02, -0.015, cPk2.x), 0.035);

  // ---- 4. MODEST PALMAR ARCH RECESSION (z_palmCenter ≈ 0.30..0.36 — NEVER A WHITE DONUT HOLE!) ----
  vec2 archPos = (p - vec2(0.012, -0.105)) / vec2(0.155, 0.145);
  float archMask = exp(-dot(archPos, archPos) * 1.25);
  // Modest ~0.16 elevation dip so palm center sits at h ≈ 0.65 (z ≈ 0.35), staying solid dark-grey!
  h = max(0.0, h - 0.165 * archMask);

  // Convert elevation h -> glass-contact depth z(x, y) where 0.0 = touching glass, 1.0 = deep frost
  float forearmDepthRamp = smoothstep(-0.34, -1.58, p.y);
  float zDepth = clamp(max(1.0 - h, mix(0.0, 0.98, forearmDepthRamp)), 0.02, 1.0);

  // SOLID silhouette occupancy across the ENTIRE hand & palm (zero hole!), tapering ONLY along the receding forearm!
  float forearmAlphaFade = smoothstep(-1.68, -0.52, p.y);
  float occ = smoothstep(0.016, -0.012, sd) * forearmAlphaFade;

  // Sharpest contact pads mask (fingertips, thumb pad, thenar & hypothenar heels)
  float padMask = 0.0;
  padMask = max(padMask, exp(-dot((p - th2) / 0.068, (p - th2) / 0.068)));
  padMask = max(padMask, exp(-dot((p - ix2) / 0.056, (p - ix2) / 0.056)));
  padMask = max(padMask, exp(-dot((p - md2) / 0.058, (p - md2) / 0.058)));
  padMask = max(padMask, exp(-dot((p - rg2) / 0.054, (p - rg2) / 0.054)));
  padMask = max(padMask, exp(-dot((p - pk2) / 0.048, (p - pk2) / 0.048)));
  padMask = max(padMask, exp(-dot((p - vec2(-0.155, -0.205)) / vec2(0.11, 0.14), (p - vec2(-0.155, -0.205)) / vec2(0.11, 0.14))) * 0.78);
  padMask = max(padMask, exp(-dot((p - vec2(0.188, -0.185)) / vec2(0.09, 0.15), (p - vec2(0.188, -0.185)) / vec2(0.09, 0.15))) * 0.74);
  float contactPad = clamp(padMask * occ, 0.0, 1.0);

  fragColor = vec4(zDepth, occ, contactPad, 1.0);
}`;

/**
 * Pass 2: Opt-in Subtle Warm Condensation Imprint FBO (default OFF).
 * Strictly limited to sharpest pressed contact pads (z < 0.14 at high force),
 * capped <= 0.10 final density, and rapidly evaporated (tau ≈ 0.65s) — zero muddy smudge.
 */
const COND_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPrevCond;
uniform sampler2D uHeightTex;
uniform float uClear;
uniform float uDecay;
uniform vec2 uResolution;
uniform vec2 uHandPos;
uniform float uHandSize;
uniform float uAngle;
uniform vec2 uTilt3D;
uniform float uPress;
uniform float uHertz;
uniform float uPresence;
uniform float uDragSpeed;

vec2 toHandUv(vec2 fragPx) {
  vec2 d = fragPx - uHandPos;
  d.y = -d.y;
  float c = cos(-uAngle), s = sin(-uAngle);
  d = mat2(c, -s, s, c) * d;
  float persp = clamp(1.0 + (d.x * uTilt3D.x + d.y * uTilt3D.y) / max(uHandSize * 2.4, 1.0), 0.78, 1.28);
  d /= persp;
  float scale = mix(0.95, 1.04, clamp(uPress, 0.0, 1.0));
  // Portrait FBO aspect (384 / 512 = 0.75); shift palm slightly upward so forearm extends cleanly below cursor
  float wPx = uHandSize * scale * 1.48;
  float hPx = wPx * (512.0 / 384.0);
  vec2 uv = vec2(d.x / wPx, (d.y - hPx * 0.05) / hPx) + 0.5;
  return uv;
}

void main() {
  if (uClear > 0.5) {
    fragColor = vec4(0.0);
    return;
  }

  vec2 texel = 1.0 / max(uResolution * 0.5, vec2(1.0));
  float prev = texture(uPrevCond, vUv).r * 0.68
    + (texture(uPrevCond, vUv + vec2(texel.x, 0.0)).r
     + texture(uPrevCond, vUv - vec2(texel.x, 0.0)).r
     + texture(uPrevCond, vUv + vec2(0.0, texel.y)).r
     + texture(uPrevCond, vUv - vec2(0.0, texel.y)).r) * 0.08;

  // Quantization-safe decay reaches exact 0.0 cleanly for 0% idle CPU
  float nextCond = max(0.0, prev * uDecay - 0.004);

  // Stamp ONLY sharpest contact pads (z < 0.14) when firmly pressed & not whipping fast across glass
  float stillFactor = smoothstep(520.0, 80.0, uDragSpeed);
  if (uPress > 0.55 && uPresence > 0.1 && stillFactor > 0.05) {
    vec2 fragPx = vec2(vUv.x * uResolution.x, (1.0 - vUv.y) * uResolution.y);
    vec2 huv = toHandUv(fragPx);
    if (huv.x > 0.02 && huv.x < 0.98 && huv.y > 0.02 && huv.y < 0.98) {
      vec3 s = textureLod(uHeightTex, huv, 0.8).rgb;
      float zDepth = s.r;
      float occ = s.g;
      float pad = s.b;
      float contact = smoothstep(0.16, 0.04, zDepth) * occ * smoothstep(0.18, 0.72, pad);
      float stamp = contact * smoothstep(0.55, 1.0, uPress) * stillFactor * uPresence * 0.85;
      nextCond = max(nextCond, stamp);
    }
  }

  fragColor = vec4(clamp(nextCond, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;

/**
 * Pass 3: Unified Per-Pixel Optical Frosted-Glass Scattering Display Shader.
 *
 * ZERO palm donut hole & ZERO harsh vector #000 cutout:
 * - Every pixel is produced by a single centered 28-tap Vogel-disc optical scatter integral
 *   over the solid silhouette occupancy (G) modulated strictly by glass-contact depth z(x, y) (R).
 * - Enforces subtle etched-glass minimum diffusion (minBlur >= 1.9px) even at full press.
 * - Fingertips & palm heel hit darkest/sharpest optical focus (~2.0px, density ~0.91),
 *   hollow palm center stays a rich slightly softer dark-grey shadow (~5.5px, density ~0.82),
 *   and the extended forearm dissolves organically into frosted mist.
 */
const DISPLAY_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uHeightTex;
uniform sampler2D uCondTex;
uniform vec2 uResolution;
uniform vec2 uHandPos;
uniform float uHandSize;
uniform float uAngle;
uniform vec2 uTilt3D;
uniform float uPress;
uniform float uHertz;
uniform float uPresence;
uniform float uIdleBlur;
uniform float uPressBlur;
uniform float uIdleOpacity;
uniform float uPressOpacity;
uniform float uFrostDepth;
uniform float uUseCond;
uniform float uIsDiffMode;
uniform vec3 uHandColor;

float hash21(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

vec2 toHandUv(vec2 fragPx, out float perspScale) {
  vec2 d = fragPx - uHandPos;
  d.y = -d.y;
  float c = cos(-uAngle), s = sin(-uAngle);
  d = mat2(c, -s, s, c) * d;
  float persp = clamp(1.0 + (d.x * uTilt3D.x + d.y * uTilt3D.y) / max(uHandSize * 2.4, 1.0), 0.78, 1.28);
  perspScale = persp;
  d /= persp;
  float scale = mix(0.95, 1.04, clamp(uPress, 0.0, 1.0));
  float wPx = uHandSize * scale * 1.48;
  float hPx = wPx * (512.0 / 384.0);
  // Palm sits centered on cursor while extended forearm trails naturally below
  return vec2(d.x / wPx, (d.y - hPx * 0.05) / hPx) + 0.5;
}

void main() {
  vec2 fragPx = vec2(vUv.x * uResolution.x, (1.0 - vUv.y) * uResolution.y);

  // Subtle opt-in condensation imprint (strictly capped <= 0.10 — never a muddy smudge)
  float condVal = uUseCond > 0.5 ? texture(uCondTex, vUv).r : 0.0;

  float perspScale = 1.0;
  vec2 huv = toHandUv(fragPx, perspScale);
  float fineGrain = hash21(floor(gl_FragCoord.xy)) - 0.5;

  float handDensity = 0.0;

  // Tight bounding box with generous blur margin
  if (uPresence > 0.005 && huv.x > -0.16 && huv.x < 1.16 && huv.y > -0.14 && huv.y < 1.14) {
    float pSmooth = smoothstep(0.0, 1.0, clamp(uPress, 0.0, 1.15));

    // Convert pixel blur budgets into anisotropic portrait UV radii
    float wPx = uHandSize * mix(0.95, 1.04, clamp(uPress, 0.0, 1.0)) * 1.48 * perspScale;
    float hPx = wPx * (512.0 / 384.0);
    vec2 uvPerPx = vec2(1.0 / max(wPx, 1.0), 1.0 / max(hPx, 1.0));

    // Enforce authentic etched-glass minimum diffusion (~2.0px) even at full press — zero flat vector cutout!
    float minEtchedBlurPx = max(uPressBlur, 1.9);
    // Max gather radius adapts smoothly between hover mist and pressed focus
    float baseHoverBlurPx = max(uIdleBlur, 6.0) * uFrostDepth;
    float maxScatterPx = mix(baseHoverBlurPx * 1.38, max(minEtchedBlurPx * 2.2, baseHoverBlurPx * 1.15), pSmooth);
    vec2 maxRadiusUv = clamp(maxScatterPx * uvPerPx, vec2(0.012), vec2(0.18));

    // 28-tap Golden-Angle Vogel Disc centered optical scattering (zero sideways offset shadow!)
    const int TAPS = 28;
    const float GOLDEN_ANGLE = 2.39996323;
    float rotJitter = hash21(floor(gl_FragCoord.xy * 0.5)) * 6.2831853;

    float accumOcc = 0.0;
    float accumWeight = 0.0;
    float accumNear = 0.0;

    for (int i = 0; i < TAPS; i++) {
      float fi = (float(i) + 0.5) / float(TAPS);
      float rNorm = sqrt(fi);
      float theta = float(i) * GOLDEN_ANGLE + rotJitter;
      vec2 dir = vec2(cos(theta), sin(theta));
      vec2 offsetUv = dir * (rNorm * maxRadiusUv);
      vec2 q = huv + offsetUv;

      // Gentle mip LOD proportional to ring radius prevents band artifacts in deep mist
      float tapLod = clamp(rNorm * mix(2.8, 2.2, pSmooth) * uFrostDepth, 0.0, 3.2);
      vec3 s = (q.x >= 0.0 && q.x <= 1.0 && q.y >= 0.0 && q.y <= 1.0)
        ? textureLod(uHeightTex, q, tapLod).rgb
        : vec3(1.0, 0.0, 0.0);

      float zq = s.r;   // 0.02 = fingertip/palm-heel, 0.33 = palm center, 0.35..1.0 = forearm
      float oq = s.g;   // solid 1.0 across hand & palm, tapering down lower forearm

      // Per-pixel glass separation:
      //   Hover (pSmooth=0): whole hand sits ~0.62..1.0 behind glass -> soft cohesive frost shadow
      //   Press (pSmooth=1): fingertips/heel hit dist ≈ 0 -> sigma ≈ minEtchedBlurPx (~2.0px),
      //                      palm arch sits at dist ≈ 0.28 -> sigma ≈ ~6px (solid rich dark-grey!),
      //                      forearm ramps dist 0.35..1.0 -> blooms smoothly into frost!
      float hoverOffset = mix(0.66, 0.0, pSmooth);
      float dist = clamp(zq + hoverOffset - 0.05 * uHertz, 0.0, 1.25);

      float sigmaPx = minEtchedBlurPx + dist * max(baseHoverBlurPx - minEtchedBlurPx, 2.5) * 1.18;
      vec2 offsetPx = offsetUv / uvPerPx;
      float r2Px = dot(offsetPx, offsetPx);
      float gauss = exp(-r2Px / max(2.0 * sigmaPx * sigmaPx, 1.0));

      // Gentle depth-modulated shadow richness:
      //   Fingertips/heel (dist=0): 1.00
      //   Hollow palm arch (dist=0.30): 0.87 (rich dark-grey — ZERO white donut hole!)
      //   Deep forearm (dist=0.95): 0.34 (fades smoothly into frosted mist)
      float depthTone = mix(1.0, 0.32, smoothstep(0.06, 1.05, dist));

      accumOcc += oq * gauss * depthTone;
      accumNear += oq * gauss * smoothstep(0.32, 0.04, dist);
      accumWeight += gauss;
    }

    float scattered = accumOcc / max(accumWeight, 1e-4);
    float nearContact = accumNear / max(accumWeight, 1e-4);

    // Base shadow opacity smoothly transitions hover (0.45) -> pressed (0.91),
    // with subtle extra optical depth on the closest fingertip & palm-heel contact pads
    float baseOpacity = mix(uIdleOpacity, uPressOpacity * 0.90, pSmooth);
    float padEnrich = nearContact * 0.085 * pSmooth * clamp(uHertz, 0.0, 1.15);
    float rawDensity = clamp(scattered * baseOpacity + padEnrich, 0.0, 0.94);

    // Subtle micro-etched frosted-glass grain (keeps pressed hand feeling behind etched glass, never flat #000)
    float grainAmp = (0.012 + 0.016 * nearContact) * smoothstep(0.04, 0.35, rawDensity);
    handDensity = clamp((rawDensity + fineGrain * grainAmp) * uPresence, 0.0, 0.94);
  }

  // Strictly capped subtle warm condensation imprint (<= 0.095)
  float condDensity = clamp(condVal * 0.095, 0.0, 0.095) * smoothstep(0.05, 0.35, condVal);
  float totalDensity = clamp(max(handDensity, condDensity), 0.0, 0.94);

  if (totalDensity < 0.002) {
    fragColor = vec4(0.0);
    return;
  }

  if (uIsDiffMode > 0.5) {
    // Premultiplied white ink -> in mix-blend-mode: difference:
    //   Light frosted glass -> rich sculptural shadowed human hand
    //   Dark editorial typography -> crisp white inverted text
    fragColor = vec4(vec3(totalDensity), totalDensity);
  } else {
    fragColor = vec4(uHandColor * totalDensity, totalDensity);
  }
}`;

interface WebGLFrostedRenderer {
    resize(cssWidth: number, cssHeight: number): void;
    loadCustomImage(url: string, isDepthMap: boolean): void;
    clearCustomImage(): void;
    markHeightDirty(): void;
    clearCondensation(): void;
    render(params: {
        handX: number;
        handY: number;
        handSize: number;
        angleRad: number;
        tiltX: number;
        tiltY: number;
        shearX: number;
        shearY: number;
        press: number;
        hertz: number;
        presence: number;
        dragSpeed: number;
        idleBlur: number;
        pressBlur: number;
        idleOpacity: number;
        pressOpacity: number;
        frostDepth: number;
        useCondensation: boolean;
        condDecay: number;
        clearCond: boolean;
        isDiffMode: boolean;
        handRgb: [number, number, number];
        needsHeightBake: boolean;
    }): void;
    destroy(): void;
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.warn('[FluxFX frosted-hand] Shader compile error:', gl.getShaderInfoLog(sh));
        gl.deleteShader(sh);
        return null;
    }
    return sh;
}

function linkProgram(gl: WebGL2RenderingContext, vs: WebGLShader, fs: WebGLShader): WebGLProgram | null {
    const prog = gl.createProgram();
    if (!prog) return null;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.warn('[FluxFX frosted-hand] Program link error:', gl.getProgramInfoLog(prog));
        gl.deleteProgram(prog);
        return null;
    }
    return prog;
}

function createFboTex(
    gl: WebGL2RenderingContext,
    w: number,
    h: number,
    mipmapped: boolean
): { tex: WebGLTexture; fbo: WebGLFramebuffer } | null {
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) return null;

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(
        gl.TEXTURE_2D,
        gl.TEXTURE_MIN_FILTER,
        mipmapped ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    if (status !== gl.FRAMEBUFFER_COMPLETE) {
        gl.deleteTexture(tex);
        gl.deleteFramebuffer(fbo);
        return null;
    }
    return { tex, fbo };
}

function createWebGLRenderer(canvas: HTMLCanvasElement, onAssetReady: () => void): WebGLFrostedRenderer | null {
    const gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
    });
    if (!gl) return null;

    const vs = compileShader(gl, gl.VERTEX_SHADER, QUAD_VERT);
    const fsHeight = compileShader(gl, gl.FRAGMENT_SHADER, HEIGHT_FRAG);
    const fsCond = compileShader(gl, gl.FRAGMENT_SHADER, COND_FRAG);
    const fsDisplay = compileShader(gl, gl.FRAGMENT_SHADER, DISPLAY_FRAG);
    if (!vs || !fsHeight || !fsCond || !fsDisplay) {
        if (vs) gl.deleteShader(vs);
        if (fsHeight) gl.deleteShader(fsHeight);
        if (fsCond) gl.deleteShader(fsCond);
        if (fsDisplay) gl.deleteShader(fsDisplay);
        return null;
    }

    const progHeight = linkProgram(gl, vs, fsHeight);
    const progCond = linkProgram(gl, vs, fsCond);
    const progDisplay = linkProgram(gl, vs, fsDisplay);
    gl.deleteShader(vs);
    gl.deleteShader(fsHeight);
    gl.deleteShader(fsCond);
    gl.deleteShader(fsDisplay);

    if (!progHeight || !progCond || !progDisplay) {
        if (progHeight) gl.deleteProgram(progHeight);
        if (progCond) gl.deleteProgram(progCond);
        if (progDisplay) gl.deleteProgram(progDisplay);
        return null;
    }

    const vao = gl.createVertexArray();
    const heightTarget = createFboTex(gl, HEIGHT_FBO_W, HEIGHT_FBO_H, true);
    if (!vao || !heightTarget) {
        if (vao) gl.deleteVertexArray(vao);
        gl.deleteProgram(progHeight);
        gl.deleteProgram(progCond);
        gl.deleteProgram(progDisplay);
        return null;
    }

    const dummyTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, dummyTex);
    gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        1,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        new Uint8Array([0, 0, 0, 0])
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.bindTexture(gl.TEXTURE_2D, null);

    let customTex: WebGLTexture | null = null;
    let customMode = 0; // 0 = built-in slender SDF, 1 = depthMapSrc, 2 = silhouetteSrc
    let customAspect = 0.75;
    let currentLoadToken = 0;

    let cssW = 320;
    let cssH = 320;
    let condW = 160;
    let condH = 160;
    let condA = createFboTex(gl, condW, condH, false);
    let condB = createFboTex(gl, condW, condH, false);
    let condPing = 0;
    let heightDirty = true;
    let contextLost = false;

    const uH = {
        hertz: gl.getUniformLocation(progHeight, 'uHertz'),
        press: gl.getUniformLocation(progHeight, 'uPress'),
        shear: gl.getUniformLocation(progHeight, 'uShear'),
        customTex: gl.getUniformLocation(progHeight, 'uCustomTex'),
        customMode: gl.getUniformLocation(progHeight, 'uCustomMode'),
        customAspect: gl.getUniformLocation(progHeight, 'uCustomAspect'),
    };
    const uC = {
        prevCond: gl.getUniformLocation(progCond, 'uPrevCond'),
        heightTex: gl.getUniformLocation(progCond, 'uHeightTex'),
        clear: gl.getUniformLocation(progCond, 'uClear'),
        decay: gl.getUniformLocation(progCond, 'uDecay'),
        res: gl.getUniformLocation(progCond, 'uResolution'),
        handPos: gl.getUniformLocation(progCond, 'uHandPos'),
        handSize: gl.getUniformLocation(progCond, 'uHandSize'),
        angle: gl.getUniformLocation(progCond, 'uAngle'),
        tilt3D: gl.getUniformLocation(progCond, 'uTilt3D'),
        press: gl.getUniformLocation(progCond, 'uPress'),
        hertz: gl.getUniformLocation(progCond, 'uHertz'),
        presence: gl.getUniformLocation(progCond, 'uPresence'),
        dragSpeed: gl.getUniformLocation(progCond, 'uDragSpeed'),
    };
    const uD = {
        heightTex: gl.getUniformLocation(progDisplay, 'uHeightTex'),
        condTex: gl.getUniformLocation(progDisplay, 'uCondTex'),
        res: gl.getUniformLocation(progDisplay, 'uResolution'),
        handPos: gl.getUniformLocation(progDisplay, 'uHandPos'),
        handSize: gl.getUniformLocation(progDisplay, 'uHandSize'),
        angle: gl.getUniformLocation(progDisplay, 'uAngle'),
        tilt3D: gl.getUniformLocation(progDisplay, 'uTilt3D'),
        press: gl.getUniformLocation(progDisplay, 'uPress'),
        hertz: gl.getUniformLocation(progDisplay, 'uHertz'),
        presence: gl.getUniformLocation(progDisplay, 'uPresence'),
        idleBlur: gl.getUniformLocation(progDisplay, 'uIdleBlur'),
        pressBlur: gl.getUniformLocation(progDisplay, 'uPressBlur'),
        idleOpacity: gl.getUniformLocation(progDisplay, 'uIdleOpacity'),
        pressOpacity: gl.getUniformLocation(progDisplay, 'uPressOpacity'),
        frostDepth: gl.getUniformLocation(progDisplay, 'uFrostDepth'),
        useCond: gl.getUniformLocation(progDisplay, 'uUseCond'),
        isDiffMode: gl.getUniformLocation(progDisplay, 'uIsDiffMode'),
        handColor: gl.getUniformLocation(progDisplay, 'uHandColor'),
    };

    const onContextLost = (e: Event) => {
        e.preventDefault();
        contextLost = true;
    };
    const onContextRestored = () => {
        contextLost = false;
        heightDirty = true;
        onAssetReady();
    };
    canvas.addEventListener('webglcontextlost', onContextLost);
    canvas.addEventListener('webglcontextrestored', onContextRestored);

    const clearCondFbos = () => {
        if (contextLost) return;
        const targets = [condA, condB];
        for (let i = 0; i < targets.length; i++) {
            const t = targets[i];
            if (!t) continue;
            gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
            gl.viewport(0, 0, condW, condH);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    };

    clearCondFbos();

    return {
        resize(w: number, h: number) {
            if (contextLost) return;
            cssW = Math.max(1, Math.round(w));
            cssH = Math.max(1, Math.round(h));
            const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
            const bw = Math.max(1, Math.round(cssW * dpr));
            const bh = Math.max(1, Math.round(cssH * dpr));
            if (canvas.width !== bw || canvas.height !== bh) {
                canvas.width = bw;
                canvas.height = bh;
            }
            const nextCondW = clamp(Math.round(cssW * 0.5), 64, 720);
            const nextCondH = clamp(Math.round(cssH * 0.5), 64, 720);
            if (nextCondW !== condW || nextCondH !== condH) {
                condW = nextCondW;
                condH = nextCondH;
                if (condA) {
                    gl.deleteTexture(condA.tex);
                    gl.deleteFramebuffer(condA.fbo);
                }
                if (condB) {
                    gl.deleteTexture(condB.tex);
                    gl.deleteFramebuffer(condB.fbo);
                }
                condA = createFboTex(gl, condW, condH, false);
                condB = createFboTex(gl, condW, condH, false);
                clearCondFbos();
            }
        },

        loadCustomImage(url: string, isDepthMap: boolean) {
            const token = ++currentLoadToken;
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => {
                if (token !== currentLoadToken || contextLost) return;
                if (!customTex) {
                    customTex = gl.createTexture();
                }
                if (!customTex) return;
                gl.bindTexture(gl.TEXTURE_2D, customTex);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                gl.bindTexture(gl.TEXTURE_2D, null);
                customAspect =
                    img.naturalWidth > 0 && img.naturalHeight > 0
                        ? img.naturalWidth / img.naturalHeight
                        : 0.75;
                customMode = isDepthMap ? 1 : 2;
                heightDirty = true;
                onAssetReady();
            };
            img.onerror = () => {
                if (token !== currentLoadToken) return;
                customMode = 0;
                heightDirty = true;
                onAssetReady();
            };
            img.src = url;
        },

        clearCustomImage() {
            currentLoadToken++;
            customMode = 0;
            heightDirty = true;
        },

        markHeightDirty() {
            heightDirty = true;
        },

        clearCondensation() {
            clearCondFbos();
        },

        render(p) {
            if (contextLost) return;
            gl.bindVertexArray(vao);
            gl.disable(gl.BLEND);

            // PASS 1: Bake 3D hand + forearm depth & solid occupancy FBO + mipmaps
            if (heightDirty || p.needsHeightBake) {
                heightDirty = false;
                gl.bindFramebuffer(gl.FRAMEBUFFER, heightTarget.fbo);
                gl.viewport(0, 0, HEIGHT_FBO_W, HEIGHT_FBO_H);
                gl.useProgram(progHeight);
                gl.uniform1f(uH.hertz, p.hertz);
                gl.uniform1f(uH.press, p.press);
                gl.uniform2f(uH.shear, p.shearX, p.shearY);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, customMode > 0 && customTex ? customTex : dummyTex);
                gl.uniform1i(uH.customTex, 0);
                gl.uniform1f(uH.customMode, customMode);
                gl.uniform2f(uH.customAspect, customAspect, 1.0);
                gl.drawArrays(gl.TRIANGLES, 0, 3);

                gl.bindTexture(gl.TEXTURE_2D, heightTarget.tex);
                gl.generateMipmap(gl.TEXTURE_2D);
            }

            // PASS 2: Opt-in subtle contact-pad condensation feedback FBO
            let activeCondTex: WebGLTexture | null = dummyTex;
            if (p.useCondensation && condA && condB) {
                const readFbo = condPing === 0 ? condA : condB;
                const writeFbo = condPing === 0 ? condB : condA;
                gl.bindFramebuffer(gl.FRAMEBUFFER, writeFbo.fbo);
                gl.viewport(0, 0, condW, condH);
                gl.useProgram(progCond);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, readFbo.tex);
                gl.uniform1i(uC.prevCond, 0);
                gl.activeTexture(gl.TEXTURE1);
                gl.bindTexture(gl.TEXTURE_2D, heightTarget.tex);
                gl.uniform1i(uC.heightTex, 1);
                gl.uniform1f(uC.clear, p.clearCond ? 1.0 : 0.0);
                gl.uniform1f(uC.decay, p.condDecay);
                gl.uniform2f(uC.res, cssW, cssH);
                gl.uniform2f(uC.handPos, p.handX, p.handY);
                gl.uniform1f(uC.handSize, p.handSize);
                gl.uniform1f(uC.angle, p.angleRad);
                gl.uniform2f(uC.tilt3D, p.tiltX, p.tiltY);
                gl.uniform1f(uC.press, p.press);
                gl.uniform1f(uC.hertz, p.hertz);
                gl.uniform1f(uC.presence, p.presence);
                gl.uniform1f(uC.dragSpeed, p.dragSpeed);
                gl.drawArrays(gl.TRIANGLES, 0, 3);

                condPing = 1 - condPing;
                activeCondTex = writeFbo.tex;
            }

            // PASS 3: Unified per-pixel optical frosted-glass scattering display
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, canvas.width, canvas.height);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);

            gl.useProgram(progDisplay);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, heightTarget.tex);
            gl.uniform1i(uD.heightTex, 0);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, activeCondTex);
            gl.uniform1i(uD.condTex, 1);
            gl.uniform2f(uD.res, cssW, cssH);
            gl.uniform2f(uD.handPos, p.handX, p.handY);
            gl.uniform1f(uD.handSize, p.handSize);
            gl.uniform1f(uD.angle, p.angleRad);
            gl.uniform2f(uD.tilt3D, p.tiltX, p.tiltY);
            gl.uniform1f(uD.press, p.press);
            gl.uniform1f(uD.hertz, p.hertz);
            gl.uniform1f(uD.presence, p.presence);
            gl.uniform1f(uD.idleBlur, p.idleBlur);
            gl.uniform1f(uD.pressBlur, p.pressBlur);
            gl.uniform1f(uD.idleOpacity, p.idleOpacity);
            gl.uniform1f(uD.pressOpacity, p.pressOpacity);
            gl.uniform1f(uD.frostDepth, p.frostDepth);
            gl.uniform1f(uD.useCond, p.useCondensation ? 1.0 : 0.0);
            gl.uniform1f(uD.isDiffMode, p.isDiffMode ? 1.0 : 0.0);
            gl.uniform3f(uD.handColor, p.handRgb[0], p.handRgb[1], p.handRgb[2]);

            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.bindVertexArray(null);
        },

        destroy() {
            currentLoadToken++;
            canvas.removeEventListener('webglcontextlost', onContextLost);
            canvas.removeEventListener('webglcontextrestored', onContextRestored);
            if (!contextLost) {
                gl.deleteTexture(heightTarget.tex);
                gl.deleteFramebuffer(heightTarget.fbo);
                if (condA) {
                    gl.deleteTexture(condA.tex);
                    gl.deleteFramebuffer(condA.fbo);
                }
                if (condB) {
                    gl.deleteTexture(condB.tex);
                    gl.deleteFramebuffer(condB.fbo);
                }
                if (dummyTex) gl.deleteTexture(dummyTex);
                if (customTex) gl.deleteTexture(customTex);
                gl.deleteVertexArray(vao);
                gl.deleteProgram(progHeight);
                gl.deleteProgram(progCond);
                gl.deleteProgram(progDisplay);
            }
        },
    };
}

/**
 * Graceful Canvas2D fallback when WebGL2 is unavailable.
 */
function createCanvas2DFallback(canvas: HTMLCanvasElement): WebGLFrostedRenderer | null {
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    let cssW = 320;
    let cssH = 320;
    return {
        resize(w: number, h: number) {
            cssW = Math.max(1, Math.round(w));
            cssH = Math.max(1, Math.round(h));
            const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
            canvas.width = Math.round(cssW * dpr);
            canvas.height = Math.round(cssH * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        },
        loadCustomImage() {},
        clearCustomImage() {},
        markHeightDirty() {},
        clearCondensation() {},
        render(p) {
            ctx.clearRect(0, 0, cssW, cssH);
            if (p.presence < 0.01) return;
            const fill = p.isDiffMode
                ? '#ffffff'
                : `rgb(${Math.round(p.handRgb[0] * 255)},${Math.round(p.handRgb[1] * 255)},${Math.round(p.handRgb[2] * 255)})`;
            const blurPx = lerp(p.idleBlur, Math.max(p.pressBlur, 2.0), clamp(p.press, 0, 1));
            const alpha = lerp(p.idleOpacity, p.pressOpacity * 0.9, clamp(p.press, 0, 1)) * p.presence;
            ctx.save();
            ctx.translate(p.handX, p.handY);
            ctx.rotate(p.angleRad);
            const s = (p.handSize / 230) * lerp(0.95, 1.04, clamp(p.press, 0, 1));
            ctx.scale(s, s);
            ctx.globalAlpha = clamp(alpha, 0, 1);
            ctx.filter = blurPx > 0.5 ? `blur(${blurPx.toFixed(1)}px)` : 'none';
            const grad = ctx.createLinearGradient(0, -110, 0, 210);
            grad.addColorStop(0, fill);
            grad.addColorStop(0.55, fill);
            grad.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = grad;
            const shapes: Array<[number, number, number, number]> = [
                [-58, -14, 13, 20],
                [-26, -72, 10, 36],
                [-4, -84, 11, 40],
                [19, -76, 10, 36],
                [40, -52, 8, 26],
                [0, 12, 38, 42],
                [8, 105, 28, 92],
            ];
            for (let i = 0; i < shapes.length; i++) {
                const [px, py, rx, ry] = shapes[i];
                ctx.beginPath();
                ctx.ellipse(px, py, rx, ry, 0, 0, Math.PI * 2);
                ctx.fill();
            }
            ctx.restore();
        },
        destroy() {},
    };
}

// ============================================================================
// FluxFX Plugin Export: frosted-hand
// ============================================================================

export const frostedHandEffect: FXPlugin = {
    name: 'frosted-hand',
    mount(el, options) {
        const pageMode = isPageContainer(el);

        let size = typeof options.size === 'number' && options.size > 20 ? options.size : 230;
        let idleBlur = typeof options.idleBlur === 'number' ? Math.max(0, options.idleBlur) : 16;
        let pressBlur = typeof options.pressBlur === 'number' ? Math.max(0, options.pressBlur) : 2.1;
        let idleOpacity = typeof options.idleOpacity === 'number' ? clamp(options.idleOpacity, 0, 1) : 0.46;
        let pressOpacity = typeof options.pressOpacity === 'number' ? clamp(options.pressOpacity, 0, 1) : 0.94;
        let stiffness = typeof options.stiffness === 'number' && options.stiffness > 1 ? options.stiffness : 140;
        let damping = typeof options.damping === 'number' && options.damping > 0.5 ? options.damping : 18;
        let maxTilt = typeof options.tilt === 'number' ? clamp(options.tilt, 0, 45) : 16;
        let blendMode: FrostedHandBlendMode = normalizeBlendMode(options.blendMode);
        let grabScroll = options.grabScroll !== false;
        let frostedOverlay = options.frostedOverlay !== false;
        let hideCursor = options.hideCursor === true;
        let depthMapSrc = typeof options.depthMapSrc === 'string' ? options.depthMapSrc.trim() : '';
        let silhouetteSrc = typeof options.silhouetteSrc === 'string' ? options.silhouetteSrc.trim() : '';
        let handColor =
            typeof options.handColor === 'string' && options.handColor.trim()
                ? options.handColor.trim()
                : '#090b0f';
        let handRgb = parseHexToRgb(handColor);
        let showWhenIdle = options.showWhenIdle !== false;
        let pressForce = typeof options.pressForce === 'number' ? clamp(options.pressForce, 0.3, 1.8) : 1.0;
        let frostDepth = typeof options.frostDepth === 'number' ? clamp(options.frostDepth, 0.3, 2.0) : 1.0;
        // Default condensation to false (opt-in micro-imprint only, zero muddy blotches!)
        let condensation = options.condensation === true;
        let condensationDecay =
            typeof options.condensationDecay === 'number' ? clamp(options.condensationDecay, 0.25, 2.5) : 0.65;
        let dragShear = typeof options.dragShear === 'number' ? clamp(options.dragShear, 0, 2.0) : 1.0;
        const respectReducedMotion = options.respectReducedMotion ?? true;

        const reducedMotionQuery =
            typeof window !== 'undefined' && typeof window.matchMedia === 'function'
                ? window.matchMedia('(prefers-reduced-motion: reduce)')
                : null;
        let isReducedMotion = respectReducedMotion && (reducedMotionQuery?.matches ?? false);

        const elStyle = el.style as CSSStyleDeclaration & { webkitUserSelect?: string };
        const origPosition = el.style.position;
        const origCursor = el.style.cursor;
        const origUserSelect = el.style.userSelect;
        const origWebkitUserSelect = elStyle.webkitUserSelect ?? '';
        const computedPos = typeof window !== 'undefined' ? window.getComputedStyle(el).position : '';
        if (!pageMode && (!computedPos || computedPos === 'static')) {
            el.style.position = 'relative';
        }

        // Subtle satin frosted-glass texture overlay (no offset shadow!)
        const sheenEl = document.createElement('div');
        sheenEl.className = 'fx-frosted-hand-sheen';
        sheenEl.setAttribute('aria-hidden', 'true');
        sheenEl.style.cssText = [
            pageMode
                ? 'position:fixed;inset:0;z-index:9989;'
                : 'position:absolute;top:0;left:0;width:100%;height:100%;z-index:29;',
            'pointer-events:none;',
            'overflow:hidden;',
            'border-radius:inherit;',
            `background-image:linear-gradient(145deg,rgba(255,255,255,0.18) 0%,rgba(255,255,255,0.02) 48%,rgba(255,255,255,0.10) 100%),${FROSTED_NOISE_BG};`,
            'background-size:100% 100%, 128px 128px;',
            'opacity:0.32;',
            'mix-blend-mode:soft-light;',
        ].join('');

        // Blending stage root (mix-blend-mode lives directly on the stacking-context root)
        const stageEl = document.createElement('div');
        stageEl.className = 'fx-frosted-hand-stage';
        stageEl.setAttribute('aria-hidden', 'true');
        stageEl.style.cssText = [
            pageMode
                ? 'position:fixed;inset:0;z-index:9990;'
                : 'position:absolute;top:0;left:0;width:100%;height:100%;z-index:30;',
            'pointer-events:none;',
            'overflow:hidden;',
            'border-radius:inherit;',
            'opacity:0;',
            'transition:opacity 280ms ease-out;',
            `mix-blend-mode:${blendMode};`,
        ].join('');

        const canvas = document.createElement('canvas');
        canvas.className = 'fx-frosted-hand-canvas';
        canvas.style.cssText = 'display:block;width:100%;height:100%;pointer-events:none;user-select:none;';
        stageEl.appendChild(canvas);

        if (frostedOverlay) {
            el.appendChild(sheenEl);
        }
        el.appendChild(stageEl);

        let isDirty = true;
        let isPaused = false;
        let wake: (() => void) | null = null;
        const wakeLoop = () => {
            isDirty = true;
            if (!isPaused) wake?.();
        };

        const renderer =
            createWebGLRenderer(canvas, wakeLoop) ?? createCanvas2DFallback(canvas);

        if (depthMapSrc) {
            renderer?.loadCustomImage(depthMapSrc, true);
        } else if (silhouetteSrc) {
            renderer?.loadCustomImage(silhouetteSrc, false);
        }

        // Progressive LCP-zero-impact reveal after initial SSR paint
        let mountRevealRaf = 0;
        if (typeof requestAnimationFrame === 'function') {
            mountRevealRaf = requestAnimationFrame(() => {
                mountRevealRaf = 0;
                stageEl.style.opacity = '1';
                el.setAttribute('data-fx-ready', 'true');
            });
        } else {
            stageEl.style.opacity = '1';
            el.setAttribute('data-fx-ready', 'true');
        }

        let boxWidth = 320;
        let boxHeight = 320;
        let boxLeft = 0;
        let boxTop = 0;
        let rectDirty = true;

        const measureBox = () => {
            if (pageMode) {
                boxWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
                boxHeight = window.innerHeight || document.documentElement.clientHeight || 768;
                boxLeft = 0;
                boxTop = 0;
            } else {
                const r = el.getBoundingClientRect();
                boxLeft = r.left;
                boxTop = r.top;
                boxWidth = el.clientWidth || r.width || 320;
                boxHeight = el.clientHeight || r.height || 320;
            }
            renderer?.resize(boxWidth, boxHeight);
            rectDirty = false;
        };

        const syncScrollLayerOffset = () => {
            if (pageMode) return;
            const sl = el.scrollLeft;
            const st = el.scrollTop;
            const t = sl === 0 && st === 0 ? '' : `translate3d(${sl}px, ${st}px, 0)`;
            stageEl.style.transform = t;
            if (sheenEl.parentNode) {
                sheenEl.style.transform = t;
            }
        };

        measureBox();
        syncScrollLayerOffset();

        const restX = () => boxWidth * 0.56;
        const restY = () => boxHeight * 0.54;

        let curX = restX();
        let curY = restY();
        let targetX = curX;
        let targetY = curY;
        let vx = 0;
        let vy = 0;

        let curTiltDeg = 0;
        let tiltX = 0;
        let tiltY = 0;

        let shearX = 0;
        let shearY = 0;
        let shearVx = 0;
        let shearVy = 0;
        let targetShearX = 0;
        let targetShearY = 0;
        let dragSpeed = 0;

        let press = 0;
        let pressVel = 0;
        let targetPress = 0;
        let holdPressure = 0;
        let prevBakedHertz = -1;
        let prevBakedShearX = 0;
        let prevBakedShearY = 0;

        let presence = showWhenIdle ? 1 : 0;
        let targetPresence = showWhenIdle ? 1 : 0;
        let pointerInside = false;

        let condensationEnergy = 0;

        let isPressed = false;
        let isGrabbing = false;
        let activePointerId: number | null = null;
        let grabStartY = 0;
        let lastDragX = 0;
        let lastDragY = 0;
        let lastDragTime = 0;
        let dragMoved = false;
        let scrollVel = 0;

        let accumulator = 0;

        const applyInteractionStyles = () => {
            if (grabScroll) {
                el.style.userSelect = 'none';
                elStyle.webkitUserSelect = 'none';
            } else {
                el.style.userSelect = origUserSelect;
                elStyle.webkitUserSelect = origWebkitUserSelect;
            }
            if (hideCursor) {
                el.style.cursor = 'none';
            } else if (grabScroll && isScrollableElement(el)) {
                el.style.cursor = isGrabbing ? 'grabbing' : 'grab';
            } else {
                el.style.cursor = origCursor;
            }
        };

        applyInteractionStyles();

        const scrollTargetBy = (deltaY: number): boolean => {
            if (Math.abs(deltaY) < 0.01) return false;
            if (pageMode) {
                const scroller = document.scrollingElement || document.documentElement;
                const prev = scroller.scrollTop;
                const max = Math.max(0, scroller.scrollHeight - window.innerHeight);
                const next = clamp(prev + deltaY, 0, max);
                if (Math.abs(next - prev) < 0.05) return false;
                scroller.scrollTop = next;
                return true;
            }
            if (!isScrollableElement(el)) return false;
            const prev = el.scrollTop;
            const max = Math.max(0, el.scrollHeight - el.clientHeight);
            const next = clamp(prev + deltaY, 0, max);
            if (Math.abs(next - prev) < 0.05) return false;
            el.scrollTop = next;
            syncScrollLayerOffset();
            return true;
        };

        const renderFrame = (frameDt: number, clearCond = false) => {
            if (!renderer) return;
            const rawForce = clamp((press * 0.85 + holdPressure * 0.25) * pressForce, 0, 1.35);
            const hertz = rawForce > 0.0001 ? Math.pow(rawForce, 1 / 3) : 0;

            const needsHeightBake =
                Math.abs(hertz - prevBakedHertz) > 0.004 ||
                Math.abs(shearX - prevBakedShearX) > 0.004 ||
                Math.abs(shearY - prevBakedShearY) > 0.004;

            if (needsHeightBake) {
                prevBakedHertz = hertz;
                prevBakedShearX = shearX;
                prevBakedShearY = shearY;
            }

            const condActive = condensation && !isReducedMotion;
            const condDecay = condActive ? Math.exp(-frameDt / condensationDecay) : 0;

            renderer.render({
                handX: curX,
                handY: curY,
                handSize: size,
                angleRad: isReducedMotion ? 0 : (curTiltDeg * Math.PI) / 180,
                tiltX: isReducedMotion ? 0 : tiltX,
                tiltY: isReducedMotion ? 0 : tiltY,
                shearX: isReducedMotion ? 0 : shearX,
                shearY: isReducedMotion ? 0 : shearY,
                press: rawForce,
                hertz,
                presence,
                dragSpeed,
                idleBlur: isReducedMotion ? idleBlur * 0.65 : idleBlur,
                pressBlur,
                idleOpacity,
                pressOpacity,
                frostDepth,
                useCondensation: condActive,
                condDecay,
                clearCond,
                isDiffMode: isDifferenceBlend(blendMode),
                handRgb,
                needsHeightBake,
            });
        };

        renderFrame(0.016, true);

        const updatePointerTarget = (clientX: number, clientY: number) => {
            if (rectDirty) measureBox();
            targetX = clamp(clientX - boxLeft, -size * 0.35, boxWidth + size * 0.35);
            targetY = clamp(clientY - boxTop, -size * 0.35, boxHeight + size * 0.35);
            if (isReducedMotion) {
                curX = targetX;
                curY = targetY;
                vx = 0;
                vy = 0;
            }
        };

        const onPointerEnter = (e: PointerEvent) => {
            rectDirty = true;
            measureBox();
            pointerInside = true;
            targetPresence = 1;
            updatePointerTarget(e.clientX, e.clientY);
            applyInteractionStyles();
            wakeLoop();
        };

        const onPointerMove = (e: PointerEvent) => {
            if (isPaused) return;
            pointerInside = true;
            targetPresence = 1;
            updatePointerTarget(e.clientX, e.clientY);

            if (isGrabbing && activePointerId === e.pointerId) {
                if (e.pointerType !== 'touch' && e.cancelable) {
                    e.preventDefault();
                }

                const now = performance.now();
                const dx = e.clientX - lastDragX;
                const dy = e.clientY - lastDragY;
                const dtMs = Math.max(4, now - lastDragTime);

                if (!dragMoved && Math.abs(e.clientY - grabStartY) > 2) {
                    dragMoved = true;
                    if (typeof window !== 'undefined') {
                        window.getSelection?.()?.removeAllRanges();
                    }
                }

                const dragVelX = (dx / dtMs) * 1000;
                const dragVelY = (dy / dtMs) * 1000;
                dragSpeed = Math.hypot(dragVelX, dragVelY);
                targetShearX = clamp(-dragVelX * 0.00045 * dragShear, -0.45, 0.45);
                targetShearY = clamp(dragVelY * 0.00055 * dragShear, -0.55, 0.55);

                if (dragMoved && Math.abs(dy) > 0 && e.pointerType !== 'touch') {
                    scrollTargetBy(-dy);
                    const instantVel = (-dy / dtMs) * 1000;
                    scrollVel = isReducedMotion ? 0 : scrollVel * 0.55 + instantVel * 0.45;
                }
                lastDragX = e.clientX;
                lastDragY = e.clientY;
                lastDragTime = now;
            }

            wakeLoop();
        };

        const onPointerDown = (e: PointerEvent) => {
            if (isPaused) return;
            if (e.pointerType === 'mouse' && e.button !== 0) return;

            rectDirty = true;
            measureBox();
            pointerInside = true;
            targetPresence = 1;
            updatePointerTarget(e.clientX, e.clientY);

            const interactiveHit = isInteractiveTarget(e.target, el);

            isPressed = true;
            targetPress = 1;
            scrollVel = 0;
            dragSpeed = 0;

            const canGrab = grabScroll && !interactiveHit;
            if (canGrab) {
                if (e.pointerType !== 'touch' && e.cancelable) {
                    e.preventDefault();
                }
                if (typeof window !== 'undefined') {
                    window.getSelection?.()?.removeAllRanges();
                }
                isGrabbing = true;
                activePointerId = e.pointerId;
                grabStartY = e.clientY;
                lastDragX = e.clientX;
                lastDragY = e.clientY;
                lastDragTime = performance.now();
                dragMoved = false;
                if (e.pointerType !== 'touch' && typeof el.setPointerCapture === 'function') {
                    try {
                        el.setPointerCapture(e.pointerId);
                    } catch {
                        // ignore synthetic pointer events
                    }
                }
            }

            applyInteractionStyles();
            wakeLoop();
        };

        const releasePointer = (e?: PointerEvent) => {
            if (!isPressed && !isGrabbing) return;
            if (e && activePointerId !== null && e.pointerId !== activePointerId) return;

            isPressed = false;
            targetPress = 0;
            targetShearX = 0;
            targetShearY = 0;
            dragSpeed = 0;

            if (isGrabbing && activePointerId !== null) {
                if (typeof el.releasePointerCapture === 'function') {
                    try {
                        el.releasePointerCapture(activePointerId);
                    } catch {
                        // ignore
                    }
                }
            }

            if (performance.now() - lastDragTime > 90) {
                scrollVel = 0;
            }

            isGrabbing = false;
            activePointerId = null;
            dragMoved = false;
            applyInteractionStyles();
            wakeLoop();
        };

        const onSelectStart = (e: Event) => {
            if (!grabScroll) return;
            if (!isInteractiveTarget(e.target, el)) {
                e.preventDefault();
            }
        };

        const onPointerLeave = () => {
            pointerInside = false;
            if (!isGrabbing) {
                isPressed = false;
                targetPress = 0;
                targetShearX = 0;
                targetShearY = 0;
                dragSpeed = 0;
                if (showWhenIdle) {
                    targetPresence = 0.88;
                    targetX = restX();
                    targetY = restY();
                } else {
                    targetPresence = 0;
                }
                wakeLoop();
            }
        };

        const onScroll = () => {
            if (!pageMode) {
                syncScrollLayerOffset();
            } else {
                rectDirty = true;
            }
        };

        const onWheel = () => {
            if (Math.abs(scrollVel) > 0.1) {
                scrollVel = 0;
            }
        };

        const onWindowResize = () => {
            rectDirty = true;
            measureBox();
            syncScrollLayerOffset();
            applyInteractionStyles();
            if (!pointerInside && showWhenIdle) {
                targetX = restX();
                targetY = restY();
            }
            wakeLoop();
        };

        const handleReducedMotionChange = (e: MediaQueryListEvent) => {
            const next = respectReducedMotion && e.matches;
            if (isReducedMotion === next) return;
            isReducedMotion = next;
            if (isReducedMotion) {
                curX = targetX;
                curY = targetY;
                vx = 0;
                vy = 0;
                curTiltDeg = 0;
                tiltX = 0;
                tiltY = 0;
                shearX = 0;
                shearY = 0;
                shearVx = 0;
                shearVy = 0;
                scrollVel = 0;
                condensationEnergy = 0;
                renderer?.clearCondensation();
            }
            renderFrame(0.016, isReducedMotion);
            wakeLoop();
        };

        let resizeObserver: ResizeObserver | null = null;
        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(onWindowResize);
            resizeObserver.observe(el);
        }

        if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === 'function') {
            reducedMotionQuery.addEventListener('change', handleReducedMotionChange);
        }

        const pointerHost: EventTarget = pageMode ? window : el;
        pointerHost.addEventListener('pointerenter', onPointerEnter as EventListener, { passive: true });
        pointerHost.addEventListener('pointermove', onPointerMove as EventListener, { passive: false });
        pointerHost.addEventListener('pointerdown', onPointerDown as EventListener, { passive: false });
        el.addEventListener('selectstart', onSelectStart);
        window.addEventListener('pointerup', releasePointer, { passive: true });
        window.addEventListener('pointercancel', releasePointer, { passive: true });
        if (!pageMode) {
            el.addEventListener('pointerleave', onPointerLeave, { passive: true });
            el.addEventListener('scroll', onScroll, { passive: true });
        } else {
            document.addEventListener('pointerleave', onPointerLeave, { passive: true });
            window.addEventListener('scroll', onScroll, { passive: true });
        }
        el.addEventListener('wheel', onWheel, { passive: true });
        window.addEventListener('resize', onWindowResize, { passive: true });

        return {
            update(_time, delta) {
                if (!isDirty || isPaused) return;

                const frameDt = clamp(Number.isFinite(delta) ? delta : 0.016, 0.001, MAX_FRAME_DT);

                if (isReducedMotion) {
                    curX = targetX;
                    curY = targetY;
                    vx = 0;
                    vy = 0;
                    curTiltDeg = 0;
                    tiltX = 0;
                    tiltY = 0;
                    shearX = 0;
                    shearY = 0;
                    press = targetPress;
                    holdPressure = targetPress;
                    pressVel = 0;
                    presence = targetPresence;
                    scrollVel = 0;
                    condensationEnergy = 0;
                    renderFrame(frameDt, true);
                    isDirty = false;
                    return;
                }

                accumulator += frameDt;
                let steps = 0;
                while (accumulator >= FIXED_DT && steps < 8) {
                    const dt = FIXED_DT;

                    const ax = stiffness * (targetX - curX) - damping * vx;
                    const ay = stiffness * (targetY - curY) - damping * vy;
                    vx += ax * dt;
                    vy += ay * dt;
                    curX += vx * dt;
                    curY += vy * dt;

                    const desiredRoll = clamp(vx * 0.013, -maxTilt, maxTilt);
                    curTiltDeg += (desiredRoll - curTiltDeg) * (1 - Math.exp(-14 * dt));

                    const desiredTiltX = clamp(vx * 0.00042 - shearX * 0.35, -0.32, 0.32);
                    const desiredTiltY = clamp(-vy * 0.00042 + shearY * 0.35, -0.32, 0.32);
                    tiltX += (desiredTiltX - tiltX) * (1 - Math.exp(-12 * dt));
                    tiltY += (desiredTiltY - tiltY) * (1 - Math.exp(-12 * dt));

                    if (!isGrabbing || performance.now() - lastDragTime > 45) {
                        targetShearX *= Math.exp(-14 * dt);
                        targetShearY *= Math.exp(-14 * dt);
                        dragSpeed *= Math.exp(-12 * dt);
                    }
                    const sax = 190 * (targetShearX - shearX) - 22 * shearVx;
                    const say = 190 * (targetShearY - shearY) - 22 * shearVy;
                    shearVx += sax * dt;
                    shearVy += say * dt;
                    shearX += shearVx * dt;
                    shearY += shearVy * dt;

                    const pressAccel = 260 * (targetPress - press) - 24 * pressVel;
                    pressVel += pressAccel * dt;
                    press = clamp(press + pressVel * dt, 0, 1);

                    if (isPressed) {
                        holdPressure += (1 - holdPressure) * (1 - Math.exp(-2.8 * dt));
                    } else {
                        holdPressure += (0 - holdPressure) * (1 - Math.exp(-11 * dt));
                    }

                    presence += (targetPresence - presence) * (1 - Math.exp(-10 * dt));

                    accumulator -= FIXED_DT;
                    steps++;
                }

                if (!isGrabbing && Math.abs(scrollVel) > 6) {
                    const moved = scrollTargetBy(scrollVel * frameDt);
                    if (!moved) {
                        scrollVel = 0;
                    } else {
                        scrollVel *= Math.exp(-5.5 * frameDt);
                        if (Math.abs(scrollVel) <= 6) {
                            scrollVel = 0;
                        }
                    }
                }

                const effPress = clamp((press * 0.85 + holdPressure * 0.25) * pressForce, 0, 1.35);
                if (condensation) {
                    condensationEnergy = Math.max(
                        0,
                        condensationEnergy * Math.exp(-frameDt / condensationDecay) - 0.004
                    );
                    if (effPress > 0.55 && presence > 0.1 && dragSpeed < 450) {
                        condensationEnergy = Math.max(
                            condensationEnergy,
                            clamp((effPress - 0.55) / 0.45, 0, 1) * presence
                        );
                    }
                } else {
                    condensationEnergy = 0;
                }

                const posSettled =
                    Math.abs(targetX - curX) < 0.05 &&
                    Math.abs(targetY - curY) < 0.05 &&
                    Math.abs(vx) < 0.08 &&
                    Math.abs(vy) < 0.08;
                const tiltSettled =
                    Math.abs(curTiltDeg) < 0.03 && Math.abs(tiltX) < 0.002 && Math.abs(tiltY) < 0.002;
                const shearSettled =
                    Math.abs(shearX) < 0.002 &&
                    Math.abs(shearY) < 0.002 &&
                    Math.abs(shearVx) < 0.01 &&
                    Math.abs(shearVy) < 0.01;
                const pressSettled =
                    !isPressed &&
                    Math.abs(targetPress - press) < 0.001 &&
                    Math.abs(pressVel) < 0.001 &&
                    holdPressure < 0.002;
                const presenceSettled = Math.abs(targetPresence - presence) < 0.001;
                const scrollSettled = !isGrabbing && Math.abs(scrollVel) <= 6;
                const condSettled = condensationEnergy < 0.005;

                if (
                    posSettled &&
                    tiltSettled &&
                    shearSettled &&
                    pressSettled &&
                    presenceSettled &&
                    scrollSettled &&
                    condSettled
                ) {
                    curX = targetX;
                    curY = targetY;
                    vx = 0;
                    vy = 0;
                    curTiltDeg = 0;
                    tiltX = 0;
                    tiltY = 0;
                    shearX = 0;
                    shearY = 0;
                    shearVx = 0;
                    shearVy = 0;
                    dragSpeed = 0;
                    press = targetPress;
                    pressVel = 0;
                    holdPressure = 0;
                    presence = targetPresence;
                    scrollVel = 0;
                    condensationEnergy = 0;
                    renderFrame(frameDt, true);
                    isDirty = false;
                    return;
                }

                renderFrame(frameDt, false);
            },

            setOptions(next: FXOptions) {
                let assetChanged = false;
                if (typeof next.size === 'number' && next.size > 20) size = next.size;
                if (typeof next.idleBlur === 'number') idleBlur = Math.max(0, next.idleBlur);
                if (typeof next.pressBlur === 'number') pressBlur = Math.max(0, next.pressBlur);
                if (typeof next.idleOpacity === 'number') idleOpacity = clamp(next.idleOpacity, 0, 1);
                if (typeof next.pressOpacity === 'number') pressOpacity = clamp(next.pressOpacity, 0, 1);
                if (typeof next.stiffness === 'number' && next.stiffness > 1) stiffness = next.stiffness;
                if (typeof next.damping === 'number' && next.damping > 0.5) damping = next.damping;
                if (typeof next.tilt === 'number') maxTilt = clamp(next.tilt, 0, 45);
                if (typeof next.pressForce === 'number') {
                    pressForce = clamp(next.pressForce, 0.3, 1.8);
                    renderer?.markHeightDirty();
                }
                if (typeof next.frostDepth === 'number') frostDepth = clamp(next.frostDepth, 0.3, 2.0);
                if (typeof next.dragShear === 'number') dragShear = clamp(next.dragShear, 0, 2.0);
                if (typeof next.condensationDecay === 'number') {
                    condensationDecay = clamp(next.condensationDecay, 0.25, 2.5);
                }
                if (typeof next.condensation === 'boolean' && next.condensation !== condensation) {
                    condensation = next.condensation;
                    if (!condensation) {
                        condensationEnergy = 0;
                        renderer?.clearCondensation();
                    }
                }
                if (next.blendMode !== undefined) {
                    const nb = normalizeBlendMode(next.blendMode);
                    if (nb !== blendMode) {
                        blendMode = nb;
                        stageEl.style.mixBlendMode = blendMode;
                    }
                }
                if (typeof next.grabScroll === 'boolean') {
                    grabScroll = next.grabScroll;
                    if (!grabScroll) {
                        isGrabbing = false;
                        scrollVel = 0;
                    }
                    applyInteractionStyles();
                }
                if (typeof next.hideCursor === 'boolean') {
                    hideCursor = next.hideCursor;
                    applyInteractionStyles();
                }
                if (typeof next.frostedOverlay === 'boolean' && next.frostedOverlay !== frostedOverlay) {
                    frostedOverlay = next.frostedOverlay;
                    if (frostedOverlay && !sheenEl.parentNode) {
                        el.insertBefore(sheenEl, stageEl);
                        syncScrollLayerOffset();
                    } else if (!frostedOverlay && sheenEl.parentNode) {
                        sheenEl.remove();
                    }
                }
                if (typeof next.depthMapSrc === 'string') {
                    const clean = next.depthMapSrc.trim();
                    if (clean !== depthMapSrc) {
                        depthMapSrc = clean;
                        assetChanged = true;
                    }
                }
                if (typeof next.silhouetteSrc === 'string') {
                    const clean = next.silhouetteSrc.trim();
                    if (clean !== silhouetteSrc) {
                        silhouetteSrc = clean;
                        assetChanged = true;
                    }
                }
                if (assetChanged) {
                    if (depthMapSrc) {
                        renderer?.loadCustomImage(depthMapSrc, true);
                    } else if (silhouetteSrc) {
                        renderer?.loadCustomImage(silhouetteSrc, false);
                    } else {
                        renderer?.clearCustomImage();
                    }
                }
                if (typeof next.handColor === 'string' && next.handColor.trim() && next.handColor.trim() !== handColor) {
                    handColor = next.handColor.trim();
                    handRgb = parseHexToRgb(handColor);
                }
                if (typeof next.showWhenIdle === 'boolean') {
                    showWhenIdle = next.showWhenIdle;
                    if (!pointerInside) {
                        targetPresence = showWhenIdle ? 1 : 0;
                    }
                }
                renderFrame(0.016, !condensation);
                wakeLoop();
            },

            resize() {
                onWindowResize();
            },

            isIdle() {
                return !isDirty || isPaused;
            },

            onWake(cb) {
                wake = cb;
            },

            pause() {
                isPaused = true;
                if (isGrabbing) releasePointer();
            },

            resume() {
                isPaused = false;
                rectDirty = true;
                measureBox();
                syncScrollLayerOffset();
                if (isDirty) wake?.();
            },

            destroy() {
                if (mountRevealRaf) {
                    cancelAnimationFrame(mountRevealRaf);
                    mountRevealRaf = 0;
                }
                releasePointer();
                wake = null;
                isDirty = false;
                resizeObserver?.disconnect();
                resizeObserver = null;
                if (reducedMotionQuery && typeof reducedMotionQuery.removeEventListener === 'function') {
                    reducedMotionQuery.removeEventListener('change', handleReducedMotionChange);
                }
                pointerHost.removeEventListener('pointerenter', onPointerEnter as EventListener);
                pointerHost.removeEventListener('pointermove', onPointerMove as EventListener);
                pointerHost.removeEventListener('pointerdown', onPointerDown as EventListener);
                el.removeEventListener('selectstart', onSelectStart);
                window.removeEventListener('pointerup', releasePointer);
                window.removeEventListener('pointercancel', releasePointer);
                if (!pageMode) {
                    el.removeEventListener('pointerleave', onPointerLeave);
                    el.removeEventListener('scroll', onScroll);
                } else {
                    document.removeEventListener('pointerleave', onPointerLeave);
                    window.removeEventListener('scroll', onScroll);
                }
                el.removeEventListener('wheel', onWheel);
                window.removeEventListener('resize', onWindowResize);
                renderer?.destroy();
                stageEl.remove();
                sheenEl.remove();
                el.removeAttribute('data-fx-ready');
                if (!pageMode) {
                    el.style.position = origPosition;
                }
                el.style.cursor = origCursor;
                el.style.userSelect = origUserSelect;
                elStyle.webkitUserSelect = origWebkitUserSelect;
            },
        };
    },
};

import type { FXOptions, FXPlugin, FrostedHandBlendMode } from '../../core/types';

const INTERACTIVE_SELECTOR =
    'a, button, input, textarea, select, option, label, summary, [contenteditable="true"], [role="button"], [role="link"], [data-fx-no-grab]';

const FIXED_DT = 1 / 120;
const MAX_FRAME_DT = 0.05;
const HEIGHT_FBO_SIZE = 384;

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
        `<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.86" numOctaves="2" stitchTiles="stitch"/></filter>` +
        `<rect width="128" height="128" filter="url(#n)" opacity="0.52"/>` +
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
// WebGL2 Shaders: Anatomical 3D Heightfield + Optical Frosted Scattering +
// Hertzian Contact Flattening (a ∝ F^(1/3)) + Stick-Slip Shear + Condensation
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
 * Pass 1: Continuous 3D Anatomical Human Hand Heightfield (baked to 384x384 mipmapped FBO).
 * Outputs:
 *   R = h(x, y) in [0, 1] — elevation toward frosted glass (1.0 = fingertips/palm pads on glass, 0.42 = hollow palm arch, 0.0 = deep wrist)
 *   G = alpha(x, y) in [0, 1] — soft anatomical flesh silhouette coverage
 *   B = padBias(x, y) in [0, 1] — FTIR/Hertzian contact-pad prominence (fingertips, thumb pad, metacarpal ridge, palm heel)
 *   A = 1.0
 */
const HEIGHT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform float uHertz;       // pow(F, 1/3) in [0..1.22]
uniform float uPress;       // raw effective press force [0..1.35]
uniform vec2 uShear;        // stick-slip drag shear (fingertips stick, palm/wrist flex)
uniform sampler2D uCustomTex;
uniform float uCustomMode;  // 0 = built-in 3D anatomical hand, 1 = custom depthMapSrc, 2 = custom silhouetteSrc
uniform vec2 uCustomAspect; // (texW/texH, 1.0)

float smax(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / max(k, 1e-4);
  return max(a, b) + h * h * k * 0.25;
}

float smin(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / max(k, 1e-4);
  return min(a, b) - h * h * k * 0.25;
}

// Evaluate tapered 3D anatomical capsule returning vec2(height, signedDistNorm)
vec2 segDome(
  vec2 p,
  vec2 a,
  vec2 b,
  float ra,
  float rb,
  float hA,
  float hB,
  float domeAmp,
  float padBoost
) {
  vec2 ba = b - a;
  float len2 = max(dot(ba, ba), 1e-5);
  float t = clamp(dot(p - a, ba) / len2, 0.0, 1.0);
  // Subtle organic joint contour: gentle waist on mid-phalanx, slight fullness at fingertip pulp
  float waist = 1.0 - 0.055 * sin(t * 3.14159265) + padBoost * 0.08 * smoothstep(0.62, 0.96, t);
  float r = mix(ra, rb, t) * waist;
  float d = length(p - mix(a, b, t));
  float sd = d - r;
  float u = clamp(d / max(r, 1e-4), 0.0, 1.0);
  // 3D cylindrical/ellipsoidal cross-section dome profile
  float dome = sqrt(max(0.0, 1.0 - u * u));
  // Slight Hertzian contact flattening at the crest when pressed
  float flatDome = mix(dome, pow(dome, 0.62), clamp(uHertz * 0.65, 0.0, 0.75));
  float baseH = mix(hA, hB, t);
  // Extra lift right on fingertip pulp so distal pads meet the frosted glass first
  float tipLift = padBoost * 0.14 * smoothstep(0.55, 0.96, t) * dome;
  float h = (baseH - domeAmp * 0.55 + domeAmp * flatDome + tipLift) * smoothstep(0.032, -0.012, sd);
  return vec2(clamp(h, 0.0, 1.0), sd);
}

// Tilted 3D anatomical ellipsoid mound (thenar/hypothenar/metacarpal pads)
vec2 ellipDome(vec2 p, vec2 center, vec2 radii, float angle, float hPeak, float domeAmp) {
  vec2 q = p - center;
  float c = cos(angle);
  float s = sin(angle);
  q = mat2(c, -s, s, c) * q;
  vec2 rn = q / max(radii, vec2(1e-4));
  float m = length(rn);
  float sd = (m - 1.0) * min(radii.x, radii.y);
  float u = clamp(m, 0.0, 1.0);
  float dome = sqrt(max(0.0, 1.0 - u * u));
  float flatDome = mix(dome, pow(dome, 0.65), clamp(uHertz * 0.55, 0.0, 0.7));
  float h = (hPeak - domeAmp + domeAmp * flatDome) * smoothstep(0.045, -0.015, sd);
  return vec2(clamp(h, 0.0, 1.0), sd);
}

void main() {
  // Custom grayscale depthMapSrc or alpha silhouetteSrc mode
  if (uCustomMode > 0.5) {
    vec2 p = vUv - 0.5;
    // Apply subtle Hertzian expansion & stick-slip shear
    float scale = 1.0 / (1.0 + uHertz * 0.06);
    vec2 q = p * scale;
    // Lower half shears slightly relative to top contact points
    float shearMask = smoothstep(0.32, -0.36, q.y);
    q -= uShear * 0.14 * shearMask;
    // Fit aspect inside padded region [0.10 .. 0.90] so wide blur never clips FBO borders
    vec2 fitUv = q / 0.78;
    if (uCustomAspect.x > 1.0) {
      fitUv.y *= uCustomAspect.x;
    } else {
      fitUv.x /= max(uCustomAspect.x, 0.01);
    }
    vec2 texUv = fitUv + 0.5;
    if (texUv.x < 0.0 || texUv.x > 1.0 || texUv.y < 0.0 || texUv.y > 1.0) {
      fragColor = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }
    vec4 tex = texture(uCustomTex, vec2(texUv.x, 1.0 - texUv.y));
    if (uCustomMode < 1.5) {
      // Custom grayscale depth map: luminance = height (1.0 closest to glass, 0.0 background/deep)
      float lum = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
      float h = lum * tex.a;
      float alpha = smoothstep(0.04, 0.18, h);
      float padBias = smoothstep(0.68, 0.96, h);
      fragColor = vec4(h, alpha, padBias, 1.0);
    } else {
      // Custom silhouette PNG/SVG: synthesize plausible 3D depth dome + fingertip bias
      float alpha = tex.a;
      // Estimate local interior thickness by sampling 4 neighbors
      vec2 stepUv = vec2(0.022);
      float nb = 0.25 * (
        texture(uCustomTex, vec2(texUv.x + stepUv.x, 1.0 - texUv.y)).a +
        texture(uCustomTex, vec2(texUv.x - stepUv.x, 1.0 - texUv.y)).a +
        texture(uCustomTex, vec2(texUv.x, 1.0 - (texUv.y + stepUv.y))).a +
        texture(uCustomTex, vec2(texUv.x, 1.0 - (texUv.y - stepUv.y))).a
      );
      float topProximity = smoothstep(-0.42, 0.35, q.y);
      float h = alpha * mix(0.32, 0.96, clamp(0.45 * nb + 0.55 * topProximity, 0.0, 1.0));
      float padBias = alpha * smoothstep(0.62, 0.94, h);
      fragColor = vec4(h, alpha, padBias, 1.0);
    }
    return;
  }

  // Built-in continuous 3D anatomical right human hand SDF in padded space [-1.28, 1.28]
  // Extra 28% padding guarantees wide frosted blur never clips FBO edges!
  vec2 p = (vUv - 0.5) * 2.56;

  // Stick-slip shear: fingertips (upper hand) grip the frosted glass while lower palm & wrist flex opposite to drag
  float wristShearMask = smoothstep(0.26, -0.58, p.y);
  p -= uShear * 0.16 * wristShearMask;

  // Natural gentle ergonomic approach angle (~-5 deg)
  float ang0 = -0.085;
  float ca = cos(ang0), sa = sin(ang0);
  p = mat2(ca, -sa, sa, ca) * p;

  // Hertzian outward finger splay (~3.5% under heavy press) + fleshy pad contact widening (a ∝ F^(1/3))
  float splay = 0.042 * uHertz;
  float padWiden = 1.0 + 0.145 * uHertz;
  float tipR = 1.0 + 0.17 * uHertz;

  // ---- 1. FIVE ARTICULATED ANATOMICAL FINGERS ----
  // Thumb (left opposable, strong thenar base, subtle knuckle bend, fleshy distal pad)
  vec2 thBase = vec2(-0.30, -0.17);
  vec2 thKnuck = vec2(-0.54, 0.00) + vec2(-splay * 1.2, splay * 0.2);
  vec2 thTip = vec2(-0.71, 0.16) + vec2(-splay * 1.7, splay * 0.45);
  vec2 th1 = segDome(p, thBase, thKnuck, 0.118 * padWiden, 0.095 * padWiden, 0.78, 0.80, 0.30, 0.0);
  vec2 th2 = segDome(p, thKnuck, thTip, 0.092 * padWiden, 0.075 * tipR, 0.81, 0.96, 0.28, 1.0);

  // Index finger (3 anatomical joints, slight organic inward curve)
  vec2 ixMcp = vec2(-0.245, 0.11);
  vec2 ixPip = vec2(-0.32, 0.41) + vec2(-splay * 0.85, splay * 0.35);
  vec2 ixTip = vec2(-0.355, 0.695) + vec2(-splay * 1.3, splay * 0.75);
  vec2 ix1 = segDome(p, ixMcp, ixPip, 0.084 * padWiden, 0.072 * padWiden, 0.80, 0.72, 0.27, 0.0);
  vec2 ix2 = segDome(p, ixPip, ixTip, 0.071 * padWiden, 0.056 * tipR, 0.72, 0.985, 0.25, 1.0);

  // Middle finger (tallest, central axis)
  vec2 mdMcp = vec2(-0.055, 0.145);
  vec2 mdPip = vec2(-0.060, 0.48) + vec2(-splay * 0.15, splay * 0.50);
  vec2 mdTip = vec2(-0.048, 0.805) + vec2(-splay * 0.2, splay * 0.90);
  vec2 md1 = segDome(p, mdMcp, mdPip, 0.086 * padWiden, 0.074 * padWiden, 0.82, 0.73, 0.27, 0.0);
  vec2 md2 = segDome(p, mdPip, mdTip, 0.073 * padWiden, 0.058 * tipR, 0.73, 1.00, 0.25, 1.0);

  // Ring finger (slightly shorter, gentle ulnar splay)
  vec2 rgMcp = vec2(0.132, 0.125);
  vec2 rgPip = vec2(0.19, 0.44) + vec2(splay * 0.60, splay * 0.40);
  vec2 rgTip = vec2(0.245, 0.73) + vec2(splay * 1.05, splay * 0.78);
  vec2 rg1 = segDome(p, rgMcp, rgPip, 0.082 * padWiden, 0.070 * padWiden, 0.80, 0.71, 0.27, 0.0);
  vec2 rg2 = segDome(p, rgPip, rgTip, 0.069 * padWiden, 0.054 * tipR, 0.71, 0.98, 0.25, 1.0);

  // Pinky finger (lower metacarpal drop, slender, curved outward)
  vec2 pkMcp = vec2(0.295, 0.04);
  vec2 pkPip = vec2(0.41, 0.285) + vec2(splay * 1.05, splay * 0.22);
  vec2 pkTip = vec2(0.515, 0.50) + vec2(splay * 1.60, splay * 0.50);
  vec2 pk1 = segDome(p, pkMcp, pkPip, 0.071 * padWiden, 0.059 * padWiden, 0.76, 0.68, 0.25, 0.0);
  vec2 pk2 = segDome(p, pkPip, pkTip, 0.058 * padWiden, 0.046 * tipR, 0.68, 0.945, 0.23, 1.0);

  // ---- 2. SCULPTED PALM, METACARPAL CUSHIONS & RECEDING WRIST ----
  // Core palm volume (smooth organic trapezoid)
  vec2 palmCore = ellipDome(p, vec2(0.02, -0.11), vec2(0.365 * padWiden, 0.345), -0.05, 0.76, 0.24);
  // Upper metacarpal knuckle cushion (presses cleanly right below finger bases)
  vec2 metaPad = segDome(p, vec2(-0.24, 0.08), vec2(0.28, 0.02), 0.125 * padWiden, 0.112 * padWiden, 0.885, 0.86, 0.24, 0.35);
  // Thenar eminence (fleshy thumb mound — key glass contact zone!)
  vec2 thenar = ellipDome(p, vec2(-0.20, -0.23), vec2(0.195 * padWiden, 0.225 * padWiden), 0.42, 0.925, 0.26);
  // Hypothenar eminence (outer pinky palm heel — key glass contact zone!)
  vec2 hypothenar = ellipDome(p, vec2(0.245, -0.22), vec2(0.145 * padWiden, 0.245 * padWiden), -0.18, 0.91, 0.25);
  // Carpal heel bridge
  vec2 heel = ellipDome(p, vec2(0.01, -0.37), vec2(0.23 * padWiden, 0.125), 0.02, 0.83, 0.26);
  // Interdigital thumb-index web (purlicue fold)
  vec2 thumbWeb = ellipDome(p, vec2(-0.34, -0.01), vec2(0.115, 0.105), 0.55, 0.62, 0.22);

  // Receding wrist & forearm plunging deep behind the frosted glass (h drops 0.62 -> 0.04)
  vec2 wrist = segDome(p, vec2(0.01, -0.39), vec2(0.085, -1.16), 0.215, 0.245, 0.62, 0.04, 0.26, 0.0);

  // ---- 3. SMOOTH ANATOMICAL BLENDING ----
  float sd = th1.y;
  sd = smin(sd, th2.y, 0.032);
  sd = smin(sd, ix1.y, 0.030);
  sd = smin(sd, ix2.y, 0.026);
  sd = smin(sd, md1.y, 0.028);
  sd = smin(sd, md2.y, 0.026);
  sd = smin(sd, rg1.y, 0.028);
  sd = smin(sd, rg2.y, 0.026);
  sd = smin(sd, pk1.y, 0.028);
  sd = smin(sd, pk2.y, 0.024);
  sd = smin(sd, palmCore.y, 0.075);
  sd = smin(sd, metaPad.y, 0.065);
  sd = smin(sd, thenar.y, 0.085);
  sd = smin(sd, hypothenar.y, 0.080);
  sd = smin(sd, heel.y, 0.075);
  sd = smin(sd, thumbWeb.y, 0.070);
  sd = smin(sd, wrist.y, 0.095);

  // Smooth elevation heightfield fusion
  float h = 0.0;
  h = smax(h, palmCore.x, 0.06);
  h = smax(h, metaPad.x, 0.07);
  h = smax(h, thenar.x, 0.07);
  h = smax(h, hypothenar.x, 0.07);
  h = smax(h, heel.x, 0.06);
  h = smax(h, thumbWeb.x, 0.06);
  h = smax(h, wrist.x, 0.08);
  h = smax(h, th1.x, 0.05);
  h = smax(h, th2.x, 0.045);
  h = smax(h, ix1.x, 0.04);
  h = smax(h, ix2.x, 0.04);
  h = smax(h, md1.x, 0.04);
  h = smax(h, md2.x, 0.04);
  h = smax(h, rg1.x, 0.04);
  h = smax(h, rg2.x, 0.04);
  h = smax(h, pk1.x, 0.04);
  h = smax(h, pk2.x, 0.04);

  // ---- 4. RECESSED HOLLOW PALMAR ARCH (UNMISTAKABLE 3D VOLUME CUE!) ----
  // Soft organic Gaussian palmar cup so fingertips, metacarpal ridge, thenar mound, and
  // hypothenar heel press dark and crisp onto glass while the hollow palm arch stays
  // smoothly recessed (~0.45) and softly misty without a hard geometric rim.
  vec2 archPos = (p - vec2(0.015, -0.135)) / vec2(0.215, 0.195);
  float archMask = exp(-dot(archPos, archPos) * 1.15);
  float archDepth = mix(0.31, 0.22, clamp(uPress * 0.60, 0.0, 0.85));
  h = max(0.0, h - archDepth * archMask);

  // Subtle anatomical crease across mid-palm & finger-base valleys
  float valleyDrop = 0.08 * exp(-pow((p.y - 0.13) / 0.055, 2.0)) * smoothstep(0.34, 0.0, abs(p.x));
  h = max(0.0, h - valleyDrop * (1.0 - 0.35 * archMask));

  // Smooth forearm mist attenuation at lower boundary so wrist recedes organically behind glass
  float forearmFade = smoothstep(-1.14, -0.46, p.y);
  float alpha = smoothstep(0.020, -0.014, sd) * mix(0.18, 1.0, forearmFade);
  h *= mix(0.22, 1.0, smoothstep(-1.05, -0.34, p.y));

  // Explicit pad prominence channel (B): fingertips + thenar + hypothenar + distal metacarpal cushions
  float tipMask = 0.0;
  tipMask = max(tipMask, exp(-dot((p - thTip) / 0.095, (p - thTip) / 0.095)));
  tipMask = max(tipMask, exp(-dot((p - ixTip) / 0.082, (p - ixTip) / 0.082)));
  tipMask = max(tipMask, exp(-dot((p - mdTip) / 0.085, (p - mdTip) / 0.085)));
  tipMask = max(tipMask, exp(-dot((p - rgTip) / 0.080, (p - rgTip) / 0.080)));
  tipMask = max(tipMask, exp(-dot((p - pkTip) / 0.072, (p - pkTip) / 0.072)));
  float palmPads = max(
    exp(-dot((p - vec2(-0.20, -0.23)) / vec2(0.16, 0.19), (p - vec2(-0.20, -0.23)) / vec2(0.16, 0.19))) * 0.85,
    exp(-dot((p - vec2(0.24, -0.22)) / vec2(0.12, 0.21), (p - vec2(0.24, -0.22)) / vec2(0.12, 0.21))) * 0.80
  );
  float padBias = clamp(max(tipMask, palmPads) * alpha, 0.0, 1.0);

  fragColor = vec4(clamp(h, 0.0, 1.0), clamp(alpha, 0.0, 1.0), padBias, 1.0);
}`;

/**
 * Pass 2: Half-resolution Warm Condensation / Mist Ghost Trail FBO.
 * Stamps ONLY the sharpest FTIR contact pads while pressed, then evaporates
 * exponentially via exp(-dt / tau) until cleanly zeroed (0% idle CPU).
 */
const COND_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPrevCond;
uniform sampler2D uHeightTex;
uniform float uClear;
uniform float uDecay;        // exp(-dt / tau)
uniform vec2 uResolution;    // CSS pixel size of viewport stage
uniform vec2 uHandPos;       // hand center in CSS px (origin top-left)
uniform float uHandSize;     // CSS px
uniform float uAngle;        // wrist roll radians
uniform vec2 uTilt3D;        // (pitch, roll) perspective torque
uniform float uPress;        // effective press [0..1.35]
uniform float uHertz;        // pow(F, 1/3)
uniform float uPresence;
uniform float uScrollDeltaY; // shift trail if needed (0 = stays on fixed glass pane)

vec2 toHandUv(vec2 fragPx) {
  vec2 d = fragPx - uHandPos;
  // Flip Y so +Y points toward fingertips
  d.y = -d.y;
  float c = cos(-uAngle), s = sin(-uAngle);
  d = mat2(c, -s, s, c) * d;
  // Subtle 3D perspective foreshortening from tiltX / tiltY
  float persp = 1.0 + (d.x * uTilt3D.x + d.y * uTilt3D.y) / max(uHandSize * 2.2, 1.0);
  d /= max(persp, 0.65);
  float scale = mix(0.92, 1.06, clamp(uPress, 0.0, 1.0)) * (1.0 + 0.03 * uHertz);
  vec2 n = d / (uHandSize * scale * 0.88);
  return n * 0.5 + 0.5;
}

void main() {
  if (uClear > 0.5) {
    fragColor = vec4(0.0);
    return;
  }

  // Slight isotropic mist diffusion + exponential evaporation
  vec2 texel = 1.0 / max(uResolution * 0.5, vec2(1.0));
  float prev = texture(uPrevCond, vUv).r * 0.60
    + texture(uPrevCond, vUv + vec2(texel.x, 0.0)).r * 0.10
    + texture(uPrevCond, vUv - vec2(texel.x, 0.0)).r * 0.10
    + texture(uPrevCond, vUv + vec2(0.0, texel.y)).r * 0.10
    + texture(uPrevCond, vUv - vec2(0.0, texel.y)).r * 0.10;

  // Quantization-safe decay: tiny floor subtraction guarantees RGBA8 reaches exact 0.0
  float nextCond = max(0.0, prev * uDecay - 0.0022);

  // Stamp sharp FTIR contact pads onto glass when pressed firmly
  if (uPress > 0.24 && uPresence > 0.05) {
    vec2 fragPx = vec2(vUv.x * uResolution.x, (1.0 - vUv.y) * uResolution.y);
    vec2 huv = toHandUv(fragPx);
    if (huv.x > 0.02 && huv.x < 0.98 && huv.y > 0.02 && huv.y < 0.98) {
      vec3 samp = textureLod(uHeightTex, huv, 0.8).rgb;
      float h = samp.r;
      float alpha = samp.g;
      float padBias = samp.b;
      // Only parts physically contacting glass leave warm condensation
      float contactPlane = mix(1.04, 0.80, clamp(uPress, 0.0, 1.15));
      float contact = smoothstep(contactPlane - 0.12, contactPlane + 0.08, h + padBias * 0.08) * alpha;
      float stamp = contact * smoothstep(0.24, 0.95, uPress) * uPresence * 0.62;
      nextCond = max(nextCond, stamp);
    }
  }

  fragColor = vec4(clamp(nextCond, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;

/**
 * Pass 3: Optical Frosted-Glass Per-Pixel Depth-Scattering & FTIR Contact Shader.
 * Evaluates 24-tap golden-angle Vogel-disc scatter-gather over the mipmapped 3D heightfield:
 *   dist = max(0.0, glassZ - h(x, y))
 *   sigma(q) = pressBlur + k * dist
 * Creates unmistakable 3D volume: fingertips & palm heel lock razor-sharp dark on press
 * while hollow palm center and receding wrist remain softly scattered in frosted mist.
 */
const DISPLAY_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uHeightTex;
uniform sampler2D uCondTex;
uniform vec2 uResolution;     // CSS px
uniform vec2 uHandPos;        // hand center in CSS px (top-left origin)
uniform float uHandSize;      // CSS px
uniform float uAngle;         // wrist roll rad
uniform vec2 uTilt3D;         // 3D perspective torque (tiltX, tiltY)
uniform float uPress;         // continuous spring force [0..1.35]
uniform float uHertz;         // pow(F, 1/3)
uniform float uPresence;      // [0..1]
uniform float uIdleBlur;      // px (default 16)
uniform float uPressBlur;     // px (default 1.5)
uniform float uIdleOpacity;   // default 0.45
uniform float uPressOpacity;  // default 0.95
uniform float uFrostDepth;    // optical scattering depth multiplier (default 1.0)
uniform float uUseCond;       // 1.0 if condensation enabled
uniform float uIsDiffMode;    // 1.0 for difference/exclusion (white ink), 0.0 for normal/multiply
uniform vec3 uHandColor;      // shadow RGB for normal/multiply modes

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
  float persp = 1.0 + (d.x * uTilt3D.x + d.y * uTilt3D.y) / max(uHandSize * 2.2, 1.0);
  persp = clamp(persp, 0.72, 1.35);
  perspScale = persp;
  d /= persp;
  float scale = mix(0.92, 1.06, clamp(uPress, 0.0, 1.0)) * (1.0 + 0.03 * uHertz);
  vec2 n = d / (uHandSize * scale * 0.88);
  return n * 0.5 + 0.5;
}

void main() {
  vec2 fragPx = vec2(vUv.x * uResolution.x, (1.0 - vUv.y) * uResolution.y);

  // Sample warm condensation ghost imprint (lives across entire frosted pane)
  float condVal = uUseCond > 0.5 ? texture(uCondTex, vUv).r : 0.0;

  float perspScale = 1.0;
  vec2 huv = toHandUv(fragPx, perspScale);

  // Subtle etched frosted-glass micro-grain anchored to physical viewport pixels
  float fineGrain = hash21(floor(gl_FragCoord.xy)) - 0.5;

  float handDensity = 0.0;
  float ftirCore = 0.0;

  // Tight bounding-box early-out when far from hand silhouette
  if (uPresence > 0.005 && huv.x > -0.14 && huv.x < 1.14 && huv.y > -0.14 && huv.y < 1.14) {
    float pClamped = clamp(uPress, 0.0, 1.25);

    // Distance of the frosted glass plane relative to the hand's normalized elevation h in [0..1]:
    //   Hover (press=0): glassZ = 1.48 -> even fingertips (h=1.0) sit 0.48 units behind glass (soft mist)
    //   Light press (0.45): glassZ = 1.03 -> fingertips hit dist ≈ 0 FIRST while palm is still misty
    //   Full press (1.0+): glassZ = 0.87 -> fingertips, thumb mound & palm heel hit dist = 0 (razor sharp!),
    //                      recessed hollow palm arch (h=0.42) stays at dist=0.45 (ghostly misty volume!),
    //                      receding wrist (h=0.12) stays at dist=0.75 (deep soft blur!)
    float glassZ = mix(1.48, 0.86, clamp(pClamped, 0.0, 1.12));

    // Convert pixel blur budgets into normalized hand-UV radii
    float uvPerPx = 1.0 / max(uHandSize * 1.76 * perspScale, 1.0);
    float sigmaMinUv = max(0.0022, uPressBlur * uvPerPx);
    float maxScatterPx = max(uIdleBlur, 4.0) * uFrostDepth * 1.45;
    float maxRadiusUv = clamp(maxScatterPx * uvPerPx, 0.015, 0.20);

    // 1. Sharp local sample for crisp FTIR contact pads & near-glass ridges
    vec3 centerSample = textureLod(uHeightTex, clamp(huv, 0.0, 1.0), 0.0).rgb;
    float cH = centerSample.r;
    float cAlpha = centerSample.g;
    float cPad = centerSample.b;

    // 2. 24-tap Golden-Angle Vogel Disc optical frosted-glass scatter-gather
    const int TAPS = 24;
    const float GOLDEN_ANGLE = 2.39996323;
    // Slight deterministic per-pixel rotation dithers taps smoothly into silky optical frost
    float rotJitter = hash21(floor(gl_FragCoord.xy * 0.5)) * 6.2831853;

    float accumLight = 0.0;
    float accumWeight = 0.0;

    for (int i = 0; i < TAPS; i++) {
      float fi = (float(i) + 0.5) / float(TAPS);
      float rNorm = sqrt(fi);
      float theta = float(i) * GOLDEN_ANGLE + rotJitter;
      vec2 offsetUv = vec2(cos(theta), sin(theta)) * (rNorm * maxRadiusUv);
      vec2 q = huv + offsetUv;

      // Pick gentle mip LOD proportional to ring radius to eliminate high-freq ringing
      float tapLod = clamp(rNorm * 3.1 * uFrostDepth, 0.0, 3.6);
      vec3 s = (q.x >= 0.0 && q.x <= 1.0 && q.y >= 0.0 && q.y <= 1.0)
        ? textureLod(uHeightTex, q, tapLod).rgb
        : vec3(0.0);

      float hq = s.r;
      float aq = s.g;
      float padq = s.b;

      // Exact optical distance from glass at emitter q: dist = max(0, glassZ - h(q))
      float dist = max(0.0, glassZ - (hq + padq * 0.04 * uHertz));

      // Per-pixel variable scattering blur radius: sigma = sigma0 + k * dist
      float sigmaPx = uPressBlur + dist * max(uIdleBlur - uPressBlur, 2.0) * 1.85 * uFrostDepth;
      float sigmaUv = max(sigmaMinUv, sigmaPx * uvPerPx);

      float distSq = dot(offsetUv, offsetUv);
      float gauss = exp(-distSq / max(2.0 * sigmaUv * sigmaUv, 1e-6));
      // Normalize Gaussian peak subtly so closer emitters read darker & denser while distant emitters scatter weakly
      float depthAtten = mix(1.0, 0.24, smoothstep(0.02, 0.92, dist));

      accumLight += aq * gauss * depthAtten;
      accumWeight += gauss;
    }

    float scattered = accumLight / max(accumWeight, 1e-4);

    // 3. Direct FTIR (Frustrated Total Internal Reflection) crisp contact core!
    // Where skin physically compresses into the frosted surface (dist -> 0), refractive-index
    // matching kills frost scatter and produces a crisp, organic dark contact patch.
    float cDist = max(0.0, glassZ - (cH + cPad * 0.06 * uHertz));
    // Hertzian nonlinear contact pad expansion a ∝ F^(1/3) with soft photographic feather
    float hertzMargin = 0.065 + 0.105 * uHertz;
    float contactStrength = smoothstep(hertzMargin, 0.0, cDist) * cAlpha * smoothstep(0.16, 0.92, pClamped);
    ftirCore = pow(clamp(contactStrength, 0.0, 1.0), 0.86);

    // Subtle anatomical shading: raised ridges & knuckles read slightly denser than recessed palm cup
    float volumeBoost = mix(0.68, 1.12, smoothstep(0.28, 0.95, cH));
    float baseShadow = clamp(scattered * volumeBoost, 0.0, 1.0);

    // Blend smoothly between misty hover density and crisp FTIR pressed contact
    float hoverWeight = mix(uIdleOpacity, uPressOpacity * 0.76, smoothstep(0.0, 0.85, pClamped));
    float rawDensity = max(baseShadow * hoverWeight, ftirCore * uPressOpacity);

    // Subtle micro-etched frosted glass grain (strongest near glass contact transition)
    float grainAmt = (0.018 + 0.032 * ftirCore) * smoothstep(0.04, 0.4, rawDensity);
    handDensity = clamp((rawDensity + fineGrain * grainAmt) * uPresence, 0.0, 0.98);
  }

  // Combine live 3D hand + warm evaporating condensation imprint on the glass pane
  float condDensity = condVal * (0.28 + 0.04 * fineGrain) * smoothstep(0.02, 0.25, condVal);
  float totalDensity = clamp(max(handDensity, condDensity) + min(handDensity, condDensity) * 0.16, 0.0, 0.98);

  if (totalDensity < 0.002) {
    fragColor = vec4(0.0);
    return;
  }

  if (uIsDiffMode > 0.5) {
    // Premultiplied pure white ink -> in mix-blend-mode: difference:
    //   Light frosted glass -> deep sculptural charcoal hand shadow
    //   Dark editorial typography -> razor-sharp crisp white inverted text!
    fragColor = vec4(vec3(totalDensity), totalDensity);
  } else {
    // Premultiplied dark ink for normal / multiply blend modes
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
    const heightTarget = createFboTex(gl, HEIGHT_FBO_SIZE, HEIGHT_FBO_SIZE, true);
    if (!vao || !heightTarget) {
        if (vao) gl.deleteVertexArray(vao);
        gl.deleteProgram(progHeight);
        gl.deleteProgram(progCond);
        gl.deleteProgram(progDisplay);
        return null;
    }

    // 1x1 dummy transparent texture for custom slot when unused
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
    let customMode = 0; // 0 = built-in SDF, 1 = depthMapSrc, 2 = silhouetteSrc
    let customAspect = 1.0;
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

    // Cache uniform locations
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
                customAspect = img.naturalWidth > 0 && img.naturalHeight > 0
                    ? img.naturalWidth / img.naturalHeight
                    : 1.0;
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

            // PASS 1: Bake continuous 3D anatomical heightfield & generate trilinear mipmaps
            if (heightDirty || p.needsHeightBake) {
                heightDirty = false;
                gl.bindFramebuffer(gl.FRAMEBUFFER, heightTarget.fbo);
                gl.viewport(0, 0, HEIGHT_FBO_SIZE, HEIGHT_FBO_SIZE);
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

            // PASS 2: Half-resolution Warm Condensation / Mist Ghost Imprint Feedback FBO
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
                gl.drawArrays(gl.TRIANGLES, 0, 3);

                condPing = 1 - condPing;
                activeCondTex = writeFbo.tex;
            }

            // PASS 3: Per-Pixel Optical Frosted-Glass Scattering & FTIR Display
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
 * Graceful Canvas2D fallback when WebGL2 is unavailable (renders layered fingertip/palm depth blobs).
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
            const blurPx = lerp(p.idleBlur, p.pressBlur, clamp(p.press, 0, 1));
            const alpha = lerp(p.idleOpacity, p.pressOpacity, clamp(p.press, 0, 1)) * p.presence;
            ctx.save();
            ctx.translate(p.handX, p.handY);
            ctx.rotate(p.angleRad);
            const s = (p.handSize / 220) * lerp(0.92, 1.06, clamp(p.press, 0, 1));
            ctx.scale(s, s);
            ctx.globalAlpha = clamp(alpha, 0, 1);
            ctx.filter = blurPx > 0.5 ? `blur(${blurPx.toFixed(1)}px)` : 'none';
            ctx.fillStyle = fill;
            const pads: Array<[number, number, number, number]> = [
                [-72, -16, 17, 22],
                [-36, -78, 13, 36],
                [-5, -92, 14, 42],
                [26, -82, 13, 38],
                [56, -54, 11, 28],
                [-20, 26, 24, 30],
                [26, 24, 20, 30],
                [2, 6, 42, 34],
            ];
            for (let i = 0; i < pads.length; i++) {
                const [px, py, rx, ry] = pads[i];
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
        let pressBlur = typeof options.pressBlur === 'number' ? Math.max(0, options.pressBlur) : 1.5;
        let idleOpacity = typeof options.idleOpacity === 'number' ? clamp(options.idleOpacity, 0, 1) : 0.45;
        let pressOpacity = typeof options.pressOpacity === 'number' ? clamp(options.pressOpacity, 0, 1) : 0.95;
        let stiffness = typeof options.stiffness === 'number' && options.stiffness > 1 ? options.stiffness : 140;
        let damping = typeof options.damping === 'number' && options.damping > 0.5 ? options.damping : 18;
        let maxTilt = typeof options.tilt === 'number' ? clamp(options.tilt, 0, 45) : 18;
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
        let condensation = options.condensation !== false;
        let condensationDecay =
            typeof options.condensationDecay === 'number' ? clamp(options.condensationDecay, 0.25, 4.0) : 1.2;
        let dragShear = typeof options.dragShear === 'number' ? clamp(options.dragShear, 0, 2.0) : 1.0;
        const respectReducedMotion = options.respectReducedMotion ?? true;

        const reducedMotionQuery =
            typeof window !== 'undefined' && typeof window.matchMedia === 'function'
                ? window.matchMedia('(prefers-reduced-motion: reduce)')
                : null;
        let isReducedMotion = respectReducedMotion && (reducedMotionQuery?.matches ?? false);

        // Preserve original inline styles for clean destroy()
        const elStyle = el.style as CSSStyleDeclaration & { webkitUserSelect?: string };
        const origPosition = el.style.position;
        const origCursor = el.style.cursor;
        const origUserSelect = el.style.userSelect;
        const origWebkitUserSelect = elStyle.webkitUserSelect ?? '';
        const computedPos = typeof window !== 'undefined' ? window.getComputedStyle(el).position : '';
        if (!pageMode && (!computedPos || computedPos === 'static')) {
            el.style.position = 'relative';
        }

        // Optional lightweight frosted glass satin sheen layer (separate from difference-blended hand!)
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
            `background-image:linear-gradient(135deg,rgba(255,255,255,0.22) 0%,rgba(255,255,255,0.03) 42%,rgba(255,255,255,0.14) 100%),${FROSTED_NOISE_BG};`,
            'background-size:100% 100%, 128px 128px;',
            'opacity:0.38;',
            'mix-blend-mode:soft-light;',
        ].join('');

        // Blending stage root (mix-blend-mode lives on the stacking-context root)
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

        // Optical WebGL2 (or Canvas2D fallback) canvas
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

        // Layout metrics & scrollport sync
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

        // 120Hz Physics State
        const restX = () => boxWidth * 0.56;
        const restY = () => boxHeight * 0.52;

        let curX = restX();
        let curY = restY();
        let targetX = curX;
        let targetY = curY;
        let vx = 0;
        let vy = 0;

        // 3D wrist roll + perspective pitch/roll torque
        let curTiltDeg = 0;
        let tiltX = 0;
        let tiltY = 0;

        // Stick-slip drag shear spring (fingertips stick, palm/wrist shear)
        let shearX = 0;
        let shearY = 0;
        let shearVx = 0;
        let shearVy = 0;
        let targetShearX = 0;
        let targetShearY = 0;

        // Press force spring + hold-pressure build (0 -> 1) -> Hertzian a ∝ F^(1/3)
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

        // Warm condensation FBO energy tracker for guaranteed 0% idle sleep
        let condensationEnergy = 0;

        // Grab-to-scroll state
        let isPressed = false;
        let isGrabbing = false;
        let activePointerId: number | null = null;
        let grabStartY = 0;
        let lastDragX = 0;
        let lastDragY = 0;
        let lastDragTime = 0;
        let dragMoved = false;
        let scrollVel = 0; // px / sec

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
            const rawForce = clamp((press * 0.82 + holdPressure * 0.28) * pressForce, 0, 1.35);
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

        // Initial resting frosted frame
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
                // Prevent any browser text-selection drag sweep while physically grabbing glass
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

                // Stick-slip drag shear: fingertips grip glass while palm/wrist shear opposite to drag velocity
                const dragVelX = (dx / dtMs) * 1000;
                const dragVelY = (dy / dtMs) * 1000;
                targetShearX = clamp(-dragVelX * 0.00055 * dragShear, -0.55, 0.55);
                targetShearY = clamp(dragVelY * 0.00065 * dragShear, -0.65, 0.65);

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
            scrollVel = 0; // cancel inertial coasting immediately on touch/press

            const canGrab = grabScroll && !interactiveHit;
            if (canGrab) {
                // Critical fix: prevent native browser text selection on mouse drag over editorial copy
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
                if (showWhenIdle) {
                    targetPresence = 0.85;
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

                // Fixed-timestep 120Hz contact-mechanics & optical spring integration
                accumulator += frameDt;
                let steps = 0;
                while (accumulator >= FIXED_DT && steps < 8) {
                    const dt = FIXED_DT;

                    // 1. Hand cursor spring-damper
                    const ax = stiffness * (targetX - curX) - damping * vx;
                    const ay = stiffness * (targetY - curY) - damping * vy;
                    vx += ax * dt;
                    vy += ay * dt;
                    curX += vx * dt;
                    curY += vy * dt;

                    // 2. 3D Perspective Torque (tiltX, tiltY) & Wrist Roll
                    const desiredRoll = clamp(vx * 0.015, -maxTilt, maxTilt);
                    curTiltDeg += (desiredRoll - curTiltDeg) * (1 - Math.exp(-14 * dt));

                    const desiredTiltX = clamp(vx * 0.00055 - shearX * 0.45, -0.42, 0.42);
                    const desiredTiltY = clamp(-vy * 0.00055 + shearY * 0.45, -0.42, 0.42);
                    tiltX += (desiredTiltX - tiltX) * (1 - Math.exp(-12 * dt));
                    tiltY += (desiredTiltY - tiltY) * (1 - Math.exp(-12 * dt));

                    // 3. Stick-slip shear spring (rebounds smoothly when hand lifts or drag slows)
                    if (!isGrabbing || performance.now() - lastDragTime > 45) {
                        targetShearX *= Math.exp(-14 * dt);
                        targetShearY *= Math.exp(-14 * dt);
                    }
                    const sax = 190 * (targetShearX - shearX) - 22 * shearVx;
                    const say = 190 * (targetShearY - shearY) - 22 * shearVy;
                    shearVx += sax * dt;
                    shearVy += say * dt;
                    shearX += shearVx * dt;
                    shearY += shearVy * dt;

                    // 4. Press-to-glass spring + gradual hold-pressure build (0 -> 1)
                    const pressAccel = 260 * (targetPress - press) - 24 * pressVel;
                    pressVel += pressAccel * dt;
                    press = clamp(press + pressVel * dt, 0, 1);

                    if (isPressed) {
                        holdPressure += (1 - holdPressure) * (1 - Math.exp(-2.8 * dt));
                    } else {
                        holdPressure += (0 - holdPressure) * (1 - Math.exp(-11 * dt));
                    }

                    // 5. Presence fade
                    presence += (targetPresence - presence) * (1 - Math.exp(-10 * dt));

                    accumulator -= FIXED_DT;
                    steps++;
                }

                // 6. Inertial grab-to-scroll momentum decay after release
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

                // 7. Track warm condensation energy for deterministic zero-CPU sleep
                const effPress = clamp((press * 0.82 + holdPressure * 0.28) * pressForce, 0, 1.35);
                if (condensation) {
                    condensationEnergy = Math.max(0, condensationEnergy * Math.exp(-frameDt / condensationDecay) - 0.0022);
                    if (effPress > 0.24 && presence > 0.05) {
                        condensationEnergy = Math.max(
                            condensationEnergy,
                            clamp((effPress - 0.24) / 0.71, 0, 1) * presence
                        );
                    }
                } else {
                    condensationEnergy = 0;
                }

                // Auto-sleep check: zero idle CPU once springs, shear, scroll & condensation settle!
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
                const condSettled = condensationEnergy < 0.004;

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
                    condensationDecay = clamp(next.condensationDecay, 0.25, 4.0);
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

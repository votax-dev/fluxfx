import type { FXOptions, FXPlugin, FrostedHandBlendMode, FrostedHandTone } from '../../core/types';
import {
    acquireExternalWebGLContext,
    releaseExternalWebGLContext,
    type ExternalWebGLContextLease,
} from '../../core/webglBudget';

const INTERACTIVE_SELECTOR =
    'a, button, input, textarea, select, option, label, summary, [contenteditable="true"], [role="button"], [role="link"], [data-fx-no-grab]';

const FIXED_DT = 1 / 120;
const MAX_FRAME_DT = 0.05;
// Extra-tall 2:3 portrait heightfield FBO (384x576) holding full slender hand + continuous extended forearm
// with generous internal zero-occupancy safety margins so no straight horizontal crop edge can ever appear.
const HEIGHT_FBO_W = 384;
const HEIGHT_FBO_H = 576;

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

function normalizeTone(raw: unknown): FrostedHandTone {
    if (raw === 'warm-skin' || raw === 'ice' || raw === 'noir') return raw;
    return 'noir';
}

function toneToIndex(tone: FrostedHandTone): number {
    if (tone === 'warm-skin') return 1;
    if (tone === 'ice') return 2;
    return 0;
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
        `<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.92" numOctaves="2" stitchTiles="stitch"/></filter>` +
        `<rect width="128" height="128" filter="url(#n)" opacity="0.48"/>` +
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

function findInteractiveTarget(target: EventTarget | null, root: HTMLElement): HTMLElement | null {
    if (!(target instanceof Element)) return null;
    const hit = target.closest(INTERACTIVE_SELECTOR);
    if (!hit || hit === root || !root.contains(hit)) return null;
    return hit instanceof HTMLElement ? hit : null;
}

// ============================================================================
// WebGL2 Shaders v4 (Flatbed-Scanner Contact Realism & Zero Forearm Crop Edge):
// - Continuous 2:3 Portrait Heightfield + Seamless Procedural Forearm Sleeve Extension
// - Guaranteed 0.000 Internal Border Safety Vignette (impossible to show bottom crop line)
// - Flatbed-Scanner Pad-vs-Crease Depth Shading (~0.97 flush pads vs ~0.78-0.84 soft recesses, zero white hole)
// - Tight Two-Lobe Optical Scattering (Lobe A ~1.1px crisp FTIR core + Lobe B ~4.5px delicate glass glow)
// - Physical Friction Stick-Slip Shear + Ultra-Tight 6-10px Fingertip Condensation + Dual-Hand Multi-Touch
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
 * Pass 1: Continuous 3D Hand + Extended Seamless Forearm Sleeve (384x576 mipmapped FBO).
 *
 * Outputs:
 *   R = z(x, y) in [0, 1] — glass-contact depth:
 *         0.02..0.10 = flush fingertip pads, thumb pad, metacarpal ridge, thenar & hypothenar heels
 *         0.16..0.32 = subtly recessed mid-phalanges, joint valleys, palmar arch & palm flex creases
 *         0.36..1.00 = receding wrist & extended forearm dissolving seamlessly into mist
 *   G = occ(x, y) in [0, 1] — SOLID 1.0 across entire hand & palm, tapering cleanly to exact 0.0 well inside v=0.08
 *   B = tipPad(x, y) in [0, 1] — ultra-tight 6-10px distal fingertip pads (for opt-in condensation only)
 *   A = 1.0
 */
const HEIGHT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform float uHertz;         // pow(F, 1/3) in [0..1.15] — Hertzian contact pad widening & splay
uniform float uPress;         // initial touch contact [0..1]
uniform float uForce;         // progressive hold force F [0..1.25] ramping over ~0.25-0.35s
uniform float uMorph;         // smooth pose morph 0.0 = relaxed hover -> 1.0 = flat pressed open
uniform vec2 uShear;          // physical friction stick-slip shear (fingertips grip, palm/forearm shear)
uniform sampler2D uCustomTex;
uniform sampler2D uRelaxedTex;
uniform float uCustomMode;    // 0 = built-in slender SDF, 1 = depthMapSrc, 2 = silhouetteSrc
uniform float uHasRelaxed;    // 1.0 when relaxedDepthMapSrc is loaded
uniform vec2 uCustomAspect;   // (texW/texH, 1.0)

float smin(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / max(k, 1e-4);
  return min(a, b) - h * h * k * 0.25;
}

float smax(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / max(k, 1e-4);
  return max(a, b) + h * h * k * 0.25;
}

float segDist2D(vec2 p, vec2 a, vec2 b) {
  vec2 ba = b - a;
  float t = clamp(dot(p - a, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(p - mix(a, b, t));
}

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
  float contour = 1.0 - 0.04 * sin(t * 3.14159265) - tipPad * 0.055 * smoothstep(0.76, 1.0, t);
  float r = mix(ra, rb, t) * contour;
  float d = length(p - mix(a, b, t));
  float sd = d - r;
  float u = clamp(d / max(r, 1e-4), 0.0, 1.0);
  float dome = sqrt(max(0.0, 1.0 - u * u));
  float flatDome = mix(dome, pow(dome, 0.72), clamp(uHertz * 0.45, 0.0, 0.58));
  float centerH = mix(hA, hB, t) + tipPad * 0.07 * smoothstep(0.58, 0.96, t) * dome;
  float h = clamp(centerH - domeAmp * (1.0 - flatDome), 0.0, 1.0);
  return vec2(sd, h);
}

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

float sampleDepthLum(sampler2D tex, vec2 uv) {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
  vec4 t = texture(tex, vec2(uv.x, 1.0 - uv.y));
  return dot(t.rgb, vec3(0.299, 0.587, 0.114)) * t.a;
}

void main() {
  // Strict internal border safety vignette: guarantees occupancy == 0.0 well inside all FBO edges
  // (v = 0.08..0.22 bottom, 0.04 sides) so NO straight crop line can ever leak into mipmaps!
  float edgeSafety = smoothstep(0.07, 0.22, vUv.y)
    * smoothstep(0.02, 0.08, vUv.x)
    * smoothstep(0.02, 0.08, 1.0 - vUv.x)
    * smoothstep(0.015, 0.06, 1.0 - vUv.y);

  // Custom grayscale depthMapSrc (+ optional relaxedDepthMapSrc pose morph) or silhouetteSrc
  if (uCustomMode > 0.5) {
    // 2:3 portrait FBO aspect (384 / 576 = 0.6667); place hand cleanly in upper 78% leaving
    // generous space below the wrist for our seamless tapered forearm sleeve extension!
    vec2 fboAspect = vec2(384.0 / 576.0, 1.0);
    vec2 p = (vUv - vec2(0.5, 0.57)) * fboAspect;

    // Physical friction stick-slip shear: fingertips anchor near top while palm/wrist shear smoothly
    float scale = 1.0 / (1.0 + uHertz * 0.024);
    vec2 q = p * scale;
    float shearMask = smoothstep(0.20, -0.38, q.y);
    q -= uShear * 0.095 * shearMask;

    float targetH = 0.78;
    float targetW = targetH * uCustomAspect.x;
    if (targetW > 0.58) {
      float shrink = 0.58 / targetW;
      targetW *= shrink;
      targetH *= shrink;
    }
    vec2 texUv = vec2(q.x / max(targetW, 1e-4), q.y / max(targetH, 1e-4)) + 0.5;

    if (uCustomMode < 1.5) {
      float m = smoothstep(0.0, 1.0, clamp(uMorph, 0.0, 1.0));
      float hertzClamped = clamp(uHertz, 0.0, 1.15);
      float h = 0.0;

      // Subtle Hertzian outward finger splay (~2.8-3.5%) as firm hold force F builds
      vec2 splayPivot = vec2(0.495, 0.48);
      vec2 splayRel = texUv - splayPivot;
      float splayMask = smoothstep(0.45, 0.80, texUv.y);
      vec2 baseUv = splayPivot + vec2(
        splayRel.x / (1.0 + 0.032 * hertzClamped * splayMask),
        splayRel.y / (1.0 + 0.018 * hertzClamped * splayMask)
      );

      if (baseUv.x > -0.02 && baseUv.x < 1.02 && baseUv.y > -0.02 && baseUv.y < 1.02) {
        vec2 flatUv = baseUv;
        if (uHasRelaxed > 0.5) {
          vec2 pivot = vec2(0.50, 0.48);
          vec2 rel = baseUv - pivot;
          float fingerMask = smoothstep(0.42, 0.78, baseUv.y);
          vec2 uvRelax = pivot + vec2(rel.x / (1.0 + 0.052 * m * fingerMask), rel.y / (1.0 + 0.042 * m * fingerMask));
          flatUv       = pivot + vec2(rel.x * (1.0 + 0.052 * (1.0 - m) * fingerMask), rel.y * (1.0 + 0.042 * (1.0 - m) * fingerMask));
          float hRelax = sampleDepthLum(uRelaxedTex, uvRelax);
          float hFlat  = sampleDepthLum(uCustomTex, flatUv);
          h = mix(hRelax, hFlat, m);
        } else {
          vec2 pivot = vec2(0.50, 0.48);
          vec2 rel = baseUv - pivot;
          float fingerMask = smoothstep(0.45, 0.80, baseUv.y);
          float curlAmt = (1.0 - m) * fingerMask;
          flatUv = pivot + vec2(rel.x * (1.0 + 0.04 * curlAmt), rel.y * (1.0 + 0.045 * curlAmt));
          h = sampleDepthLum(uCustomTex, flatUv);
        }

        // Hertzian Contact Pad Expansion (a ∝ F^(1/3)):
        // Expand & flatten ONLY high-contact zones (fingertips, thumb pad, thenar & hypothenar heels)
        // while keeping knuckle valleys, palmar arch & flex creases clearly sculpted!
        if (hertzClamped > 0.04) {
          vec2 padR = vec2(0.0105, 0.0080) * hertzClamped;
          float hMax = h;
          hMax = max(hMax, sampleDepthLum(uCustomTex, flatUv + vec2( padR.x,  0.0)));
          hMax = max(hMax, sampleDepthLum(uCustomTex, flatUv + vec2(-padR.x,  0.0)));
          hMax = max(hMax, sampleDepthLum(uCustomTex, flatUv + vec2( 0.0,  padR.y)));
          hMax = max(hMax, sampleDepthLum(uCustomTex, flatUv + vec2( 0.0, -padR.y)));
          hMax = max(hMax, sampleDepthLum(uCustomTex, flatUv + vec2( padR.x * 0.72,  padR.y * 0.72)));
          hMax = max(hMax, sampleDepthLum(uCustomTex, flatUv + vec2(-padR.x * 0.72, -padR.y * 0.72)));
          // Restrict dilation strictly to high-contact skin pads (h >= 0.78) so creases & palm arch stay recessed!
          float highContact = smoothstep(0.77, 0.94, hMax) * smoothstep(0.28, 0.44, baseUv.y);
          float dilated = mix(h, min(1.0, hMax * (1.0 + 0.04 * hertzClamped)), highContact * (0.42 + 0.46 * hertzClamped) * m);
          h = max(h, dilated);
        }
      }

      // Seamless wrist-locked forearm sleeve (exact wrist taper at ny=0.72: cx=-0.009, halfW=0.058 -> 0.068)
      // extending softly to vUv.y ≈ 0.08 so dragging near the top edge shows a continuous fading arm with zero cuff step!
      vec2 sleeveA = vec2(-0.009, -0.172);
      vec2 sleeveB = vec2(-0.020, -0.48);
      vec2 sleeveCap = boneCapsule(q, sleeveA, sleeveB, 0.057, 0.067, 0.34, 0.02, 0.14, 0.0);
      float sleeveEnv = smoothstep(-0.11, -0.24, q.y) * smoothstep(-0.48, -0.24, q.y);
      float sleeveOcc = smoothstep(0.022, -0.015, sleeveCap.x) * sleeveEnv;
      float sleeveH = sleeveCap.y * sleeveEnv;

      // Combine texture hand & continuous forearm sleeve cleanly
      float texBottomFade = smoothstep(0.06, 0.24, baseUv.y);
      float texOcc = smoothstep(0.048, 0.165, h) * texBottomFade;
      float occ = clamp(max(texOcc, sleeveOcc), 0.0, 1.0) * edgeSafety;

      float hCombined = max(h * texBottomFade, sleeveH);
      // Preserve flatbed-scanner pad-vs-crease depth contrast (pads z ≈ 0.02..0.09, creases/arch z ≈ 0.18..0.32)
      float zDepth = clamp(1.0 - hCombined, 0.02, 0.99);
      float forearmRecede = smoothstep(-0.12, -0.46, q.y);
      zDepth = clamp(max(zDepth, forearmRecede * 0.94), 0.02, 1.0);

      // Strictly locked 5 fingertip pads + upper thumb pad ONLY (measured exact WebP centers — ZERO palm smudge!)
      float tipSpots = 0.0;
      tipSpots = max(tipSpots, exp(-dot((baseUv - vec2(0.305, 0.692)) / vec2(0.026, 0.032), (baseUv - vec2(0.305, 0.692)) / vec2(0.026, 0.032))));
      tipSpots = max(tipSpots, exp(-dot((baseUv - vec2(0.389, 0.778)) / vec2(0.028, 0.034), (baseUv - vec2(0.389, 0.778)) / vec2(0.028, 0.034))));
      tipSpots = max(tipSpots, exp(-dot((baseUv - vec2(0.489, 0.807)) / vec2(0.029, 0.036), (baseUv - vec2(0.489, 0.807)) / vec2(0.029, 0.036))));
      tipSpots = max(tipSpots, exp(-dot((baseUv - vec2(0.610, 0.779)) / vec2(0.028, 0.034), (baseUv - vec2(0.610, 0.779)) / vec2(0.028, 0.034))));
      tipSpots = max(tipSpots, exp(-dot((baseUv - vec2(0.746, 0.573)) / vec2(0.032, 0.036), (baseUv - vec2(0.746, 0.573)) / vec2(0.032, 0.036))));
      float tipPad = clamp(tipSpots, 0.0, 1.0) * smoothstep(0.16, 0.02, zDepth) * texOcc;

      fragColor = vec4(zDepth, occ, tipPad, 1.0);
    } else {
      vec4 tex = (texUv.x >= 0.0 && texUv.x <= 1.0 && texUv.y >= 0.0 && texUv.y <= 1.0)
        ? texture(uCustomTex, vec2(texUv.x, 1.0 - texUv.y))
        : vec4(0.0);
      float occ = tex.a * edgeSafety;
      float zDepth = mix(0.88, 0.05, smoothstep(0.06, 0.74, texUv.y));
      float tipPad = smoothstep(0.72, 0.84, texUv.y) * occ;
      fragColor = vec4(zDepth, occ, tipPad, 1.0);
    }
    return;
  }

  // ==========================================================================
  // Built-in Slender Human Hand + Continuous Fading Forearm (Zero-Asset SDF)
  // Refined compact tucked pinky, organic finger curve & flatbed-scanner crease relief!
  // ==========================================================================
  vec2 p = vec2((vUv.x - 0.5) * 2.08, (vUv.y - 0.5) * 3.12 - 0.44);

  float shearMask = smoothstep(0.26, -0.82, p.y);
  p -= uShear * 0.13 * shearMask;

  float ang0 = -0.075;
  float ca = cos(ang0), sa = sin(ang0);
  p = mat2(ca, -sa, sa, ca) * p;

  float m = smoothstep(0.0, 1.0, clamp(uMorph, 0.0, 1.0));
  float curl = 1.0 - m;
  float splay = 0.034 * uHertz; // organic Hertzian finger splay (~3%) as hold force F ramps
  float padFlat = 1.0 + 0.095 * uHertz; // progressive Hertzian pad widening a ∝ F^(1/3) on fingertips & palm heels
  float shaftFlat = 1.0 + 0.032 * uHertz;

  float tipH = mix(0.86, 0.99, m);
  float knuckH = mix(0.92, 0.89, m);

  // Thumb: compact, natural human curve from thenar mound (distal pad widens via padFlat)
  vec2 th0 = vec2(-0.225, -0.155);
  vec2 th1 = vec2(-0.395, -0.020) + vec2(0.022 * curl - splay * 0.75, splay * 0.12);
  vec2 th2 = vec2(-0.515, 0.130) + vec2(0.040 * curl - splay * 1.05, -0.022 * curl + splay * 0.25);
  vec2 cTh1 = boneCapsule(p, th0, th1, 0.074 * shaftFlat, 0.060 * shaftFlat, 0.89, 0.84, 0.12, 0.0);
  vec2 cTh2 = boneCapsule(p, th1, th2, 0.059 * shaftFlat, 0.048 * padFlat, 0.84, tipH - 0.01, 0.12, 1.0);

  // Index finger: slender, gentle natural inward lean
  vec2 ix0 = vec2(-0.170, 0.15);
  vec2 ix1 = vec2(-0.200, 0.435) + vec2(0.018 * curl - splay * 0.55, -0.014 * curl + splay * 0.22);
  vec2 ix2 = vec2(-0.205, 0.705) + vec2(0.032 * curl - splay * 0.80, -0.050 * curl + splay * 0.45);
  vec2 cIx1 = boneCapsule(p, ix0, ix1, 0.059 * shaftFlat, 0.050 * shaftFlat, knuckH, 0.78, 0.12, 0.0);
  vec2 cIx2 = boneCapsule(p, ix1, ix2, 0.049 * shaftFlat, 0.041 * padFlat, 0.78, tipH, 0.11, 1.0);

  // Middle finger: natural graceful curve
  vec2 md0 = vec2(-0.038, 0.175);
  vec2 md1 = vec2(-0.042, 0.495) + vec2(-splay * 0.08, -0.015 * curl + splay * 0.30);
  vec2 md2 = vec2(-0.038, 0.805) + vec2(-splay * 0.12, -0.055 * curl + splay * 0.55);
  vec2 cMd1 = boneCapsule(p, md0, md1, 0.061 * shaftFlat, 0.052 * shaftFlat, knuckH + 0.01, 0.79, 0.12, 0.0);
  vec2 cMd2 = boneCapsule(p, md1, md2, 0.051 * shaftFlat, 0.042 * padFlat, 0.79, tipH + 0.01, 0.11, 1.0);

  // Ring finger: close & natural
  vec2 rg0 = vec2(0.092, 0.155);
  vec2 rg1 = vec2(0.114, 0.460) + vec2(-0.016 * curl + splay * 0.38, -0.014 * curl + splay * 0.24);
  vec2 rg2 = vec2(0.132, 0.730) + vec2(-0.030 * curl + splay * 0.62, -0.050 * curl + splay * 0.45);
  vec2 cRg1 = boneCapsule(p, rg0, rg1, 0.057 * shaftFlat, 0.048 * shaftFlat, knuckH, 0.77, 0.12, 0.0);
  vec2 cRg2 = boneCapsule(p, rg1, rg2, 0.047 * shaftFlat, 0.039 * padFlat, 0.77, tipH - 0.01, 0.11, 1.0);

  // Pinky finger: tucked naturally close & softly curved inward (never aggressively kicked out!)
  vec2 pk0 = vec2(0.195, 0.088);
  vec2 pk1 = vec2(0.226, 0.305) + vec2(-0.018 * curl + splay * 0.50, -0.012 * curl + splay * 0.18);
  vec2 pk2 = vec2(0.248, 0.515) + vec2(-0.032 * curl + splay * 0.72, -0.042 * curl + splay * 0.36);
  vec2 cPk1 = boneCapsule(p, pk0, pk1, 0.049 * shaftFlat, 0.041 * shaftFlat, knuckH - 0.02, 0.75, 0.11, 0.0);
  vec2 cPk2 = boneCapsule(p, pk1, pk2, 0.040 * shaftFlat, 0.034 * padFlat, 0.75, tipH - 0.03, 0.10, 1.0);

  // Palm & long continuous tapered forearm extending down toward virtual elbow
  vec2 palmBody = softEllip(p, vec2(0.012, -0.085), vec2(0.258 * padFlat, 0.288), -0.03, 0.82, 0.12);
  vec2 metaPad = boneCapsule(p, vec2(-0.165, 0.11), vec2(0.195, 0.060), 0.084 * padFlat, 0.075 * padFlat, 0.94, 0.92, 0.11, 0.0);
  vec2 thenar = softEllip(p, vec2(-0.145, -0.205), vec2(0.140 * padFlat, 0.180 * padFlat), 0.36, 0.97, 0.12);
  vec2 hypothenar = softEllip(p, vec2(0.172, -0.185), vec2(0.108 * padFlat, 0.198 * padFlat), -0.15, 0.96, 0.12);
  vec2 thumbWeb = softEllip(p, vec2(-0.248, -0.018), vec2(0.082, 0.078), 0.50, 0.78, 0.11);
  vec2 wristNarrow = boneCapsule(p, vec2(0.008, -0.34), vec2(0.032, -0.64), 0.150, 0.142, 0.72, 0.52, 0.13, 0.0);
  vec2 forearm = boneCapsule(p, vec2(0.032, -0.62), vec2(0.110, -1.90), 0.142, 0.205, 0.52, 0.02, 0.15, 0.0);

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
  sd = smin(sd, palmBody.x, 0.054);
  sd = smin(sd, metaPad.x, 0.046);
  sd = smin(sd, thenar.x, 0.060);
  sd = smin(sd, hypothenar.x, 0.056);
  sd = smin(sd, thumbWeb.x, 0.048);
  sd = smin(sd, wristNarrow.x, 0.068);
  sd = smin(sd, forearm.x, 0.084);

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

  // Flatbed-scanner joint valleys, palmar arch & subtle palm flex creases (NEVER a white donut hole!)
  vec2 archPos = (p - vec2(0.010, -0.105)) / vec2(0.145, 0.135);
  float archMask = exp(-dot(archPos, archPos) * 1.25);
  float dHeart = segDist2D(p, vec2(-0.16, 0.01), vec2(0.16, -0.03));
  float dLife = segDist2D(p, vec2(-0.14, 0.01), vec2(-0.04, -0.25));
  float creases = 0.08 * exp(-pow(dHeart / 0.032, 2.0)) + 0.075 * exp(-pow(dLife / 0.034, 2.0));
  h = max(0.0, h - 0.145 * archMask - creases);

  float forearmDepthRamp = smoothstep(-0.34, -1.72, p.y);
  float zDepth = clamp(max(1.0 - h, mix(0.0, 0.98, forearmDepthRamp)), 0.02, 1.0);
  float forearmAlphaFade = smoothstep(-1.76, -0.56, p.y);
  float occ = smoothstep(0.016, -0.012, sd) * forearmAlphaFade * edgeSafety;

  // Ultra-tight 6-10px fingertip-only spots
  float tipMask = 0.0;
  tipMask = max(tipMask, exp(-dot((p - th2) / 0.032, (p - th2) / 0.032)));
  tipMask = max(tipMask, exp(-dot((p - ix2) / 0.028, (p - ix2) / 0.028)));
  tipMask = max(tipMask, exp(-dot((p - md2) / 0.029, (p - md2) / 0.029)));
  tipMask = max(tipMask, exp(-dot((p - rg2) / 0.028, (p - rg2) / 0.028)));
  tipMask = max(tipMask, exp(-dot((p - pk2) / 0.025, (p - pk2) / 0.025)));

  fragColor = vec4(zDepth, occ, clamp(tipMask * occ, 0.0, 1.0), 1.0);
}`;

/**
 * Pass 2: Opt-in Ultra-Tight Fingertip-Only Condensation Micro-Prints FBO (default OFF).
 * Leaves delicate 6-10px fingertip frost dots fading over ~0.55s — zero palm smudge.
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
uniform vec2 uSquash;
uniform float uPress;
uniform float uPresence;
uniform float uDragSpeed;

vec2 toHandUv(vec2 fragPx) {
  vec2 d = fragPx - uHandPos;
  d.y = -d.y;
  float c = cos(-uAngle), s = sin(-uAngle);
  d = mat2(c, -s, s, c) * d;
  d.x /= max(uSquash.x, 0.65);
  d.y /= max(uSquash.y, 0.65);
  float persp = clamp(1.0 + (d.x * uTilt3D.x + d.y * uTilt3D.y) / max(uHandSize * 2.4, 1.0), 0.78, 1.28);
  d /= persp;
  float scale = mix(0.95, 1.04, clamp(uPress, 0.0, 1.0));
  float wPx = uHandSize * scale * 1.48;
  float hPx = wPx * (576.0 / 384.0);
  // Hand occupies upper ~62% of the tall 2:3 FBO so the forearm extends far downward!
  return vec2(d.x / wPx, (d.y + hPx * 0.06) / hPx) + 0.5;
}

void main() {
  if (uClear > 0.5) {
    fragColor = vec4(0.0);
    return;
  }

  vec2 texel = 1.0 / max(uResolution * 0.5, vec2(1.0));
  float prev = texture(uPrevCond, vUv).r * 0.80
    + (texture(uPrevCond, vUv + vec2(texel.x, 0.0)).r
     + texture(uPrevCond, vUv - vec2(texel.x, 0.0)).r
     + texture(uPrevCond, vUv + vec2(0.0, texel.y)).r
     + texture(uPrevCond, vUv - vec2(0.0, texel.y)).r) * 0.05;

  float nextCond = max(0.0, prev * uDecay - 0.0028);

  // Strict stationary gate: deposit subtle fingertip dots ONLY when firmly pressed and nearly still (< 40 px/s)
  float stillFactor = smoothstep(40.0, 8.0, uDragSpeed);
  if (uPress > 0.35 && uPresence > 0.1 && stillFactor > 0.05) {
    vec2 fragPx = vec2(vUv.x * uResolution.x, (1.0 - vUv.y) * uResolution.y);
    vec2 huv = toHandUv(fragPx);
    if (huv.x > 0.02 && huv.x < 0.98 && huv.y > 0.02 && huv.y < 0.98) {
      vec3 s = textureLod(uHeightTex, huv, 0.35).rgb;
      float tipPad = s.b;
      float stamp = smoothstep(0.36, 0.88, tipPad) * smoothstep(0.35, 0.92, uPress) * stillFactor * uPresence * 0.92;
      nextCond = max(nextCond, stamp);
    }
  }

  fragColor = vec4(clamp(nextCond, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;

/**
 * Pass 3: v4 Tight Two-Lobe Optical Scattering & Flatbed-Scanner Contact Realism Shader.
 *
 * - Lobe A (Flush FTIR Contact Core, weight ~0.82): tight ~0.95-1.25px optical edge on pressed
 *   fingertips & palm heels so overlapping letters flip sharply black <-> white (NO muddy mid-grey halo!).
 * - Lobe B (Short-Range Glass Diffusion, weight ~0.18): delicate ~4.5px scatter on flush pads,
 *   expanding organically only as dist = z - pressDepth grows (recessed joints, palmar arch, forearm, hover).
 * - Preserves authentic flatbed-scanner pad-vs-crease depth variation (~0.97 at flush pads vs
 *   ~0.78-0.85 in soft palm/joint recesses — ZERO flat #000 sticker AND ZERO white donut hole!).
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
uniform vec2 uSquash;
uniform float uPress;
uniform float uForce;
uniform float uHertz;
uniform float uGlassPush;
uniform float uPresence;
uniform float uRecede;
uniform float uIdleBlur;
uniform float uPressBlur;
uniform float uIdleOpacity;
uniform float uPressOpacity;
uniform float uFrostDepth;
uniform float uUseCond;
uniform float uIsDiffMode;
uniform float uToneMode;
uniform vec3 uHandColor;

uniform vec2 uHand2Pos;
uniform float uHand2Angle;
uniform float uHand2Press;
uniform float uHand2Presence;

float hash21(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

vec2 toHandUv(vec2 fragPx, vec2 pos, float angle, float pressVal, float mirrorX, out float perspScale) {
  vec2 d = fragPx - pos;
  d.y = -d.y;
  float c = cos(-angle), s = sin(-angle);
  d = mat2(c, -s, s, c) * d;
  d.x *= mirrorX;
  d.x /= max(uSquash.x, 0.65);
  d.y /= max(uSquash.y, 0.65);
  float persp = clamp(1.0 + (d.x * uTilt3D.x + d.y * uTilt3D.y) / max(uHandSize * 2.4, 1.0), 0.78, 1.28);
  perspScale = persp;
  d /= persp;
  float scale = mix(0.95, 1.04, clamp(pressVal, 0.0, 1.0));
  float wPx = uHandSize * scale * 1.48;
  float hPx = wPx * (576.0 / 384.0);
  // Shift palm cleanly onto cursor while the extended forearm sleeve continues far downward
  return vec2(d.x / wPx, (d.y + hPx * 0.06) / hPx) + 0.5;
}

vec2 evalHand(vec2 fragPx, vec2 pos, float angle, float pressVal, float forceVal, float presenceVal, float mirrorX, float recedeAmt) {
  if (presenceVal < 0.005) return vec2(0.0);

  float perspScale = 1.0;
  vec2 huv = toHandUv(fragPx, pos, angle, pressVal, mirrorX, perspScale);
  // Generous bounding box well past 3x penumbra so no straight cutoff line can ever clip wide frost blur!
  if (huv.x <= -0.26 || huv.x >= 1.26 || huv.y <= -0.26 || huv.y >= 1.26) {
    return vec2(0.0);
  }

  // Two-stage contact physics:
  //   pTouch = fast initial glass kiss (0..1)
  //   pFirm  = progressive hold force F (0..1 over ~0.25-0.35s) driving pad expansion, crisp FTIR core & crease depth
  float pTouch = smoothstep(0.0, 1.0, clamp(pressVal, 0.0, 1.0));
  float pFirm  = smoothstep(0.0, 1.0, clamp(forceVal, 0.0, 1.15));
  float pSmooth = clamp(pTouch * 0.42 + pFirm * 0.58, 0.0, 1.0);

  float wPx = uHandSize * mix(0.95, 1.04, clamp(pressVal, 0.0, 1.0)) * 1.48 * perspScale;
  float hPx = wPx * (576.0 / 384.0);
  vec2 uvPerPx = vec2(1.0 / max(wPx, 1.0), 1.0 / max(hPx, 1.0));

  // Initial tap stays noticeably softer (~2.6px), tightening to razor-crisp ~1.05px FTIR core as firm force F -> 1
  float lobeAFloorPx = mix(max(uPressBlur * 2.2, 2.5), clamp(uPressBlur, 0.9, 3.0), pFirm) + recedeAmt * 5.2;
  float hoverBlurPx = max(uIdleBlur, 4.5) * uFrostDepth + recedeAmt * 4.5;

  // Compact gather radius on firm press keeps flush edges razor-clean while recesses stay softly sculpted (~2.3-3.2px)
  float maxScatterPx = mix(hoverBlurPx * 1.45, max(5.6, hoverBlurPx * 0.70), pSmooth);
  vec2 maxRadiusUv = clamp(maxScatterPx * uvPerPx, vec2(0.009), vec2(0.16));

  const int TAPS = 28;
  const float GOLDEN_ANGLE = 2.39996323;
  float rotJitter = hash21(floor(gl_FragCoord.xy * 0.5)) * 6.2831853;

  float accA = 0.0, wA = 0.0;
  float accB = 0.0, wB = 0.0;
  float accNear = 0.0;
  float accDepth = 0.0;
  float accOccOnly = 0.0;

  for (int i = 0; i < TAPS; i++) {
    float fi = (float(i) + 0.5) / float(TAPS);
    float rNorm = sqrt(fi);
    float theta = float(i) * GOLDEN_ANGLE + rotJitter;
    vec2 offsetUv = vec2(cos(theta), sin(theta)) * (rNorm * maxRadiusUv);
    vec2 q = huv + offsetUv;

    float tapLod = clamp(rNorm * mix(2.3, 1.30, pSmooth) * uFrostDepth, 0.0, 2.8);
    vec3 s = (q.x >= 0.0 && q.x <= 1.0 && q.y >= 0.0 && q.y <= 1.0)
      ? textureLod(uHeightTex, q, tapLod).rgb
      : vec3(1.0, 0.0, 0.0);

    float zq = s.r;   // 0.02..0.09 = flush pads, 0.18..0.32 = palmar arch & flex creases, 0.36..1.0 = wrist/forearm
    float oq = s.g;   // solid 1.0 across hand/palm, smoothly 0.0 well inside FBO bottom

    // Distance behind glass plane progressively closes as F ramps 0 -> 1
    float hoverOffset = mix(0.56, mix(0.14, 0.0, pFirm), pTouch);
    float dist = clamp(zq + hoverOffset - 0.038 * uHertz, 0.0, 1.25);

    // Lobe A: flush pads tighten to ~1.05px while recessed palm creases stay at ~2.3-3.2px blur!
    float sigmaA = lobeAFloorPx + dist * mix(hoverBlurPx * 1.12, 9.2 * uFrostDepth, pSmooth);
    // Lobe B: short-range etched-glass diffusion (~4.3px on flush pads, widening organically on recesses/forearm)
    float sigmaB = mix(4.1, 5.4, clamp(uFrostDepth * 0.5, 0.0, 1.0)) + dist * hoverBlurPx * 1.32;

    vec2 offsetPx = offsetUv / uvPerPx;
    float r2Px = dot(offsetPx, offsetPx);

    float gA = exp(-r2Px / max(2.0 * sigmaA * sigmaA, 0.45));
    float gB = exp(-r2Px / max(2.0 * sigmaB * sigmaB, 2.5));

    // Flatbed-scanner contact relief (consistent rich contrast over text AND empty space — zero washed-out mid-grey!):
    //   Flush pads (dist=0.00..0.09): 1.00 (~0.98 final opacity)
    //   Recessed palm creases & knuckle valleys (dist=0.18..0.32): 0.78..0.85 (high-contrast charcoal!)
    //   Receding wrist & forearm (dist=0.38..1.00): 0.72 -> 0.28
    float contactShade = mix(1.0, 0.79, smoothstep(0.05, 0.32, dist))
      * mix(1.0, 0.30, smoothstep(0.35, 1.02, dist));

    accA += oq * gA * contactShade;
    wA += gA;
    accB += oq * gB * contactShade;
    wB += gB;
    accOccOnly += oq * gA;
    accNear += oq * gA * smoothstep(0.18, 0.02, dist);
    accDepth += oq * gA * dist;
  }

  float valA = accA / max(wA, 1e-4);
  float valB = accB / max(wB, 1e-4);
  float occA = accOccOnly / max(wA, 1e-4);
  float nearContact = accNear / max(wA, 1e-4);
  float meanDist = accDepth / max(accOccOnly, 1e-4);

  // Two-lobe blend: 83% tight crisp FTIR core + 17% short-range glass diffusion on firm flush pads
  float lobeBWeight = mix(0.32, 0.17 + 0.15 * smoothstep(0.10, 0.45, meanDist), pFirm);
  float scattered = mix(valA, valB, lobeBWeight);

  // Progressive FTIR contact boost strictly on flush pads (fingertips, thumb, thenar, heel) as F -> 1
  vec3 cSamp = (huv.x >= 0.0 && huv.x <= 1.0 && huv.y >= 0.0 && huv.y <= 1.0)
    ? textureLod(uHeightTex, huv, 0.25).rgb
    : vec3(1.0, 0.0, 0.0);
  float flushPad = smoothstep(0.15, 0.03, cSamp.r) * cSamp.g * pFirm * (1.0 - recedeAmt * 0.85);

  float baseOpacity = mix(uIdleOpacity, mix(mix(uIdleOpacity, uPressOpacity, 0.56), uPressOpacity, pFirm), pTouch)
    * mix(1.0, 0.64, recedeAmt);
  float edgeSharpen = mix(1.0, smoothstep(0.03, 0.22, occA), pFirm * 0.36);
  float rawDensity = clamp(scattered * edgeSharpen * baseOpacity + flushPad * 0.095, 0.0, 0.985);

  // Delicate etched-glass micro-grain near contact edges & recessed creases
  float edgeBand = smoothstep(0.04, 0.45, rawDensity) * (1.0 - 0.55 * smoothstep(0.90, 0.985, rawDensity));
  float fineGrain = hash21(floor(gl_FragCoord.xy)) - 0.5;
  float grainAmp = (0.014 + 0.020 * flushPad) * edgeBand;

  float finalD = clamp((rawDensity + fineGrain * grainAmp) * presenceVal, 0.0, 0.985);
  return vec2(finalD, nearContact * pFirm * presenceVal);
}

void main() {
  vec2 fragPx = vec2(vUv.x * uResolution.x, (1.0 - vUv.y) * uResolution.y);

  vec2 h1 = evalHand(fragPx, uHandPos, uAngle, uPress, uForce, uPresence, 1.0, uRecede);
  vec2 h2 = evalHand(fragPx, uHand2Pos, uHand2Angle, uHand2Press, uHand2Press, uHand2Presence, -1.0, 0.0);

  float handDensity = clamp(max(h1.x, h2.x) + min(h1.x, h2.x) * 0.14, 0.0, 0.985);
  float nearContact = clamp(max(h1.y, h2.y), 0.0, 1.0);

  // Stationary-only subtle 5-fingertip + upper-thumb warm condensation dots (<= 0.092 peak opacity, zero scroll streaks)
  float condVal = uUseCond > 0.5 ? texture(uCondTex, vUv).r : 0.0;
  float condDensity = clamp(condVal * 0.092, 0.0, 0.095) * smoothstep(0.06, 0.30, condVal);

  // Subtle physical glass-push radial frost/grain tension ring under firm press (F > 0.3, CLS = 0)
  float tensionDensity = 0.0;
  if (uGlassPush > 0.01 && uPresence > 0.1) {
    float rPx = length(fragPx - uHandPos);
    float ringCenter = uHandSize * mix(0.56, 0.72, uGlassPush);
    float ringWidth = max(24.0, uHandSize * 0.24);
    float ringEnv = exp(-pow((rPx - ringCenter) / ringWidth, 2.0));
    float tensionGrain = 0.65 + 0.35 * hash21(floor(gl_FragCoord.xy));
    tensionDensity = ringEnv * tensionGrain * uGlassPush * 0.026 * (1.0 - smoothstep(0.15, 0.65, handDensity));
  }

  float totalDensity = clamp(max(max(handDensity, condDensity), tensionDensity), 0.0, 0.985);
  if (totalDensity < 0.002) {
    fragColor = vec4(0.0);
    return;
  }

  float isCondPrint = clamp((condDensity - handDensity) / max(condDensity, 1e-4), 0.0, 1.0);

  if (uIsDiffMode > 0.5) {
    vec3 ink = vec3(1.0);
    if (uToneMode > 0.5 && uToneMode < 1.5) {
      ink = mix(vec3(0.985, 0.995, 1.0), vec3(0.945, 0.982, 1.0), nearContact);
    } else if (uToneMode >= 1.5) {
      ink = mix(vec3(1.0, 0.992, 0.975), vec3(1.0, 0.982, 0.942), clamp(0.35 + nearContact * 0.65, 0.0, 1.0));
    }
    // Delicate warm tint on lifted fingertip condensation spots
    ink = mix(ink, vec3(0.955, 0.975, 1.0), isCondPrint * 0.55);
    fragColor = vec4(ink * totalDensity, totalDensity);
  } else {
    vec3 col = uHandColor;
    if (uToneMode > 0.5 && uToneMode < 1.5) {
      col = mix(col, vec3(0.11, 0.065, 0.05), nearContact * 0.7);
    } else if (uToneMode >= 1.5) {
      col = mix(col, vec3(0.04, 0.085, 0.14), clamp(0.4 + nearContact * 0.4, 0.0, 1.0));
    }
    col = mix(col, vec3(0.24, 0.27, 0.32), isCondPrint * 0.65);
    fragColor = vec4(col * totalDensity, totalDensity);
  }
}`;

interface WebGLFrostedRenderer {
    resize(cssWidth: number, cssHeight: number): void;
    loadPrimaryImage(url: string, isDepthMap: boolean): void;
    loadRelaxedImage(url: string): void;
    clearPrimaryImage(): void;
    clearRelaxedImage(): void;
    markHeightDirty(): void;
    clearCondensation(): void;
    render(params: {
        handX: number;
        handY: number;
        handSize: number;
        angleRad: number;
        tiltX: number;
        tiltY: number;
        squashX: number;
        squashY: number;
        shearX: number;
        shearY: number;
        press: number;
        force: number;
        morph: number;
        hertz: number;
        glassPush: number;
        presence: number;
        recede: number;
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
        toneIdx: number;
        handRgb: [number, number, number];
        needsHeightBake: boolean;
        hand2X: number;
        hand2Y: number;
        hand2AngleRad: number;
        hand2Press: number;
        hand2Presence: number;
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

function createWebGLRenderer(
    canvas: HTMLCanvasElement,
    onAssetReady: () => void,
    onFatalContextLoss?: () => void
): WebGLFrostedRenderer | null {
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
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.bindTexture(gl.TEXTURE_2D, null);

    let customTex: WebGLTexture | null = null;
    let relaxedTex: WebGLTexture | null = null;
    let customMode = 0;
    let hasRelaxed = false;
    let customAspect = 480 / 680;
    let primaryLoadToken = 0;
    let relaxedLoadToken = 0;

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
        force: gl.getUniformLocation(progHeight, 'uForce'),
        morph: gl.getUniformLocation(progHeight, 'uMorph'),
        shear: gl.getUniformLocation(progHeight, 'uShear'),
        customTex: gl.getUniformLocation(progHeight, 'uCustomTex'),
        relaxedTex: gl.getUniformLocation(progHeight, 'uRelaxedTex'),
        customMode: gl.getUniformLocation(progHeight, 'uCustomMode'),
        hasRelaxed: gl.getUniformLocation(progHeight, 'uHasRelaxed'),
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
        squash: gl.getUniformLocation(progCond, 'uSquash'),
        press: gl.getUniformLocation(progCond, 'uPress'),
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
        squash: gl.getUniformLocation(progDisplay, 'uSquash'),
        press: gl.getUniformLocation(progDisplay, 'uPress'),
        force: gl.getUniformLocation(progDisplay, 'uForce'),
        hertz: gl.getUniformLocation(progDisplay, 'uHertz'),
        glassPush: gl.getUniformLocation(progDisplay, 'uGlassPush'),
        presence: gl.getUniformLocation(progDisplay, 'uPresence'),
        recede: gl.getUniformLocation(progDisplay, 'uRecede'),
        idleBlur: gl.getUniformLocation(progDisplay, 'uIdleBlur'),
        pressBlur: gl.getUniformLocation(progDisplay, 'uPressBlur'),
        idleOpacity: gl.getUniformLocation(progDisplay, 'uIdleOpacity'),
        pressOpacity: gl.getUniformLocation(progDisplay, 'uPressOpacity'),
        frostDepth: gl.getUniformLocation(progDisplay, 'uFrostDepth'),
        useCond: gl.getUniformLocation(progDisplay, 'uUseCond'),
        isDiffMode: gl.getUniformLocation(progDisplay, 'uIsDiffMode'),
        toneMode: gl.getUniformLocation(progDisplay, 'uToneMode'),
        handColor: gl.getUniformLocation(progDisplay, 'uHandColor'),
        hand2Pos: gl.getUniformLocation(progDisplay, 'uHand2Pos'),
        hand2Angle: gl.getUniformLocation(progDisplay, 'uHand2Angle'),
        hand2Press: gl.getUniformLocation(progDisplay, 'uHand2Press'),
        hand2Presence: gl.getUniformLocation(progDisplay, 'uHand2Presence'),
    };

    let contextLostTimer: ReturnType<typeof setTimeout> | null = null;
    const onContextLost = (e: Event) => {
        e.preventDefault();
        contextLost = true;
        if (onFatalContextLoss && contextLostTimer === null) {
            contextLostTimer = setTimeout(() => {
                contextLostTimer = null;
                if (contextLost) onFatalContextLoss();
            }, 1200);
        }
    };
    const onContextRestored = () => {
        if (contextLostTimer !== null) {
            clearTimeout(contextLostTimer);
            contextLostTimer = null;
        }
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

    const uploadImgToTex = (tex: WebGLTexture, img: HTMLImageElement) => {
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.bindTexture(gl.TEXTURE_2D, null);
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

        loadPrimaryImage(url: string, isDepthMap: boolean) {
            const token = ++primaryLoadToken;
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.decoding = 'async';
            img.onload = () => {
                if (token !== primaryLoadToken || contextLost) return;
                if (!customTex) customTex = gl.createTexture();
                if (!customTex) return;
                uploadImgToTex(customTex, img);
                customAspect =
                    img.naturalWidth > 0 && img.naturalHeight > 0
                        ? img.naturalWidth / img.naturalHeight
                        : 480 / 680;
                customMode = isDepthMap ? 1 : 2;
                heightDirty = true;
                onAssetReady();
            };
            img.onerror = () => {
                if (token !== primaryLoadToken) return;
                customMode = 0;
                heightDirty = true;
                onAssetReady();
            };
            img.src = url;
        },

        loadRelaxedImage(url: string) {
            const token = ++relaxedLoadToken;
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.decoding = 'async';
            img.onload = () => {
                if (token !== relaxedLoadToken || contextLost) return;
                if (!relaxedTex) relaxedTex = gl.createTexture();
                if (!relaxedTex) return;
                uploadImgToTex(relaxedTex, img);
                hasRelaxed = true;
                heightDirty = true;
                onAssetReady();
            };
            img.onerror = () => {
                if (token !== relaxedLoadToken) return;
                hasRelaxed = false;
                heightDirty = true;
                onAssetReady();
            };
            img.src = url;
        },

        clearPrimaryImage() {
            primaryLoadToken++;
            customMode = 0;
            heightDirty = true;
        },

        clearRelaxedImage() {
            relaxedLoadToken++;
            hasRelaxed = false;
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

            if (heightDirty || p.needsHeightBake) {
                heightDirty = false;
                gl.bindFramebuffer(gl.FRAMEBUFFER, heightTarget.fbo);
                gl.viewport(0, 0, HEIGHT_FBO_W, HEIGHT_FBO_H);
                gl.useProgram(progHeight);
                gl.uniform1f(uH.hertz, p.hertz);
                gl.uniform1f(uH.press, p.press);
                gl.uniform1f(uH.force, p.force);
                gl.uniform1f(uH.morph, p.morph);
                gl.uniform2f(uH.shear, p.shearX, p.shearY);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, customMode > 0 && customTex ? customTex : dummyTex);
                gl.uniform1i(uH.customTex, 0);
                gl.activeTexture(gl.TEXTURE1);
                gl.bindTexture(gl.TEXTURE_2D, hasRelaxed && relaxedTex ? relaxedTex : dummyTex);
                gl.uniform1i(uH.relaxedTex, 1);
                gl.uniform1f(uH.customMode, customMode);
                gl.uniform1f(uH.hasRelaxed, hasRelaxed ? 1.0 : 0.0);
                gl.uniform2f(uH.customAspect, customAspect, 1.0);
                gl.drawArrays(gl.TRIANGLES, 0, 3);

                gl.bindTexture(gl.TEXTURE_2D, heightTarget.tex);
                gl.generateMipmap(gl.TEXTURE_2D);
            }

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
                gl.uniform2f(uC.squash, p.squashX, p.squashY);
                gl.uniform1f(uC.press, p.force);
                gl.uniform1f(uC.presence, p.presence);
                gl.uniform1f(uC.dragSpeed, p.dragSpeed);
                gl.drawArrays(gl.TRIANGLES, 0, 3);

                condPing = 1 - condPing;
                activeCondTex = writeFbo.tex;
            }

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
            gl.uniform2f(uD.squash, p.squashX, p.squashY);
            gl.uniform1f(uD.press, p.press);
            gl.uniform1f(uD.force, p.force);
            gl.uniform1f(uD.hertz, p.hertz);
            gl.uniform1f(uD.glassPush, p.glassPush);
            gl.uniform1f(uD.presence, p.presence);
            gl.uniform1f(uD.recede, p.recede);
            gl.uniform1f(uD.idleBlur, p.idleBlur);
            gl.uniform1f(uD.pressBlur, p.pressBlur);
            gl.uniform1f(uD.idleOpacity, p.idleOpacity);
            gl.uniform1f(uD.pressOpacity, p.pressOpacity);
            gl.uniform1f(uD.frostDepth, p.frostDepth);
            gl.uniform1f(uD.useCond, p.useCondensation ? 1.0 : 0.0);
            gl.uniform1f(uD.isDiffMode, p.isDiffMode ? 1.0 : 0.0);
            gl.uniform1f(uD.toneMode, p.toneIdx);
            gl.uniform3f(uD.handColor, p.handRgb[0], p.handRgb[1], p.handRgb[2]);
            gl.uniform2f(uD.hand2Pos, p.hand2X, p.hand2Y);
            gl.uniform1f(uD.hand2Angle, p.hand2AngleRad);
            gl.uniform1f(uD.hand2Press, p.hand2Press);
            gl.uniform1f(uD.hand2Presence, p.hand2Presence);

            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.bindVertexArray(null);
        },

        destroy() {
            primaryLoadToken++;
            relaxedLoadToken++;
            if (contextLostTimer !== null) {
                clearTimeout(contextLostTimer);
                contextLostTimer = null;
            }
            canvas.removeEventListener('webglcontextlost', onContextLost);
            canvas.removeEventListener('webglcontextrestored', onContextRestored);
            if (!contextLost && !gl.isContextLost()) {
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
                if (relaxedTex) gl.deleteTexture(relaxedTex);
                gl.deleteVertexArray(vao);
                gl.deleteProgram(progHeight);
                gl.deleteProgram(progCond);
                gl.deleteProgram(progDisplay);
                gl.getExtension('WEBGL_lose_context')?.loseContext();
            }
        },
    };
}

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
        loadPrimaryImage() {},
        loadRelaxedImage() {},
        clearPrimaryImage() {},
        clearRelaxedImage() {},
        markHeightDirty() {},
        clearCondensation() {},
        render(p) {
            ctx.clearRect(0, 0, cssW, cssH);
            if (p.presence < 0.01) return;
            const fill = p.isDiffMode
                ? '#ffffff'
                : `rgb(${Math.round(p.handRgb[0] * 255)},${Math.round(p.handRgb[1] * 255)},${Math.round(p.handRgb[2] * 255)})`;
            const blurPx = lerp(p.idleBlur, Math.max(p.pressBlur, 1.0), clamp(p.press, 0, 1));
            const alpha = lerp(p.idleOpacity, p.pressOpacity, clamp(p.press, 0, 1)) * p.presence * (1 - p.recede * 0.36);
            ctx.save();
            ctx.translate(p.handX, p.handY);
            ctx.rotate(p.angleRad);
            const s = (p.handSize / 210) * lerp(0.95, 1.04, clamp(p.press, 0, 1));
            ctx.scale(s * p.squashX, s * p.squashY);
            ctx.globalAlpha = clamp(alpha, 0, 1);
            ctx.filter = blurPx > 0.5 ? `blur(${blurPx.toFixed(1)}px)` : 'none';
            const grad = ctx.createLinearGradient(0, -100, 0, 220);
            grad.addColorStop(0, fill);
            grad.addColorStop(0.55, fill);
            grad.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = grad;
            const shapes: Array<[number, number, number, number]> = [
                [-52, -12, 12, 18],
                [-24, -68, 9, 34],
                [-4, -78, 10, 38],
                [17, -70, 9, 34],
                [35, -48, 8, 24],
                [0, 10, 34, 40],
                [6, 115, 26, 105],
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
// FluxFX Plugin Export: frosted-hand (v4)
// ============================================================================

export const frostedHandEffect: FXPlugin = {
    name: 'frosted-hand',
    mount(el, options) {
        const pageMode = isPageContainer(el);

        let size = typeof options.size === 'number' && options.size > 20 ? options.size : 210;
        let idleBlur = typeof options.idleBlur === 'number' ? Math.max(0, options.idleBlur) : 11.0;
        let pressBlur = typeof options.pressBlur === 'number' ? Math.max(0, options.pressBlur) : 1.15;
        let idleOpacity = typeof options.idleOpacity === 'number' ? clamp(options.idleOpacity, 0, 1) : 0.62;
        let pressOpacity = typeof options.pressOpacity === 'number' ? clamp(options.pressOpacity, 0, 1) : 0.98;
        let stiffness = typeof options.stiffness === 'number' && options.stiffness > 1 ? options.stiffness : 140;
        let damping = typeof options.damping === 'number' && options.damping > 0.5 ? options.damping : 18;
        let maxSwingDeg =
            typeof options.swingAngle === 'number'
                ? clamp(options.swingAngle, 0, 42)
                : typeof options.tilt === 'number'
                    ? clamp(options.tilt, 0, 42)
                    : 28;
        let blendMode: FrostedHandBlendMode = normalizeBlendMode(options.blendMode);
        let tone: FrostedHandTone = normalizeTone(options.tone);
        let grabScroll = options.grabScroll !== false;
        let scrollPush = options.scrollPush !== false;
        let scrollStrokeOpt =
            typeof options.scrollStroke === 'number' && options.scrollStroke >= 30
                ? clamp(options.scrollStroke, 30, 220)
                : 0;
        const getMaxStroke = () =>
            scrollStrokeOpt > 0 ? scrollStrokeOpt : clamp(Math.round(size * 0.56), 115, 138);
        let frostedOverlay = options.frostedOverlay !== false;
        let hideCursor = options.hideCursor === true;
        let depthMapSrc = typeof options.depthMapSrc === 'string' ? options.depthMapSrc.trim() : '';
        let relaxedDepthMapSrc =
            typeof options.relaxedDepthMapSrc === 'string' ? options.relaxedDepthMapSrc.trim() : '';
        let silhouetteSrc = typeof options.silhouetteSrc === 'string' ? options.silhouetteSrc.trim() : '';
        let handColor =
            typeof options.handColor === 'string' && options.handColor.trim()
                ? options.handColor.trim()
                : '#090b0f';
        let handRgb = parseHexToRgb(handColor);
        let showWhenIdle = options.showWhenIdle !== false;
        let pressForce = typeof options.pressForce === 'number' ? clamp(options.pressForce, 0.3, 1.8) : 1.0;
        let frostDepth = typeof options.frostDepth === 'number' ? clamp(options.frostDepth, 0.3, 2.0) : 1.0;
        // Tight stationary-only 5-fingertip + upper-thumb condensation dots (<= 0.092 opacity, ~0.50s fade, zero scroll streaks)
        let condensation = options.condensation !== false;
        let condensationDecay =
            typeof options.condensationDecay === 'number' ? clamp(options.condensationDecay, 0.25, 2.5) : 0.50;
        let dragShear = typeof options.dragShear === 'number' ? clamp(options.dragShear, 0, 2.0) : 1.0;
        let multiTouch = options.multiTouch !== false;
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
            `background-image:linear-gradient(145deg,rgba(255,255,255,0.14) 0%,rgba(255,255,255,0.02) 48%,rgba(255,255,255,0.08) 100%),${FROSTED_NOISE_BG};`,
            'background-size:100% 100%, 128px 128px;',
            'opacity:0.26;',
            'mix-blend-mode:soft-light;',
        ].join('');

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

        const createStageCanvas = (): HTMLCanvasElement => {
            const c = document.createElement('canvas');
            c.className = 'fx-frosted-hand-canvas';
            c.style.cssText = 'display:block;width:100%;height:100%;pointer-events:none;user-select:none;';
            return c;
        };

        let canvas = createStageCanvas();
        stageEl.appendChild(canvas);

        if (frostedOverlay) {
            el.appendChild(sheenEl);
        }
        el.appendChild(stageEl);

        let isDestroyed = false;
        let isDirty = true;
        let isPaused = false;
        let wake: (() => void) | null = null;
        const wakeLoop = () => {
            isDirty = true;
            if (!isPaused) wake?.();
        };

        let renderer: WebGLFrostedRenderer | null = null;
        let rendererKind: 'webgl2' | 'canvas2d' = 'canvas2d';
        let contextLease: ExternalWebGLContextLease | null = null;
        let onFallbackRepaint: (() => void) | null = null;

        let boxWidth = 320;
        let boxHeight = 320;
        let boxLeft = 0;
        let boxTop = 0;
        let rectDirty = true;

        const fallbackTo2D = (isLiveSwitch: boolean): void => {
            if (isDestroyed) return;
            if (contextLease) {
                const lease = contextLease;
                contextLease = null;
                releaseExternalWebGLContext(lease);
            }
            if (rendererKind === 'canvas2d' && renderer) return;

            const prevRenderer = renderer;
            renderer = null;
            prevRenderer?.destroy();

            if (isLiveSwitch) {
                // HTMLCanvasElement cannot switch from WebGL2 to 2D in place:
                // replace with a fresh canvas and update the live `canvas` reference used by resize/cleanup.
                const freshCanvas = createStageCanvas();
                if (canvas.parentNode) {
                    canvas.replaceWith(freshCanvas);
                } else {
                    stageEl.appendChild(freshCanvas);
                }
                canvas = freshCanvas;
            }

            renderer = createCanvas2DFallback(canvas);
            rendererKind = 'canvas2d';
            renderer?.resize(boxWidth, boxHeight);
            if (isLiveSwitch) {
                onFallbackRepaint?.();
            }
        };

        contextLease = acquireExternalWebGLContext('frosted-hand', () => fallbackTo2D(true));
        if (contextLease) {
            const glRenderer = createWebGLRenderer(canvas, wakeLoop, () => fallbackTo2D(true));
            if (glRenderer) {
                renderer = glRenderer;
                rendererKind = 'webgl2';
            } else {
                fallbackTo2D(true);
            }
        } else {
            fallbackTo2D(false);
        }

        if (depthMapSrc) {
            renderer?.loadPrimaryImage(depthMapSrc, true);
        } else if (silhouetteSrc) {
            renderer?.loadPrimaryImage(silhouetteSrc, false);
        }
        if (relaxedDepthMapSrc) {
            renderer?.loadRelaxedImage(relaxedDepthMapSrc);
        }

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

        let currentGlassPush = 0;

        const syncScrollLayerOffset = () => {
            const sl = pageMode ? 0 : el.scrollLeft;
            const st = pageMode ? 0 : el.scrollTop;
            const microScale = isReducedMotion ? 1 : 1 - 0.004 * currentGlassPush;
            const hasScale = Math.abs(1 - microScale) > 0.0001;
            const t =
                sl === 0 && st === 0 && !hasScale
                    ? ''
                    : hasScale
                        ? `translate3d(${sl}px, ${st}px, 0) scale3d(${microScale.toFixed(5)}, ${microScale.toFixed(5)}, 1)`
                        : `translate3d(${sl}px, ${st}px, 0)`;
            stageEl.style.transform = t;
            if (sheenEl.parentNode) {
                sheenEl.style.transform = t;
                sheenEl.style.opacity = (0.26 + 0.14 * currentGlassPush).toFixed(3);
            }
            el.style.setProperty('--fx-glass-press', currentGlassPush.toFixed(4));
        };

        measureBox();
        syncScrollLayerOffset();

        const restX = () => boxWidth * 0.56;
        const restY = () => boxHeight * 0.50;

        let curX = restX();
        let curY = restY();
        let targetX = curX;
        let targetY = curY;
        let vx = 0;
        let vy = 0;

        let elbowPivotX = boxWidth * 0.5;
        let curAngleDeg = 0;
        let angleVel = 0;
        let tiltX = 0;
        let tiltY = 0;

        let boundarySquash = 0;
        let boundarySquashVel = 0;
        let targetBoundarySquash = 0;

        let recede = 0;
        let targetRecede = 0;
        let dodgeOffsetX = 0;
        let targetDodgeX = 0;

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
        let prevBakedMorph = -1;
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

        // Scroll-Driven Hand Push & Lift/Re-Grip Ratchet state (passive wheel/trackpad scroll)
        const readScrollTop = (): number => {
            if (pageMode) {
                const scroller = document.scrollingElement || document.documentElement;
                return scroller ? scroller.scrollTop : window.scrollY || 0;
            }
            return el.scrollTop;
        };
        let lastObservedScrollTop = readScrollTop();
        let lastScrollEventTs = 0;
        let scrollPushActive = false;
        let scrollPushLastTs = 0;
        let scrollPushPressTarget = 0;
        let wheelScrollVel = 0;
        let strokeY = 0;
        let strokeVy = 0;
        let targetStrokeY = 0;
        let isRegripping = false;
        let regripTimer = 0;
        let regripDir = 1; // +1 = scrolling down (hand pushing up), -1 = scrolling up (hand pushing down)
        let regripCount = 0;

        let secondPointerId: number | null = null;
        let h2X = boxWidth * 0.35;
        let h2Y = boxHeight * 0.50;
        let h2TargetX = h2X;
        let h2TargetY = h2Y;
        let h2Vx = 0;
        let h2Vy = 0;
        let h2AngleDeg = 0;
        let h2Press = 0;
        let h2TargetPress = 0;
        let h2Presence = 0;
        let h2TargetPresence = 0;

        let accumulator = 0;

        const publishTelemetry = (forceNow = 0, hertzNow = 0) => {
            const renderY = clamp(curY + strokeY, -size * 0.22, boxHeight + size * 0.22);
            (el as unknown as Record<string, unknown>).__fluxFrostedHand = {
                rendererKind,
                angleDeg: Number(curAngleDeg.toFixed(2)),
                press: Number(press.toFixed(3)),
                force: Number(forceNow.toFixed(3)),
                hertz: Number(hertzNow.toFixed(3)),
                glassPush: Number(currentGlassPush.toFixed(3)),
                condensationEnergy: Number(condensationEnergy.toFixed(3)),
                recede: Number(recede.toFixed(3)),
                presence: Number(presence.toFixed(3)),
                boundarySquash: Number(boundarySquash.toFixed(3)),
                secondHandPresence: Number(h2Presence.toFixed(3)),
                scrollPushActive,
                isRegripping,
                regripCount,
                strokeY: Number(strokeY.toFixed(2)),
                renderY: Number(renderY.toFixed(2)),
            };
        };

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
                lastObservedScrollTop = next;
                return true;
            }
            if (!isScrollableElement(el)) return false;
            const prev = el.scrollTop;
            const max = Math.max(0, el.scrollHeight - el.clientHeight);
            const next = clamp(prev + deltaY, 0, max);
            if (Math.abs(next - prev) < 0.05) return false;
            el.scrollTop = next;
            lastObservedScrollTop = next;
            syncScrollLayerOffset();
            return true;
        };

        const renderFrame = (frameDt: number, clearCond = false) => {
            if (!renderer) return;
            // Progressive two-stage contact force:
            //   press (0->1 fast initial touch) + holdPressure (0->1 progressive firm push over ~0.24-0.34s)
            //   Force F starts at light contact (~0.18 on instant tap) and builds smoothly to 1.0 on firm hold!
            const rawTouch = Math.min(press, lerp(1.0, 0.28, recede));
            const rawForce = clamp(
                Math.min(
                    (press * 0.16 + holdPressure * 0.84) * pressForce,
                    lerp(1.25, 0.24, recede)
                ),
                0,
                1.25
            );
            // Smooth relaxed->flat pose unfold follows touch + force together
            const morph = clamp(rawTouch * 0.45 + rawForce * 0.62, 0, 1);
            // Hertzian contact radius law: a ∝ F^(1/3)
            const hertz = rawForce > 0.0001 ? Math.pow(rawForce, 1 / 3) : 0;

            // Subtle physical glass-push feedback for firm press (F > 0.30, CLS = 0, excluded on buttons & reduced motion)
            const nextPush = isReducedMotion
                ? 0
                : clamp((rawForce - 0.30) / 0.70, 0, 1) * clamp(1 - recede * 1.4, 0, 1) * presence;
            if (Math.abs(nextPush - currentGlassPush) > 0.001) {
                currentGlassPush = nextPush;
                syncScrollLayerOffset();
            } else if (nextPush === 0 && currentGlassPush !== 0) {
                currentGlassPush = 0;
                syncScrollLayerOffset();
            }

            const needsHeightBake =
                Math.abs(morph - prevBakedMorph) > 0.003 ||
                Math.abs(hertz - prevBakedHertz) > 0.003 ||
                Math.abs(shearX - prevBakedShearX) > 0.004 ||
                Math.abs(shearY - prevBakedShearY) > 0.004;

            if (needsHeightBake) {
                prevBakedMorph = morph;
                prevBakedHertz = hertz;
                prevBakedShearX = shearX;
                prevBakedShearY = shearY;
            }

            const condActive = condensation && !isReducedMotion;
            const condDecay = condActive ? Math.exp(-frameDt / condensationDecay) : 0;
            const sqY = isReducedMotion ? 1 : 1 - boundarySquash;
            const sqX = isReducedMotion ? 1 : 1 + boundarySquash * 0.65;
            const renderHandY = isReducedMotion
                ? curY
                : clamp(curY + strokeY, -size * 0.22, boxHeight + size * 0.22);
            const handTravelSpeed = Math.hypot(vx, vy + strokeVy);
            const effectiveMotionSpeed = Math.max(isGrabbing ? dragSpeed : 0, handTravelSpeed);
            const allowCondDeposit =
                isPressed &&
                targetPress > 0.5 &&
                !scrollPushActive &&
                !isRegripping &&
                Math.abs(strokeY) < 1.5 &&
                Math.abs(wheelScrollVel) < 10 &&
                effectiveMotionSpeed < 40;
            const effCondDragSpeed = allowCondDeposit ? effectiveMotionSpeed : 9999;

            renderer.render({
                handX: curX + dodgeOffsetX,
                handY: renderHandY,
                handSize: size,
                angleRad: isReducedMotion ? 0 : (curAngleDeg * Math.PI) / 180,
                tiltX: isReducedMotion ? 0 : tiltX,
                tiltY: isReducedMotion ? 0 : tiltY,
                squashX: sqX,
                squashY: sqY,
                shearX: isReducedMotion ? 0 : shearX,
                shearY: isReducedMotion ? 0 : shearY,
                press: rawTouch,
                force: rawForce,
                morph,
                hertz,
                glassPush: currentGlassPush,
                presence,
                recede,
                dragSpeed: effCondDragSpeed,
                idleBlur: isReducedMotion ? idleBlur * 0.65 : idleBlur,
                pressBlur,
                idleOpacity,
                pressOpacity,
                frostDepth,
                useCondensation: condActive,
                condDecay,
                clearCond,
                isDiffMode: isDifferenceBlend(blendMode),
                toneIdx: toneToIndex(tone),
                handRgb,
                needsHeightBake,
                hand2X: h2X,
                hand2Y: h2Y,
                hand2AngleRad: isReducedMotion ? 0 : (h2AngleDeg * Math.PI) / 180,
                hand2Press: h2Press,
                hand2Presence: h2Presence,
            });
            publishTelemetry(rawForce, hertz);
        };

        onFallbackRepaint = () => {
            renderFrame(0.016, true);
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

        let overInteractive = false;
        const updateInteractiveRecede = (target: EventTarget | null, clientX: number) => {
            const hit = findInteractiveTarget(target, el);
            overInteractive = Boolean(hit);
            if (hit && !isGrabbing) {
                targetRecede = 1;
                const hr = hit.getBoundingClientRect();
                const hitCx = hr.left + hr.width * 0.5;
                targetDodgeX = clientX >= hitCx ? 22 : -22;
            } else {
                targetRecede = 0;
                targetDodgeX = 0;
            }
        };

        const onPointerEnter = (e: PointerEvent) => {
            rectDirty = true;
            measureBox();
            pointerInside = true;
            targetPresence = 1;
            updatePointerTarget(e.clientX, e.clientY);
            updateInteractiveRecede(e.target, e.clientX);
            applyInteractionStyles();
            wakeLoop();
        };

        const onPointerMove = (e: PointerEvent) => {
            if (isPaused) return;

            if (multiTouch && e.pointerType === 'touch' && secondPointerId === e.pointerId) {
                if (rectDirty) measureBox();
                h2TargetX = clamp(e.clientX - boxLeft, -size * 0.35, boxWidth + size * 0.35);
                h2TargetY = clamp(e.clientY - boxTop, -size * 0.35, boxHeight + size * 0.35);
                wakeLoop();
                return;
            }

            pointerInside = true;
            targetPresence = 1;
            updatePointerTarget(e.clientX, e.clientY);
            updateInteractiveRecede(e.target, e.clientX);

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

                // Enhanced physical friction stick-slip shear (±4-6px palm/wrist elastic lag opposite drag)
                const dragVelX = (dx / dtMs) * 1000;
                const dragVelY = (dy / dtMs) * 1000;
                dragSpeed = Math.hypot(dragVelX, dragVelY);
                targetShearX = clamp(-dragVelX * 0.00062 * dragShear, -0.58, 0.58);
                targetShearY = clamp(dragVelY * 0.00072 * dragShear, -0.68, 0.68);

                if (dragMoved && Math.abs(dy) > 0 && e.pointerType !== 'touch') {
                    const scrolled = scrollTargetBy(-dy);
                    if (scrolled) {
                        const instantVel = (-dy / dtMs) * 1000;
                        scrollVel = isReducedMotion ? 0 : scrollVel * 0.55 + instantVel * 0.45;
                        targetBoundarySquash = 0;
                    } else {
                        targetBoundarySquash = clamp(Math.abs(dy) * 0.0038 + 0.032, 0.02, 0.075);
                        scrollVel = 0;
                    }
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

            if (
                multiTouch &&
                e.pointerType === 'touch' &&
                activePointerId !== null &&
                activePointerId !== e.pointerId &&
                secondPointerId === null
            ) {
                secondPointerId = e.pointerId;
                h2TargetX = clamp(e.clientX - boxLeft, -size * 0.35, boxWidth + size * 0.35);
                h2TargetY = clamp(e.clientY - boxTop, -size * 0.35, boxHeight + size * 0.35);
                h2X = h2TargetX;
                h2Y = h2TargetY;
                h2TargetPress = 1;
                h2TargetPresence = 1;
                wakeLoop();
                return;
            }

            pointerInside = true;
            targetPresence = 1;
            updatePointerTarget(e.clientX, e.clientY);

            const interactiveHit = findInteractiveTarget(e.target, el);
            updateInteractiveRecede(e.target, e.clientX);
            // Consistent firm press over text paragraphs & empty space: clear any lingering button recede immediately
            if (!interactiveHit) {
                targetRecede = 0;
                recede *= 0.2;
                targetDodgeX = 0;
                dodgeOffsetX *= 0.2;
            }

            isPressed = true;
            targetPress = interactiveHit ? 0.28 : 1;
            // Manual click-hold / grab-scroll takes immediate priority over scrollPush
            scrollPushActive = false;
            isRegripping = false;
            scrollPushPressTarget = 0;
            targetStrokeY = 0;
            wheelScrollVel = 0;
            scrollVel = 0;
            dragSpeed = 0;
            targetBoundarySquash = 0;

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
            if (e && secondPointerId !== null && e.pointerId === secondPointerId) {
                secondPointerId = null;
                h2TargetPress = 0;
                h2TargetPresence = 0;
                wakeLoop();
                return;
            }

            if (!isPressed && !isGrabbing) return;
            if (e && activePointerId !== null && e.pointerId !== activePointerId) return;

            isPressed = false;
            targetPress = 0;
            targetShearX = 0;
            targetShearY = 0;
            targetBoundarySquash = 0;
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
            if (!findInteractiveTarget(e.target, el)) {
                e.preventDefault();
            }
        };

        const onPointerLeave = () => {
            pointerInside = false;
            overInteractive = false;
            targetRecede = 0;
            targetDodgeX = 0;
            if (!isGrabbing) {
                isPressed = false;
                targetPress = 0;
                targetShearX = 0;
                targetShearY = 0;
                targetBoundarySquash = 0;
                dragSpeed = 0;
                if (showWhenIdle) {
                    targetPresence = 0.92;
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

            const nowTop = readScrollTop();
            const deltaScroll = nowTop - lastObservedScrollTop;
            lastObservedScrollTop = nowTop;

            // Cancel leftover grab-scroll inertia if an external scroll (wheel, scrollbar, or programmatic scrollTo) occurred
            if (!isGrabbing && Math.abs(deltaScroll) >= 0.25 && Math.abs(scrollVel) > 0.1) {
                scrollVel = 0;
            }

            if (!scrollPush || isReducedMotion || isPaused || isPressed || isGrabbing) {
                return;
            }
            if (Math.abs(deltaScroll) < 0.25) {
                return;
            }

            const now = performance.now();
            const dtSec = lastScrollEventTs > 0 ? clamp((now - lastScrollEventTs) / 1000, 0.008, 0.12) : 0.016;
            lastScrollEventTs = now;
            scrollPushLastTs = now;
            scrollPushActive = true;

            const instantVel = clamp(deltaScroll / dtSec, -2800, 2800);
            wheelScrollVel = wheelScrollVel * 0.45 + instantVel * 0.55;
            const scrollDir = deltaScroll > 0 ? 1 : -1;

            // Keep hand visible & well-positioned if user scrolls before moving cursor onto the stage
            if (!pointerInside) {
                targetPresence = 1;
                targetX = boxWidth * 0.54;
                targetY = boxHeight * 0.56;
            } else {
                targetPresence = 1;
            }
            // Clear stale interactive button recede while actively pushing content (unless pointer still rests on a button)
            if (!overInteractive && targetRecede > 0) {
                targetRecede = 0;
                targetDodgeX = 0;
            }

            const maxStroke = getMaxStroke();

            if (isRegripping) {
                // Keep tracking latest direction while finishing quick lift-and-return glide
                regripDir = scrollDir;
                wakeLoop();
                return;
            }

            // Velocity-scaled auto-press (0.85..1.0) so fingers immediately unfold & grip the glass
            scrollPushPressTarget = clamp(0.85 + Math.min(Math.abs(wheelScrollVel) / 1400, 1) * 0.15, 0.85, 1.0);

            // 1:1 Content-Coupled Push Stroke: scrolling down (deltaScroll > 0) moves text UP -> hand pushes UP (-deltaScroll)
            const nextStroke = targetStrokeY - deltaScroll;

            if (
                (scrollDir > 0 && nextStroke <= -maxStroke) ||
                (scrollDir < 0 && nextStroke >= maxStroke)
            ) {
                // Reached realistic arm travel limit -> ease into fluid lift, glide & re-grip without strobing faint
                targetStrokeY = clamp(nextStroke, -maxStroke, maxStroke);
                isRegripping = true;
                regripTimer = 0;
                regripDir = scrollDir;
                regripCount++;
                scrollPushPressTarget = 0.36;
            } else {
                targetStrokeY = clamp(nextStroke, -maxStroke, maxStroke);
            }

            wakeLoop();
        };

        const onWheel = (e: WheelEvent) => {
            if (Math.abs(scrollVel) > 0.1) {
                scrollVel = 0;
            }
            if (!scrollPush || isReducedMotion || isPaused || isPressed || isGrabbing) return;
            if (Math.abs(e.deltaY) < 0.5) return;
            // Subtle tactile boundary micro-squash if user wheel-pushes against top/bottom scroll stop
            const curTop = readScrollTop();
            const maxTop = pageMode
                ? Math.max(0, (document.scrollingElement || document.documentElement).scrollHeight - window.innerHeight)
                : Math.max(0, el.scrollHeight - el.clientHeight);
            const atTopWall = curTop <= 0.5 && e.deltaY < 0;
            const atBottomWall = maxTop > 2 && curTop >= maxTop - 0.5 && e.deltaY > 0;
            if (atTopWall || atBottomWall) {
                boundarySquashVel = clamp(boundarySquashVel + Math.min(Math.abs(e.deltaY) * 0.0025, 0.22), 0, 0.45);
                wakeLoop();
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
                curAngleDeg = 0;
                angleVel = 0;
                tiltX = 0;
                tiltY = 0;
                shearX = 0;
                shearY = 0;
                shearVx = 0;
                shearVy = 0;
                boundarySquash = 0;
                boundarySquashVel = 0;
                scrollVel = 0;
                scrollPushActive = false;
                isRegripping = false;
                scrollPushPressTarget = 0;
                wheelScrollVel = 0;
                strokeY = 0;
                strokeVy = 0;
                targetStrokeY = 0;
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
                    curAngleDeg = 0;
                    angleVel = 0;
                    tiltX = 0;
                    tiltY = 0;
                    shearX = 0;
                    shearY = 0;
                    boundarySquash = 0;
                    recede = targetRecede;
                    dodgeOffsetX = targetDodgeX;
                    press = targetPress;
                    holdPressure = targetPress;
                    pressVel = 0;
                    presence = targetPresence;
                    scrollVel = 0;
                    scrollPushActive = false;
                    isRegripping = false;
                    scrollPushPressTarget = 0;
                    wheelScrollVel = 0;
                    strokeY = 0;
                    strokeVy = 0;
                    targetStrokeY = 0;
                    condensationEnergy = 0;
                    renderFrame(frameDt, true);
                    isDirty = false;
                    return;
                }

                // Manage Scroll-Driven Hand Push settle & Lift/Re-Grip Ratchet state machine
                const nowMs = performance.now();
                if (scrollPushActive && !isPressed && !isGrabbing) {
                    const sinceScrollMs = nowMs - scrollPushLastTs;
                    if (isRegripping) {
                        regripTimer += frameDt;
                        const maxStroke = getMaxStroke();
                        if (regripTimer < 0.065) {
                            // Phase A: soften contact smoothly (~0.36 instead of snapping faint)
                            scrollPushPressTarget = 0.36;
                        } else if (regripTimer < 0.195) {
                            // Phase B: glide arm smoothly across the stroke window while staying visually present
                            scrollPushPressTarget = 0.34;
                            targetStrokeY = regripDir > 0 ? maxStroke * 0.62 : -maxStroke * 0.62;
                        } else if (regripTimer < 0.255 && sinceScrollMs < 180) {
                            // Phase C: ease back into full grip smoothly so continuous scroll never strobes
                            const tRe = clamp((regripTimer - 0.195) / 0.060, 0, 1);
                            const smoothRe = tRe * tRe * (3 - 2 * tRe);
                            const targetGrip = clamp(
                                0.86 + Math.min(Math.abs(wheelScrollVel) / 1400, 1) * 0.14,
                                0.86,
                                1.0
                            );
                            scrollPushPressTarget = lerp(0.34, targetGrip, smoothRe);
                        } else {
                            // Phase D: resume 1:1 push stroke if user is still scrolling, else lift cleanly
                            isRegripping = false;
                            if (sinceScrollMs < 180) {
                                scrollPushPressTarget = clamp(
                                    0.86 + Math.min(Math.abs(wheelScrollVel) / 1400, 1) * 0.14,
                                    0.86,
                                    1.0
                                );
                            } else {
                                scrollPushActive = false;
                                scrollPushPressTarget = 0;
                                targetStrokeY = 0;
                            }
                        }
                    } else if (sinceScrollMs > 160) {
                        // Scrolling stopped -> lift hand smoothly, spring back to cursor
                        scrollPushActive = false;
                        scrollPushPressTarget = 0;
                        targetStrokeY = 0;
                    }
                } else if (!scrollPushActive && !isRegripping && targetStrokeY !== 0) {
                    targetStrokeY = 0;
                }

                const activeScrollVel = isGrabbing ? scrollVel : wheelScrollVel;
                const scrollPitchBias = clamp(-activeScrollVel * 0.00024, -0.28, 0.28);
                const scrollShearBias = clamp(-activeScrollVel * 0.00026 * dragShear, -0.34, 0.34);
                const scrollAngleBias = scrollPushActive && !isRegripping
                    ? clamp(-wheelScrollVel * 0.0042, -7.5, 7.5)
                    : 0;
                const effectivePressTarget = isPressed
                    ? targetPress
                    : scrollPushActive
                        ? scrollPushPressTarget
                        : 0;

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

                    // Crisp 1:1 lockstep spring during active scroll-push; velvet-smooth elastic glide on re-grip/settle
                    const strokeStiff = scrollPushActive && !isRegripping ? 520 : isRegripping ? 225 : 185;
                    const strokeDamp = scrollPushActive && !isRegripping ? 44 : isRegripping ? 26 : 22;
                    const sAcc = strokeStiff * (targetStrokeY - strokeY) - strokeDamp * strokeVy;
                    strokeVy += sAcc * dt;
                    strokeY += strokeVy * dt;

                    if (!scrollPushActive || nowMs - scrollPushLastTs > 45) {
                        wheelScrollVel *= Math.exp(-13 * dt);
                    }

                    const curRenderY = clamp(curY + strokeY, -size * 0.22, boxHeight + size * 0.22);
                    const targetPivotX = lerp(boxWidth * 0.5, curX, 0.24);
                    elbowPivotX += (targetPivotX - elbowPivotX) * (1 - Math.exp(-2.8 * dt));
                    const pivotY = boxHeight + 0.65 * size;
                    const ikRad = Math.atan2(curX - elbowPivotX, Math.max(40, pivotY - curRenderY));
                    const ikDeg = (ikRad * 180) / Math.PI;
                    const velLeanDeg = clamp(vx * 0.016, -10, 10);
                    const targetAngleDeg = clamp(ikDeg + velLeanDeg + scrollAngleBias, -maxSwingDeg, maxSwingDeg);

                    const angAccel = 160 * (targetAngleDeg - curAngleDeg) - 20 * angleVel;
                    angleVel += angAccel * dt;
                    curAngleDeg = clamp(curAngleDeg + angleVel * dt, -maxSwingDeg * 1.05, maxSwingDeg * 1.05);

                    const desiredTiltX = clamp(vx * 0.00044 - shearX * 0.42, -0.35, 0.35);
                    const desiredTiltY = clamp(-(vy + strokeVy * 0.35) * 0.00044 + shearY * 0.44 + scrollPitchBias, -0.38, 0.38);
                    tiltX += (desiredTiltX - tiltX) * (1 - Math.exp(-12 * dt));
                    tiltY += (desiredTiltY - tiltY) * (1 - Math.exp(-12 * dt));

                    if (!isGrabbing || performance.now() - lastDragTime > 45) {
                        targetShearX *= Math.exp(-14 * dt);
                        targetShearY *= Math.exp(-14 * dt);
                        dragSpeed *= Math.exp(-12 * dt);
                    }
                    const sax = 195 * (targetShearX - shearX) - 21 * shearVx;
                    const say = 195 * (targetShearY + scrollShearBias - shearY) - 21 * shearVy;
                    shearVx += sax * dt;
                    shearVy += say * dt;
                    shearX += shearVx * dt;
                    shearY += shearVy * dt;

                    const sqAccel = 220 * (targetBoundarySquash - boundarySquash) - 20 * boundarySquashVel;
                    boundarySquashVel += sqAccel * dt;
                    boundarySquash = clamp(boundarySquash + boundarySquashVel * dt, 0, 0.09);

                    recede += (targetRecede - recede) * (1 - Math.exp(-13 * dt));
                    dodgeOffsetX += (targetDodgeX - dodgeOffsetX) * (1 - Math.exp(-11 * dt));

                    const pressStiff = scrollPushActive && !isRegripping ? 320 : 240;
                    const pressDamp = scrollPushActive && !isRegripping ? 28 : 26;
                    const pressAccel = pressStiff * (effectivePressTarget - press) - pressDamp * pressVel;
                    pressVel += pressAccel * dt;
                    press = clamp(press + pressVel * dt, 0, 1);

                    // Progressive hold-force ramp F (0 -> 1 on manual hold; fluid grip/glide on scrollPush)
                    if (isPressed && targetPress > 0.5) {
                        const rampRate = 6.2;
                        holdPressure += (1 - holdPressure) * (1 - Math.exp(-rampRate * dt));
                    } else if (isPressed) {
                        holdPressure += (0.20 - holdPressure) * (1 - Math.exp(-8.0 * dt));
                    } else if (scrollPushActive && !isRegripping && scrollPushPressTarget > 0.5) {
                        holdPressure += (scrollPushPressTarget - holdPressure) * (1 - Math.exp(-9.0 * dt));
                    } else if (scrollPushActive && isRegripping) {
                        // Ease gently to a soft mid-grip (~0.28) during re-grip glide instead of flashing to 0
                        const regripHoldTarget = clamp(scrollPushPressTarget * 0.82, 0.26, 0.85);
                        holdPressure += (regripHoldTarget - holdPressure) * (1 - Math.exp(-8.5 * dt));
                    } else {
                        holdPressure += (0 - holdPressure) * (1 - Math.exp(-13.5 * dt));
                    }

                    presence += (targetPresence - presence) * (1 - Math.exp(-10 * dt));

                    if (h2Presence > 0.002 || h2TargetPresence > 0.002) {
                        const ax2 = stiffness * (h2TargetX - h2X) - damping * h2Vx;
                        const ay2 = stiffness * (h2TargetY - h2Y) - damping * h2Vy;
                        h2Vx += ax2 * dt;
                        h2Vy += ay2 * dt;
                        h2X += h2Vx * dt;
                        h2Y += h2Vy * dt;
                        const ik2 = (Math.atan2(h2X - boxWidth * 0.5, Math.max(40, pivotY - h2Y)) * 180) / Math.PI;
                        h2AngleDeg += (clamp(ik2, -maxSwingDeg, maxSwingDeg) - h2AngleDeg) * (1 - Math.exp(-14 * dt));
                        h2Press += (h2TargetPress - h2Press) * (1 - Math.exp(-18 * dt));
                        h2Presence += (h2TargetPresence - h2Presence) * (1 - Math.exp(-12 * dt));
                    }

                    accumulator -= FIXED_DT;
                    steps++;
                }

                if (!isGrabbing && Math.abs(scrollVel) > 6) {
                    const moved = scrollTargetBy(scrollVel * frameDt);
                    if (!moved) {
                        boundarySquashVel += clamp(Math.abs(scrollVel) * 0.0005, 0.08, 0.45);
                        scrollVel = 0;
                    } else {
                        scrollVel *= Math.exp(-5.5 * frameDt);
                        if (Math.abs(scrollVel) <= 6) {
                            scrollVel = 0;
                        }
                    }
                }

                const effForce = clamp(
                    Math.min(
                        (press * 0.16 + holdPressure * 0.84) * pressForce,
                        lerp(1.25, 0.24, recede)
                    ),
                    0,
                    1.25
                );
                const handTravelSpeed = Math.hypot(vx, vy + strokeVy);
                const effectiveMotionSpeed = Math.max(isGrabbing ? dragSpeed : 0, handTravelSpeed);
                const allowCondDeposit =
                    isPressed &&
                    targetPress > 0.5 &&
                    !scrollPushActive &&
                    !isRegripping &&
                    Math.abs(strokeY) < 1.5 &&
                    Math.abs(wheelScrollVel) < 10 &&
                    effectiveMotionSpeed < 40;
                if (condensation) {
                    condensationEnergy = Math.max(
                        0,
                        condensationEnergy * Math.exp(-frameDt / condensationDecay) - 0.0028
                    );
                    if (allowCondDeposit && effForce > 0.35 && presence > 0.1) {
                        condensationEnergy = Math.max(
                            condensationEnergy,
                            clamp((effForce - 0.35) / 0.58, 0, 1) * presence
                        );
                    }
                } else {
                    condensationEnergy = 0;
                }

                const targetPivotNow = lerp(boxWidth * 0.5, targetX, 0.24);
                const ikRestDeg = clamp(
                    (Math.atan2(targetX - targetPivotNow, Math.max(40, boxHeight + 0.65 * size - targetY)) * 180) / Math.PI,
                    -maxSwingDeg,
                    maxSwingDeg
                );

                const posSettled =
                    Math.abs(targetX - curX) < 0.05 &&
                    Math.abs(targetY - curY) < 0.05 &&
                    Math.abs(vx) < 0.08 &&
                    Math.abs(vy) < 0.08 &&
                    Math.abs(targetPivotNow - elbowPivotX) < 0.15;
                const angleSettled =
                    Math.abs(ikRestDeg - curAngleDeg) < 0.05 &&
                    Math.abs(angleVel) < 0.08 &&
                    Math.abs(tiltX) < 0.002 &&
                    Math.abs(tiltY) < 0.002;
                const shearSettled =
                    Math.abs(shearX) < 0.002 &&
                    Math.abs(shearY) < 0.002 &&
                    Math.abs(shearVx) < 0.01 &&
                    Math.abs(shearVy) < 0.01;
                const squashSettled =
                    Math.abs(targetBoundarySquash - boundarySquash) < 0.001 &&
                    Math.abs(boundarySquashVel) < 0.005;
                const recedeSettled =
                    Math.abs(targetRecede - recede) < 0.002 && Math.abs(targetDodgeX - dodgeOffsetX) < 0.08;
                const pressSettled =
                    !isPressed &&
                    !scrollPushActive &&
                    !isRegripping &&
                    Math.abs(targetPress - press) < 0.001 &&
                    Math.abs(pressVel) < 0.001 &&
                    holdPressure < 0.002;
                const strokeSettled =
                    !scrollPushActive &&
                    !isRegripping &&
                    Math.abs(targetStrokeY - strokeY) < 0.08 &&
                    Math.abs(strokeVy) < 0.12 &&
                    Math.abs(wheelScrollVel) < 2;
                const presenceSettled = Math.abs(targetPresence - presence) < 0.001;
                const h2Settled =
                    secondPointerId === null &&
                    Math.abs(h2TargetPresence - h2Presence) < 0.002 &&
                    Math.abs(h2Press) < 0.005;
                const scrollSettled = !isGrabbing && Math.abs(scrollVel) <= 6;
                const condSettled = condensationEnergy < 0.005;

                if (
                    posSettled &&
                    angleSettled &&
                    shearSettled &&
                    squashSettled &&
                    recedeSettled &&
                    pressSettled &&
                    strokeSettled &&
                    presenceSettled &&
                    h2Settled &&
                    scrollSettled &&
                    condSettled
                ) {
                    curX = targetX;
                    curY = targetY;
                    strokeY = targetStrokeY;
                    strokeVy = 0;
                    wheelScrollVel = 0;
                    scrollPushActive = false;
                    isRegripping = false;
                    scrollPushPressTarget = 0;
                    elbowPivotX = targetPivotNow;
                    vx = 0;
                    vy = 0;
                    curAngleDeg = ikRestDeg;
                    angleVel = 0;
                    tiltX = 0;
                    tiltY = 0;
                    shearX = 0;
                    shearY = 0;
                    shearVx = 0;
                    shearVy = 0;
                    boundarySquash = targetBoundarySquash;
                    boundarySquashVel = 0;
                    recede = targetRecede;
                    dodgeOffsetX = targetDodgeX;
                    dragSpeed = 0;
                    press = targetPress;
                    pressVel = 0;
                    holdPressure = 0;
                    presence = targetPresence;
                    h2Presence = h2TargetPresence;
                    h2Press = h2TargetPress;
                    scrollVel = 0;
                    condensationEnergy = 0;
                    renderFrame(frameDt, true);
                    isDirty = false;
                    return;
                }

                renderFrame(frameDt, false);
            },

            setOptions(next: FXOptions) {
                let primaryAssetChanged = false;
                let relaxedAssetChanged = false;
                if (typeof next.size === 'number' && next.size > 20) size = next.size;
                if (typeof next.idleBlur === 'number') idleBlur = Math.max(0, next.idleBlur);
                if (typeof next.pressBlur === 'number') pressBlur = Math.max(0, next.pressBlur);
                if (typeof next.idleOpacity === 'number') idleOpacity = clamp(next.idleOpacity, 0, 1);
                if (typeof next.pressOpacity === 'number') pressOpacity = clamp(next.pressOpacity, 0, 1);
                if (typeof next.stiffness === 'number' && next.stiffness > 1) stiffness = next.stiffness;
                if (typeof next.damping === 'number' && next.damping > 0.5) damping = next.damping;
                if (typeof next.swingAngle === 'number') {
                    maxSwingDeg = clamp(next.swingAngle, 0, 42);
                } else if (typeof next.tilt === 'number') {
                    maxSwingDeg = clamp(next.tilt, 0, 42);
                }
                if (next.tone !== undefined) tone = normalizeTone(next.tone);
                if (typeof next.pressForce === 'number') {
                    pressForce = clamp(next.pressForce, 0.3, 1.8);
                    renderer?.markHeightDirty();
                }
                if (typeof next.frostDepth === 'number') frostDepth = clamp(next.frostDepth, 0.3, 2.0);
                if (typeof next.dragShear === 'number') dragShear = clamp(next.dragShear, 0, 2.0);
                if (typeof next.multiTouch === 'boolean') {
                    multiTouch = next.multiTouch;
                    if (!multiTouch) {
                        secondPointerId = null;
                        h2TargetPresence = 0;
                        h2TargetPress = 0;
                    }
                }
                if (typeof next.condensationDecay === 'number') {
                    condensationDecay = clamp(next.condensationDecay, 0.25, 2.0);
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
                if (typeof next.scrollPush === 'boolean') {
                    scrollPush = next.scrollPush;
                    if (!scrollPush) {
                        scrollPushActive = false;
                        isRegripping = false;
                        scrollPushPressTarget = 0;
                        wheelScrollVel = 0;
                        targetStrokeY = 0;
                    }
                }
                if (typeof next.scrollStroke === 'number') {
                    scrollStrokeOpt = next.scrollStroke >= 30 ? clamp(next.scrollStroke, 30, 220) : 0;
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
                        primaryAssetChanged = true;
                    }
                }
                if (typeof next.relaxedDepthMapSrc === 'string') {
                    const clean = next.relaxedDepthMapSrc.trim();
                    if (clean !== relaxedDepthMapSrc) {
                        relaxedDepthMapSrc = clean;
                        relaxedAssetChanged = true;
                    }
                }
                if (typeof next.silhouetteSrc === 'string') {
                    const clean = next.silhouetteSrc.trim();
                    if (clean !== silhouetteSrc) {
                        silhouetteSrc = clean;
                        primaryAssetChanged = true;
                    }
                }
                if (primaryAssetChanged) {
                    if (depthMapSrc) {
                        renderer?.loadPrimaryImage(depthMapSrc, true);
                    } else if (silhouetteSrc) {
                        renderer?.loadPrimaryImage(silhouetteSrc, false);
                    } else {
                        renderer?.clearPrimaryImage();
                    }
                }
                if (relaxedAssetChanged) {
                    if (relaxedDepthMapSrc) {
                        renderer?.loadRelaxedImage(relaxedDepthMapSrc);
                    } else {
                        renderer?.clearRelaxedImage();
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
                isDestroyed = true;
                onFallbackRepaint = null;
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
                renderer = null;
                if (contextLease) {
                    const lease = contextLease;
                    contextLease = null;
                    releaseExternalWebGLContext(lease);
                }
                stageEl.remove();
                sheenEl.remove();
                el.removeAttribute('data-fx-ready');
                el.style.removeProperty('--fx-glass-press');
                delete (el as unknown as Record<string, unknown>).__fluxFrostedHand;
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

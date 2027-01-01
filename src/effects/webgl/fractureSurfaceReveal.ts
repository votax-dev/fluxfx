import { DEFAULT_VERTEX_SHADER } from '../../core/ShaderCache';
import { isVideoUrl } from '../../core/lcp';
import { discoverElementTextureHints } from '../../core/textureHints';
import { WebGLQuad, type WebGLQuadOptions } from '../../core/webGLQuad';
import { createCoverageGrid } from './coverageGrid';
import { resolveEffectColors, resolveBgUniforms } from './factory';
import { GLSL_NOISE, optBool, optNum, optStr } from './helpers';
import type { FXOptions, FXPlugin, MediaTextureSource, UniformValue } from '../../core/types';

const FEEDBACK_HEADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPrevFrame;
uniform float uDelta;
uniform vec2 uResolution;
uniform vec2 uMouse;
uniform vec2 uMouseVel;
uniform float uMouseDown;
uniform float uMouseActive;
uniform float uReset;
uniform float uRevealAll;
uniform float uSeedPeek;
uniform float uInitialTear;
uniform float uRequirePress;
uniform float uSuppressStamp;
uniform float uHeal;
uniform float uRadius;
`;

const DISPLAY_HEADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uFeedback;
uniform sampler2D uBaseTex;
uniform sampler2D uRevealTex;
uniform sampler2D uDepthTex;
uniform float uBaseTexReady;
uniform float uRevealTexReady;
uniform float uDepthTexReady;
uniform vec2 uBaseTexSize;
uniform vec2 uRevealTexSize;
uniform vec2 uDepthTexSize;
uniform vec2 uResolution;
uniform vec2 uMouse;
uniform vec3 uBgColor;
uniform float uHasBgColor;
uniform float uTransparentBg;
uniform float uFit;
uniform vec2 uPosition;
uniform float uFiberWidth;
uniform float uShadowStrength;
uniform float uDepthScale;
uniform float uEdgeRoughness;
uniform vec3 uColor1;
uniform vec3 uColor3;
uniform vec3 uPaperColor;
uniform float uHasPaperColor;
uniform vec3 uShadowColor;
uniform float uHasShadowColor;
uniform float uVideoLayout;
uniform float uAtlasGutterPx;
uniform float uLumaReveal;
uniform float uEdgeRefraction;
`;

const FRACTURE_FEEDBACK = `${FEEDBACK_HEADER}

float samplePrev(vec2 uv) {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
  return texture(uPrevFrame, uv).r;
}

void main() {
  if (uRevealAll > 0.5) {
    fragColor = vec4(1.0, 0.0, 0.0, 1.0);
    return;
  }

  float mask = uReset > 0.5 ? 0.0 : texture(uPrevFrame, vUv).r;
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);

  // Optional organic pre-torn teaser peek so visitors immediately notice the interactive paper surface
  if (uSeedPeek > 0.5 && uInitialTear > 0.01) {
    vec2 peekCenter = vec2(0.74, 0.36);
    float peekRad = clamp(uInitialTear, 0.0, 1.0) * 0.24 + 0.06;
    float dPeek = length((vUv - peekCenter) * aspect);
    float domePeek = clamp(1.0 - dPeek / peekRad, 0.0, 1.0);
    mask = max(mask, pow(domePeek, 1.05));
  }

  if (uReset > 0.5) {
    fragColor = vec4(mask, 0.0, 0.0, 1.0);
    return;
  }

  float prev = mask;

  // Frame-rate independent isotropic Eikonal level-set erosion
  if (uHeal > 0.001) {
    float dtScale = clamp(uDelta * 60.0, 0.25, 2.5);
    vec2 texel = 1.0 / max(uResolution, vec2(1.0));
    float c = samplePrev(vUv);
    float t = samplePrev(vUv + vec2(0.0, texel.y));
    float b = samplePrev(vUv - vec2(0.0, texel.y));
    float l = samplePrev(vUv - vec2(texel.x, 0.0));
    float r = samplePrev(vUv + vec2(texel.x, 0.0));
    float tl = samplePrev(vUv + vec2(-texel.x, texel.y));
    float tr = samplePrev(vUv + vec2(texel.x, texel.y));
    float bl = samplePrev(vUv + vec2(-texel.x, -texel.y));
    float br = samplePrev(vUv + vec2(texel.x, -texel.y));

    float avg9 = c * 0.25
      + (t + b + l + r) * 0.125
      + (tl + tr + bl + br) * 0.0625;

    float gx = (tr + 2.0 * r + br - tl - 2.0 * l - bl) * 0.125;
    float gy = (bl + 2.0 * b + br - tl - 2.0 * t - tr) * 0.125;
    float gradMag = length(vec2(gx, gy));

    float speedPx = clamp(uHeal, 0.0, 2.5) * 0.85 * dtScale;
    float smoothed = mix(prev, avg9, clamp(0.12 * dtScale, 0.04, 0.30));
    mask = max(0.0, smoothed - speedPx * gradMag);
    if (mask < 0.012) mask = 0.0;
  }

  // Smooth conical/bell capsule stamp (sharp fractal cut happens in display)
  bool pointerInside = uSuppressStamp < 0.5
    && uMouseActive > 0.05
    && uMouse.x >= 0.0 && uMouse.x <= 1.0
    && uMouse.y >= 0.0 && uMouse.y <= 1.0;

  float moveSpeed = length(uMouseVel);
  bool wantsStamp = uRequirePress > 0.5
    ? (uMouseDown > 0.5)
    : (moveSpeed > 0.0015 || uMouseDown > 0.5);

  if (pointerInside && wantsStamp) {
    float stepDt = clamp(uDelta, 0.004, 0.05);
    vec2 prevMouse = uMouse - clamp(uMouseVel * stepDt * 1.4, vec2(-0.18), vec2(0.18));
    vec2 pa = (vUv - prevMouse) * aspect;
    vec2 ba = (uMouse - prevMouse) * aspect;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
    float d = length(pa - ba * h);

    float rad = max(0.07, uRadius * (uMouseDown > 0.5 ? 1.35 : 1.0));
    float dome = clamp((1.0 - d / rad) * 1.18, 0.0, 1.0);
    float stamp = pow(dome, 1.05);
    mask = max(mask, stamp);
  }

  // Saturate near-complete interior mask cleanly to 1.0 so 8-bit/16-bit FBOs never leave quantization ridges
  if (mask > 0.94) mask = 1.0;

  fragColor = vec4(mask, 0.0, 0.0, 1.0);
}`;

const FRACTURE_DISPLAY = `${DISPLAY_HEADER}
${GLSL_NOISE}

float fbm(vec2 p) {
  return fxFbm(p, 4);
}

float fbm2(vec2 p) {
  return fxFbm(p, 2);
}

float fbm3(vec2 p) {
  return fxFbm(p, 3);
}

float evalFractureThreshold(vec2 uv, vec2 aspect, out float outMicro, out vec2 outWp) {
  vec2 p = uv * aspect;
  vec2 warp = vec2(fbm(p * 3.1 + vec2(1.7, 9.2)), fbm(p * 3.1 + vec2(8.3, 2.8))) - 0.5;
  vec2 wp = p + warp * 0.18;
  outWp = wp;

  float macroRip = 1.0 - abs(fbm(wp * 4.4 * vec2(1.0, 1.35)) * 2.0 - 1.0);
  float mesoTeeth = 1.0 - abs(fbm(wp * 15.5) * 2.0 - 1.0);
  float microFiber = fbm(p * 86.0 + warp * 2.6);
  outMicro = microFiber;

  float tearAmp = clamp(uEdgeRoughness, 0.0, 1.0) * 0.50;
  float crack = (macroRip - 0.52) * 0.62 + (mesoTeeth - 0.50) * 0.28 + (microFiber - 0.5) * 0.14;
  return 0.46 + crack * tearAmp;
}

float evalFractureThresholdLite2(vec2 uv, vec2 aspect) {
  vec2 p = uv * aspect;
  vec2 warp = vec2(fbm2(p * 3.1 + vec2(1.7, 9.2)), fbm2(p * 3.1 + vec2(8.3, 2.8))) - 0.5;
  vec2 wp = p + warp * 0.18;
  float macroRip = 1.0 - abs(fbm2(wp * 4.4 * vec2(1.0, 1.35)) * 2.0 - 1.0);
  float mesoTeeth = 1.0 - abs(fbm2(wp * 15.5) * 2.0 - 1.0);
  float tearAmp = clamp(uEdgeRoughness, 0.0, 1.0) * 0.50;
  float crack = (macroRip - 0.52) * 0.62 + (mesoTeeth - 0.50) * 0.28;
  return 0.46 + crack * tearAmp;
}

float evalFractureThresholdLite3(vec2 uv, vec2 aspect) {
  vec2 p = uv * aspect;
  vec2 warp = vec2(fbm3(p * 3.1 + vec2(1.7, 9.2)), fbm3(p * 3.1 + vec2(8.3, 2.8))) - 0.5;
  vec2 wp = p + warp * 0.18;
  float macroRip = 1.0 - abs(fbm3(wp * 4.4 * vec2(1.0, 1.35)) * 2.0 - 1.0);
  float mesoTeeth = 1.0 - abs(fbm3(wp * 15.5) * 2.0 - 1.0);
  float tearAmp = clamp(uEdgeRoughness, 0.0, 1.0) * 0.50;
  float crack = (macroRip - 0.52) * 0.62 + (mesoTeeth - 0.50) * 0.28;
  return 0.46 + crack * tearAmp;
}

float evalHolePhi(vec2 uv, vec2 aspect) {
  float s = texture(uFeedback, clamp(uv, 0.0, 1.0)).r;
  return s - evalFractureThresholdLite3(uv, aspect);
}

float evalHolePhiFast(vec2 uv, vec2 aspect) {
  float s = texture(uFeedback, clamp(uv, 0.0, 1.0)).r;
  return s - evalFractureThresholdLite2(uv, aspect);
}

vec2 computeFitUv(vec2 uv, vec2 res, vec2 texSize, float fitMode, vec2 align) {
  float canvasAspect = res.x / max(res.y, 1.0);
  float texAspect = texSize.x / max(texSize.y, 1.0);
  float r = canvasAspect / max(texAspect, 0.0001);

  vec2 scale = vec2(1.0);
  if (fitMode < 0.5) {
    if (r > 1.0) scale = vec2(1.0, 1.0 / r);
    else scale = vec2(r, 1.0);
  } else {
    if (r > 1.0) scale = vec2(r, 1.0);
    else scale = vec2(1.0, 1.0 / r);
  }

  return (uv - align) * scale + align;
}

vec4 samplePackedLayerGrad(
  sampler2D tex,
  vec2 uv,
  vec2 texSize,
  vec2 ddx,
  vec2 ddy,
  float layoutMode,
  float gutterPx,
  bool isLayerB
) {
  vec2 f = clamp(vec2(uv.x, 1.0 - uv.y), 0.0, 1.0);
  vec2 gx = vec2(ddx.x, -ddx.y);
  vec2 gy = vec2(ddy.x, -ddy.y);
  vec2 safeSize = max(texSize, vec2(1.0));
  if (layoutMode > 0.5 && layoutMode < 1.5) {
    float hx = 0.5 / safeSize.x;
    float gNorm = clamp(gutterPx / safeSize.x, 0.0, 0.25);
    float halfW = max(0.01, 0.5 - gNorm * 0.5);
    float lo = isLayerB ? (0.5 + gNorm * 0.5 + hx) : hx;
    float hi = isLayerB ? (1.0 - hx) : max(lo, halfW - hx);
    float span = max(0.001, hi - lo);
    f.x = mix(lo, hi, f.x);
    gx.x *= span;
    gy.x *= span;
  } else if (layoutMode >= 1.5) {
    float hy = 0.5 / safeSize.y;
    float gNorm = clamp(gutterPx / safeSize.y, 0.0, 0.25);
    float halfH = max(0.01, 0.5 - gNorm * 0.5);
    float lo = isLayerB ? (0.5 + gNorm * 0.5 + hy) : hy;
    float hi = isLayerB ? (1.0 - hy) : max(lo, halfH - hy);
    float span = max(0.001, hi - lo);
    f.y = mix(lo, hi, f.y);
    gx.y *= span;
    gy.y *= span;
  }
  return textureGrad(tex, f, gx, gy);
}

void main() {
  if (uBaseTexReady < 0.5) {
    if (uHasBgColor > 0.5 && uTransparentBg < 0.5) fragColor = vec4(uBgColor, 1.0);
    else fragColor = vec4(0.0);
    return;
  }

  vec2 effBaseSize = max(uBaseTexSize, vec2(1.0));
  vec2 effRevealSize = max(uRevealTexSize, vec2(1.0));
  if (uVideoLayout > 0.5 && uVideoLayout < 1.5) {
    effBaseSize = vec2(max(1.0, (effBaseSize.x - uAtlasGutterPx) * 0.5), effBaseSize.y);
    effRevealSize = effBaseSize;
  } else if (uVideoLayout >= 1.5) {
    effBaseSize = vec2(effBaseSize.x, max(1.0, (effBaseSize.y - uAtlasGutterPx) * 0.5));
    effRevealSize = effBaseSize;
  } else if (uLumaReveal > 0.5 && uRevealTexReady < 0.5) {
    effRevealSize = effBaseSize;
  }

  // Compute explicit screen-space UV gradients in 100% uniform control flow BEFORE any per-pixel early-out
  // so trilinear mipmap sampling via textureGrad() NEVER suffers 2x2 quad derivative corruption on Metal/ANGLE!
  vec2 baseUv = computeFitUv(vUv, uResolution, effBaseSize, uFit, uPosition);
  vec2 dBaseDx = dFdx(baseUv);
  vec2 dBaseDy = dFdy(baseUv);
  vec2 revUvBase = computeFitUv(vUv, uResolution, effRevealSize, uFit, uPosition);
  vec2 dRevDx = dFdx(revUvBase);
  vec2 dRevDy = dFdy(revUvBase);
  vec2 depthUvBase = computeFitUv(vUv, uResolution, max(uDepthTexSize, vec2(1.0)), uFit, uPosition);
  vec2 dDepthDx = dFdx(depthUvBase);
  vec2 dDepthDy = dFdy(depthUvBase);

  bool inBase = baseUv.x >= 0.0 && baseUv.x <= 1.0 && baseUv.y >= 0.0 && baseUv.y <= 1.0;
  if (!inBase) {
    if (uHasBgColor > 0.5 && uTransparentBg < 0.5) fragColor = vec4(uBgColor, 1.0);
    else fragColor = vec4(0.0);
    return;
  }

  float depth = 0.5;
  if (uDepthTexReady > 0.5) {
    vec2 df = clamp(vec2(depthUvBase.x, 1.0 - depthUvBase.y), 0.0, 1.0);
    depth = textureGrad(uDepthTex, df, vec2(dDepthDx.x, -dDepthDx.y), vec2(dDepthDy.x, -dDepthDy.y)).r;
  }

  vec2 pointer = uMouse - vec2(0.5);
  vec2 parallax = (vec2(depth - 0.5) * uDepthScale) * pointer;

  vec4 baseCol = samplePackedLayerGrad(
    uBaseTex,
    baseUv + vec2(parallax.x, -parallax.y),
    uBaseTexSize,
    dBaseDx,
    dBaseDy,
    uVideoLayout,
    uAtlasGutterPx,
    false
  );
  vec3 baseColor = baseCol.rgb;
  float baseAlpha = baseCol.a;
  if (uLumaReveal > 0.5) {
    baseColor = vec3(dot(baseColor, vec3(0.2126, 0.7152, 0.0722)));
  }

  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 invAspect = vec2(1.0 / aspect.x, 1.0);
  float S = texture(uFeedback, vUv).r;

  float gStep = 0.004;
  float sR = texture(uFeedback, clamp(vUv + vec2( gStep * invAspect.x, 0.0), 0.0, 1.0)).r;
  float sL = texture(uFeedback, clamp(vUv + vec2(-gStep * invAspect.x, 0.0), 0.0, 1.0)).r;
  float sT = texture(uFeedback, clamp(vUv + vec2(0.0,  gStep), 0.0, 1.0)).r;
  float sB = texture(uFeedback, clamp(vUv + vec2(0.0, -gStep), 0.0, 1.0)).r;
  vec2 gradVec = vec2(sR - sL, sT - sB);
  float gradLen = length(gradVec);
  vec2 uphillIso = gradLen > 1e-4 ? (gradVec / gradLen) : vec2(0.0);
  vec2 uphillUv = uphillIso * invAspect;

  // Coarse early-out #1 (untouched top paper — 0 noise octaves, skips reveal texture fetch!)
  float maxProbe = max(S, texture(uFeedback, clamp(vUv + uphillUv * 0.036, 0.0, 1.0)).r);
  if (maxProbe < 0.16) {
    if (uHasBgColor > 0.5 && uTransparentBg < 0.5) {
      fragColor = vec4(mix(uBgColor, baseColor, baseAlpha), 1.0);
    } else {
      fragColor = vec4(baseColor * baseAlpha, baseAlpha);
    }
    return;
  }

  // Coarse early-out #2 (fully revealed interior outside outer drop-shadow radius — pure Layer B!)
  vec2 shOff1 = vec2(-0.011, 0.014) * invAspect;
  vec2 shOff2 = vec2(-0.024, 0.030) * invAspect;
  float sSh1 = texture(uFeedback, clamp(vUv + shOff1, 0.0, 1.0)).r;
  float sSh2 = texture(uFeedback, clamp(vUv + shOff2, 0.0, 1.0)).r;
  if (S >= 0.94 && sR >= 0.94 && sL >= 0.94 && sT >= 0.94 && sB >= 0.94 && sSh1 >= 0.94 && sSh2 >= 0.94) {
    vec2 revUvFast = revUvBase + vec2(parallax.x, -parallax.y);
    vec4 revFast;
    if (uVideoLayout > 0.5) {
      revFast = samplePackedLayerGrad(uBaseTex, revUvFast, uBaseTexSize, dBaseDx, dBaseDy, uVideoLayout, uAtlasGutterPx, true);
    } else if (uRevealTexReady > 0.5) {
      revFast = samplePackedLayerGrad(uRevealTex, revUvFast, uRevealTexSize, dRevDx, dRevDy, 0.0, 0.0, false);
    } else {
      revFast = samplePackedLayerGrad(uBaseTex, revUvFast, uBaseTexSize, dBaseDx, dBaseDy, 0.0, 0.0, false);
    }
    if (uHasBgColor > 0.5 && uTransparentBg < 0.5) {
      fragColor = vec4(mix(uBgColor, revFast.rgb, revFast.a), 1.0);
    } else {
      fragColor = vec4(revFast.rgb * revFast.a, revFast.a);
    }
    return;
  }

  float microFiber;
  vec2 wp;
  float thresholdHole = evalFractureThreshold(vUv, aspect, microFiber, wp);
  float phiHole = S - thresholdHole;

  // High-contrast independent peel width: thin ~3px, wide ~18-22px ragged pulp
  float peelMacro = smoothstep(0.28, 0.72, fbm(wp * 5.0 + vec2(11.3, 4.7)));
  float peelMeso  = smoothstep(0.26, 0.74, fbm(wp * 16.5 + vec2(3.1, 8.9)));
  float peelMix   = clamp(peelMacro * 0.72 + peelMeso * 0.28, 0.0, 1.0);
  float rimScale  = mix(0.35, 1.45, clamp(uFiberWidth, 0.0, 1.0));
  float flangeUv  = mix(0.0045, 0.026, pow(peelMix, 1.1)) * rimScale + (microFiber - 0.5) * 0.0045;
  flangeUv = max(0.0025, flangeUv);

  // Uphill hole-anchored outer cut: no hollow worms when the hole closes
  float phiHalf = evalHolePhi(vUv + uphillUv * (flangeUv * 0.5), aspect);
  float phiFull = evalHolePhi(vUv + uphillUv * flangeUv, aspect);
  float phiTopCoat = max(phiHole, max(phiHalf, phiFull));

  // Analytical AA avoids calling fwidth() after divergent per-pixel early-return branches (Safari/Metal safe)
  float pxScale = 1.6 / max(min(uResolution.x, uResolution.y), 1.0);
  float aaHole = max(pxScale * 2.4, 0.0035);
  float aaTop  = max(pxScale * 2.8, 0.004);
  float hole = smoothstep(-aaHole, aaHole, phiHole);
  float topRipped = smoothstep(-aaTop, aaTop, phiTopCoat);

  // Strict interior cutoff envelope: guarantees zero fiber/refraction/outline artifacts inside revealed hole
  float rimGate = smoothstep(0.04, 0.20, S) * (1.0 - smoothstep(0.76, 0.90, S));
  float paperFlange = clamp(topRipped - hole, 0.0, 1.0) * (1.0 - smoothstep(0.76, 0.90, S));

  // Branchless Snell-style optical warp strictly gated to the active tear rim
  float tearEdgeBand = 4.0 * hole * (1.0 - hole) * rimGate;
  vec2 refractShift = uphillIso * clamp(uEdgeRefraction, 0.0, 0.08) * tearEdgeBand;
  vec2 revUv = computeFitUv(vUv + refractShift, uResolution, effRevealSize, uFit, uPosition) + vec2(parallax.x, -parallax.y);

  vec4 revCol;
  if (uVideoLayout > 0.5) {
    revCol = samplePackedLayerGrad(uBaseTex, revUv, uBaseTexSize, dBaseDx, dBaseDy, uVideoLayout, uAtlasGutterPx, true);
  } else if (uRevealTexReady > 0.5) {
    revCol = samplePackedLayerGrad(uRevealTex, revUv, uRevealTexSize, dRevDx, dRevDy, 0.0, 0.0, false);
  } else if (uLumaReveal > 0.5) {
    revCol = samplePackedLayerGrad(uBaseTex, revUv, uBaseTexSize, dBaseDx, dBaseDy, 0.0, 0.0, false);
  } else {
    revCol = baseCol;
  }
  vec3 revealColor = revCol.rgb;
  float revealAlpha = revCol.a;

  // Fibrous white cellulose pulp + curled edge (evaluated only when outside pure hole)
  vec3 paperColor = vec3(0.0);
  if (paperFlange > 0.001) {
    float flangePos = clamp(phiTopCoat / max(phiTopCoat - phiHole, 0.004), 0.0, 1.0);
    float fiberGrain = fbm(vUv * aspect * 135.0 + wp * 0.8);
    float finePulp = 0.84 + 0.16 * fiberGrain;
    float outerBevel = mix(0.76, 1.0, smoothstep(0.0, 0.18, flangePos));
    float innerCurl  = mix(1.03, 0.90, smoothstep(0.72, 1.0, flangePos));
    vec3 basePaperTint = uHasPaperColor > 0.5 ? uPaperColor : uColor1;
    paperColor = basePaperTint * finePulp * outerBevel * innerCurl;
  }

  // Matching jagged cast shadow onto revealed layer, cleanly zeroed outside outer un-torn paper shadow radius
  float castShadow = 0.0;
  float shadowGate = 1.0 - smoothstep(0.78, 0.94, min(sSh1, sSh2));
  if (hole > 0.001 && uShadowStrength > 0.001 && shadowGate > 0.001) {
    float phiSh1 = evalHolePhiFast(vUv + shOff1, aspect);
    float phiSh2 = evalHolePhiFast(vUv + shOff2, aspect);
    float shCore = hole * (1.0 - smoothstep(-0.035, 0.035, phiSh1));
    float shSoft = hole * (1.0 - smoothstep(-0.12, 0.08, phiSh2));
    castShadow = clamp((shCore * 0.56 + shSoft * 0.28) * clamp(uShadowStrength, 0.0, 1.5) * shadowGate, 0.0, 0.82);
  }

  vec3 shadowTint = uHasShadowColor > 0.5 ? uShadowColor : min(uColor3, vec3(0.25));
  vec3 revealShaded = mix(revealColor, revealColor * shadowTint, castShadow);
  float outAlpha = mix(baseAlpha, revealAlpha, hole);
  vec3 col = mix(baseColor, revealShaded, hole);
  col = mix(col, paperColor, paperFlange);
  outAlpha = max(outAlpha, paperFlange * baseAlpha);
  if (uHasBgColor > 0.5 && uTransparentBg < 0.5) {
    fragColor = vec4(mix(uBgColor, col, outAlpha), 1.0);
  } else {
    fragColor = vec4(col * outAlpha, outAlpha);
  }
}`;

function resolveFitValue(fit: unknown): number {
  return String(fit ?? 'cover').trim().toLowerCase() === 'contain' ? 1.0 : 0.0;
}

function resolvePositionVec(position: unknown): [number, number] {
  const raw = String(position ?? 'center').trim().toLowerCase();
  if (raw === 'bottom') return [0.5, 0.0];
  if (raw === 'top') return [0.5, 1.0];
  return [0.5, 0.5];
}

function resolveVideoLayoutNum(v: unknown): number {
  const s = String(v ?? 'separate').trim().toLowerCase();
  if (s === 'side-by-side' || s === 'sbs') return 1.0;
  if (s === 'top-bottom' || s === 'tb') return 2.0;
  return 0.0;
}

function isMediaSourceVideo(src: MediaTextureSource | undefined): boolean {
  if (!src) return false;
  if (typeof HTMLVideoElement !== 'undefined' && src instanceof HTMLVideoElement) return true;
  if (typeof src === 'object' && 'type' in src) return src.type === 'video';
  return typeof src === 'string' && isVideoUrl(src);
}

function firstMediaSource(
  options: FXOptions,
  keys: string[],
  fallbackVideo: HTMLVideoElement | null,
  fallbackUrl: string,
  posterUrl?: string
): MediaTextureSource {
  for (const key of keys) {
    const value = options[key];
    if (typeof HTMLVideoElement !== 'undefined' && value instanceof HTMLVideoElement) {
      return value;
    }
    if (value && typeof value === 'object' && 'src' in (value as Record<string, unknown>)) {
      const desc = value as { type?: string; src?: string; poster?: string };
      if (typeof desc.src === 'string' && desc.src.trim() !== '') {
        return desc.type === 'video'
          ? { type: 'video', src: desc.src.trim(), poster: desc.poster || posterUrl }
          : { type: 'image', src: desc.src.trim() };
      }
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const trimmed = value.trim();
      if (isVideoUrl(trimmed) && posterUrl) {
        return { type: 'video', src: trimmed, poster: posterUrl };
      }
      return trimmed;
    }
  }
  if (fallbackVideo) return fallbackVideo;
  return fallbackUrl;
}

function resolveTextures(options: FXOptions, el?: HTMLElement): Record<string, MediaTextureSource> {
  const hints = el ? discoverElementTextureHints(el) : null;
  const posterUrl =
    (typeof options.videoPoster === 'string' && options.videoPoster.trim()) ||
    (typeof options.poster === 'string' && options.poster.trim()) ||
    '';
  const layoutNum = resolveVideoLayoutNum(options.videoLayout);
  const depthStr = typeof options.depthMap === 'string' && options.depthMap.trim()
    ? options.depthMap.trim()
    : typeof options.depthSrc === 'string' && options.depthSrc.trim()
      ? options.depthSrc.trim()
      : '';
  return {
    uBaseTex: firstMediaSource(
      options,
      ['baseSrc', 'topSrc', 'baseImage', 'image'],
      hints?.primaryVideo ?? null,
      hints?.primarySrc ?? '',
      posterUrl
    ),
    uRevealTex:
      layoutNum > 0.5
        ? ''
        : firstMediaSource(
            options,
            ['revealSrc', 'bottomSrc', 'revealImage'],
            hints?.revealVideo ?? null,
            hints?.revealSrc ?? ''
          ),
    uDepthTex: depthStr,
  };
}

function resolveTriggerPress(options: FXOptions): number {
  const raw = optStr(options, 'trigger', 'hover').trim().toLowerCase();
  return raw === 'drag' || raw === 'press' || raw === 'click' ? 1.0 : 0.0;
}

function resolveUniforms(options: FXOptions, hasVideoLayer: boolean): Record<string, UniformValue> {
  const bg = resolveBgUniforms(options, '#0b0f14');
  const paper = resolveBgUniforms(
    { bgColor: options.paperColor as string | undefined ?? options.paperTint as string | undefined },
    '#f2efe7'
  );
  const shadow = resolveBgUniforms({ bgColor: options.shadowColor as string | undefined }, '#090b10');
  const persistent = optBool(options, 'persistent', false);
  const initialTear = Math.max(0, Math.min(1, optNum(options, 'initialTear', 0)));
  const defaultRefraction = hasVideoLayer ? 0.012 : 0.0;
  return {
    uBgColor: bg.uBgColor,
    uHasBgColor: bg.uHasBgColor,
    uTransparentBg: bg.uTransparentBg,
    uPaperColor: paper.uBgColor,
    uHasPaperColor: paper.uHasBgColor,
    uShadowColor: shadow.uBgColor,
    uHasShadowColor: shadow.uHasBgColor,
    uFiberWidth: optNum(options, 'fiberWidth', 0.72),
    uHeal: persistent ? 0.0 : optNum(options, 'heal', 0.45),
    uRadius: optNum(options, 'radius', optNum(options, 'tearRadius', 0.18)),
    uEdgeRoughness: optNum(options, 'edgeRoughness', 0.78),
    uShadowStrength: optNum(options, 'shadowStrength', 1.15),
    uDepthScale: optNum(options, 'depthScale', 0.02),
    uInitialTear: initialTear,
    uRequirePress: resolveTriggerPress(options),
    uFit: resolveFitValue(options.fit),
    uPosition: resolvePositionVec(options.position),
    uVideoLayout: resolveVideoLayoutNum(options.videoLayout),
    uAtlasGutterPx: Math.max(0, optNum(options, 'atlasGutter', 0)),
    uLumaReveal: optBool(options, 'lumaReveal', false) ? 1.0 : 0.0,
    uEdgeRefraction: Math.max(0, Math.min(0.08, optNum(options, 'edgeRefraction', defaultRefraction))),
  };
}

function buildQuadOptions(
  options: FXOptions,
  el?: HTMLElement,
  fallbackElements?: HTMLElement[],
  initialLayerVisibility?: [boolean, boolean]
): WebGLQuadOptions {
  const textures = resolveTextures(options, el);
  const hasVid = isMediaSourceVideo(textures.uBaseTex) || isMediaSourceVideo(textures.uRevealTex);
  return {
    fragmentShader: FRACTURE_DISPLAY,
    feedbackShader: FRACTURE_FEEDBACK,
    feedbackFloat: true,
    feedbackScale: 0.5,
    deferGpu: options.eager ? false : (options.defer !== false),
    progressive: options.progressive ?? true,
    readyTexture: 'uBaseTex',
    fallbackElements,
    speed: typeof options.speed === 'number' ? options.speed : 1.0,
    quality: (options.quality as 'low' | 'medium' | 'high') ?? 'medium',
    colors: resolveEffectColors(options, ['#f2efe7', '#d8d4cb', '#090b10']),
    uniforms: {
      ...resolveUniforms(options, hasVid),
      uReset: 0,
      uRevealAll: 0,
      uSeedPeek: 0,
      uSuppressStamp: 0,
    },
    textures,
    videoCoverageGating: true,
    initialLayerVisibility,
    videoSync: true,
    idleWhenStatic: true,
    theme: options.theme,
    lightColors: options.lightColors,
    darkColors: options.darkColors,
    scrollColors: options.scrollColors,
    trackScroll: options.trackScroll ?? false,
    layer: options.layer,
    preserveBg: options.preserveBg,
    adaptToSurface: options.adaptToSurface,
    overlayOpacity: options.overlayOpacity,
    interactive: options.interactive !== false,
    dynamicResolution: options.dynamicResolution ?? false,
    offscreen: hasVid ? false : (options.offscreen ?? false),
    minDpr: options.minDpr,
    maxDpr: options.maxDpr,
    pauseWhenHidden: options.pauseWhenHidden,
    feedbackMaxDim:
      typeof options.feedbackMaxDim === 'number' ? options.feedbackMaxDim : undefined,
    respectReducedMotion: options.respectReducedMotion,
  };
}

const INTERACTIVE_OVERLAY_SEL =
  'a, button, input, textarea, select, [data-fx-reset], [data-fx-reveal]';

export const fractureSurfaceRevealEffect: FXPlugin = {
  name: 'fracture-surface-reveal',
  mount(el, options) {
    const hints = discoverElementTextureHints(el);
    // Keep any SSR base <img> visible until uBaseTexReady === 1.0 & first WebGL frame renders;
    // keep any hidden reveal <img> unobtrusive underneath so only the base LCP image paints on clock 0.
    const savedRevealOp = new Map<HTMLElement, string>();
    for (let i = 0; i < hints.revealImgs.length; i++) {
      const rImg = hints.revealImgs[i];
      savedRevealOp.set(rImg, rImg.style.opacity);
      rImg.style.opacity = '0';
      rImg.style.pointerEvents = 'none';
    }
    for (const vid of [hints.primaryVideo, hints.revealVideo]) {
      if (vid) {
        savedRevealOp.set(vid, vid.style.opacity);
        vid.style.opacity = '0';
        vid.style.pointerEvents = 'none';
      }
    }

    const initialTearVal = Math.max(0, Math.min(1, optNum(options, 'initialTear', 0)));
    const coverageGrid = createCoverageGrid();
    if (initialTearVal > 0.01) {
      coverageGrid.stampCircle(0.74, 0.36, initialTearVal * 0.24 + 0.06, (el.clientWidth || 16) / Math.max(el.clientHeight || 9, 1), 1.0);
    }
    let isPointerTearing = false;
    let prevTearUv: [number, number] | null = null;
    let cachedTearRect: DOMRect | null = null;
    let lastTearAt = 0;

    const quad = new WebGLQuad(el, {
      ...buildQuadOptions(options, el, hints.fallbackImgs, coverageGrid.getVisibility(false)),
      vertexShader: DEFAULT_VERTEX_SHADER,
    });
    el.classList.add('fxp-gl-active');
    const prevTouchAction = el.style.touchAction;
    if (!prevTouchAction) {
      el.style.touchAction = 'pan-y';
    }

    let currentOptions: FXOptions = { ...options };
    let resetPending = false;
    let revealPending = false;
    let isRevealedAll = false;
    let seedPeekPending = initialTearVal > 0.01;
    let suppressStamp = false;
    let appliedSuppressUniform = false;
    let resetSuppressUntil = 0;
    let resetCooldownTimer = 0;
    let lastResetAt = 0;
    let lastTapTime = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    let wakeFn: (() => void) | null = null;

    const isDoubleClickResetEnabled = () => {
      if (currentOptions.doubleClickReset !== undefined) {
        return optBool(currentOptions, 'doubleClickReset', true);
      }
      return optBool(currentOptions, 'resetOnDoubleClick', true);
    };

    const syncSuppressUniform = (now = performance.now()) => {
      const next = suppressStamp || now < resetSuppressUntil;
      if (next !== appliedSuppressUniform) {
        appliedSuppressUniform = next;
        quad.setUniform('uSuppressStamp', next ? 1 : 0);
      }
    };

    const syncCoverageGate = () => {
      const [layerA, layerB] = isRevealedAll
        ? [false, true]
        : coverageGrid.getVisibility(isPointerTearing);
      quad.setLayerVisibility(layerA, layerB);
    };

    const stampTearAtClient = (clientX: number, clientY: number, isMove: boolean) => {
      const rect = cachedTearRect || el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const ny = Math.max(0, Math.min(1, 1 - (clientY - rect.top) / rect.height));
      const aspect = rect.width / Math.max(rect.height, 1);
      const rad = Math.max(0.07, optNum(currentOptions, 'radius', optNum(currentOptions, 'tearRadius', 0.18)));
      if (isMove && prevTearUv) {
        coverageGrid.stampSegment(prevTearUv[0], prevTearUv[1], nx, ny, rad, aspect, 1.0);
      } else {
        coverageGrid.stampCircle(nx, ny, rad, aspect, 1.0);
      }
      prevTearUv = [nx, ny];
      lastTearAt = performance.now();
      syncCoverageGate();
      quad.setPhysicsActive(true);
      wakeFn?.();
    };

    const syncButtons = () => {
      const revealBtns = el.querySelectorAll<HTMLElement>('[data-fx-reveal]');
      for (let i = 0; i < revealBtns.length; i++) {
        revealBtns[i].setAttribute('aria-pressed', isRevealedAll ? 'true' : 'false');
        revealBtns[i].classList.toggle('is-active', isRevealedAll);
      }
      el.setAttribute('data-fx-revealed', isRevealedAll ? 'true' : 'false');
    };

    const triggerReset = () => {
      const now = performance.now();
      lastResetAt = now;
      lastTapTime = 0;
      isPointerTearing = false;
      isRevealedAll = false;
      revealPending = false;
      resetPending = true;
      resetSuppressUntil = now + 380;
      if (resetCooldownTimer) {
        window.clearTimeout(resetCooldownTimer);
        resetCooldownTimer = 0;
      }
      resetCooldownTimer = window.setTimeout(() => {
        resetCooldownTimer = 0;
        syncSuppressUniform(performance.now());
        if (!isPointerTearing && !resetPending && !revealPending && !seedPeekPending) {
          const persistent = optBool(currentOptions, 'persistent', false);
          const healRate = persistent ? 0.0 : optNum(currentOptions, 'heal', 0.45);
          const healingActive = healRate > 0.001 && coverageGrid.getCounts().nonZero > 0;
          if (!healingActive) {
            quad.setPhysicsActive(false);
          }
        }
      }, 400);

      syncSuppressUniform(now);
      quad.clearFeedback(false);
      const peek = Math.max(0, Math.min(1, optNum(currentOptions, 'initialTear', 0)));
      seedPeekPending = peek > 0.01;
      coverageGrid.clear();
      prevTearUv = null;
      if (peek > 0.01) {
        coverageGrid.stampCircle(0.74, 0.36, peek * 0.24 + 0.06, (el.clientWidth || 16) / Math.max(el.clientHeight || 9, 1), 1.0);
      }
      el.removeAttribute('data-fx-torn');
      syncCoverageGate();
      syncButtons();
      quad.setPhysicsActive(true);
      el.dispatchEvent(new CustomEvent('fluxfx:reset', { bubbles: true }));
      wakeFn?.();
    };

    const triggerRevealToggle = () => {
      if (isRevealedAll) {
        triggerReset();
        return;
      }
      isRevealedAll = true;
      resetPending = false;
      revealPending = true;
      coverageGrid.fillAll();
      el.setAttribute('data-fx-torn', 'true');
      syncCoverageGate();
      syncButtons();
      quad.setPhysicsActive(true);
      el.dispatchEvent(new CustomEvent('fluxfx:reveal', { bubbles: true }));
      wakeFn?.();
    };

    const onDblClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest(INTERACTIVE_OVERLAY_SEL)) return;
      if (!isDoubleClickResetEnabled()) return;
      if (performance.now() - lastResetAt < 350) return;
      triggerReset();
    };

    const onClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (t.closest('[data-fx-reset]')) {
        e.preventDefault();
        triggerReset();
        return;
      }
      if (t.closest('[data-fx-reveal]')) {
        e.preventDefault();
        triggerRevealToggle();
      }
    };

    const updateSuppress = (target: EventTarget | null) => {
      const node = target instanceof HTMLElement ? target : null;
      const overUi = Boolean(node && node.closest(INTERACTIVE_OVERLAY_SEL));
      if (overUi !== suppressStamp) {
        suppressStamp = overUi;
      }
      syncSuppressUniform();
    };

    const onPointerOver = (e: PointerEvent) => updateSuppress(e.target);
    const onPointerDown = (e: PointerEvent) => {
      updateSuppress(e.target);
      if (suppressStamp) return;

      const now = performance.now();
      // Reliable fallback double-tap detector so drag/touch/pointer-capture never swallows double-click reset
      if (
        isDoubleClickResetEnabled() &&
        lastTapTime > 0 &&
        now - lastTapTime < 320 &&
        Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 12
      ) {
        lastTapTime = 0;
        triggerReset();
        return;
      }
      lastTapTime = now;
      lastTapX = e.clientX;
      lastTapY = e.clientY;

      if (now < resetSuppressUntil) return;

      isPointerTearing = true;
      cachedTearRect = el.getBoundingClientRect();
      if (!el.hasAttribute('data-fx-torn')) {
        el.setAttribute('data-fx-torn', 'true');
      }
      stampTearAtClient(e.clientX, e.clientY, false);
    };
    const onPointerMove = (e: PointerEvent) => {
      updateSuppress(e.target);
      if (suppressStamp) return;
      if (performance.now() < resetSuppressUntil) return;
      const reqPress = resolveTriggerPress(currentOptions) > 0.5;
      if (!reqPress || isPointerTearing) {
        if (!el.hasAttribute('data-fx-torn')) {
          el.setAttribute('data-fx-torn', 'true');
        }
        stampTearAtClient(e.clientX, e.clientY, true);
      }
    };
    const onPointerUp = () => {
      isPointerTearing = false;
      prevTearUv = null;
      cachedTearRect = null;
      syncCoverageGate();
    };
    const onPointerLeave = () => {
      isPointerTearing = false;
      prevTearUv = null;
      cachedTearRect = null;
      if (suppressStamp) {
        suppressStamp = false;
        syncSuppressUniform();
      }
      syncCoverageGate();
    };

    el.addEventListener('dblclick', onDblClick);
    el.addEventListener('click', onClick);
    el.addEventListener('pointerover', onPointerOver, { passive: true });
    el.addEventListener('pointerdown', onPointerDown, { passive: true });
    el.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerUp, { passive: true });
    el.addEventListener('pointerleave', onPointerLeave, { passive: true });
    syncButtons();

    return {
      isWebGL: true,
      reset() {
        triggerReset();
      },
      getVideoStats() {
        return quad.getVideoStats();
      },
      update(time, delta) {
        const now = performance.now();
        syncSuppressUniform(now);

        if (revealPending) {
          quad.setUniform('uRevealAll', 1);
          quad.renderOnce(time, delta);
          quad.setUniform('uRevealAll', 0);
          revealPending = false;
          quad.setPhysicsActive(false);
          syncCoverageGate();
          return;
        }
        if (resetPending) {
          quad.clearFeedback(false);
          quad.setUniform('uReset', 1);
          quad.setUniform('uSeedPeek', seedPeekPending ? 1 : 0);
          quad.renderOnce(time, delta);
          quad.setUniform('uReset', 0);
          quad.setUniform('uSeedPeek', 0);
          resetPending = false;
          seedPeekPending = false;
          quad.setPhysicsActive(false);
          syncCoverageGate();
          return;
        }
        if (seedPeekPending) {
          quad.setUniform('uSeedPeek', 1);
          quad.renderOnce(time, delta);
          quad.setUniform('uSeedPeek', 0);
          seedPeekPending = false;
          quad.setPhysicsActive(false);
          syncCoverageGate();
          return;
        }

        const dt = Math.min(Math.max(delta, 0.001), 0.05);
        const persistent = optBool(currentOptions, 'persistent', false);
        const healRate = persistent ? 0.0 : optNum(currentOptions, 'heal', 0.45);
        let gridHasActive = coverageGrid.getCounts().nonZero > 0;
        if (healRate > 0.001 && !isRevealedAll && gridHasActive) {
          gridHasActive = coverageGrid.decay(dt, healRate * 0.65);
        }
        const healingActive = healRate > 0.001 && gridHasActive;
        const tearRecent = now - lastTearAt < 400;
        const cooldownActive = now < resetSuppressUntil;
        quad.setPhysicsActive(isPointerTearing || healingActive || tearRecent || cooldownActive);
        syncCoverageGate();

        quad.render(time, delta);
      },
      setOptions(next) {
        const prevPeek = Math.max(0, Math.min(1, optNum(currentOptions, 'initialTear', 0)));
        currentOptions = { ...currentOptions, ...next };
        const nextPeek = Math.max(0, Math.min(1, optNum(currentOptions, 'initialTear', 0)));
        quad.updateOptions({
          ...buildQuadOptions(currentOptions, el, hints.fallbackImgs),
          vertexShader: DEFAULT_VERTEX_SHADER,
        });
        if (nextPeek !== prevPeek && nextPeek > 0.01) {
          seedPeekPending = true;
          coverageGrid.stampCircle(0.74, 0.36, nextPeek * 0.24 + 0.06, (el.clientWidth || 16) / Math.max(el.clientHeight || 9, 1), 1.0);
          syncCoverageGate();
          wakeFn?.();
        }
      },
      isIdle() {
        return (
          !resetPending &&
          !revealPending &&
          !seedPeekPending &&
          performance.now() >= resetSuppressUntil &&
          quad.isIdle
        );
      },
      onWake(cb) {
        wakeFn = cb;
        quad.onWake(cb);
      },
      pause() {
        quad.pause();
      },
      resume() {
        quad.resume();
      },
      destroy() {
        if (resetCooldownTimer) {
          window.clearTimeout(resetCooldownTimer);
          resetCooldownTimer = 0;
        }
        el.classList.remove('fxp-gl-active');
        el.removeAttribute('data-fx-torn');
        el.removeAttribute('data-fx-revealed');
        if (!prevTouchAction) el.style.touchAction = '';
        el.removeEventListener('dblclick', onDblClick);
        el.removeEventListener('click', onClick);
        el.removeEventListener('pointerover', onPointerOver);
        el.removeEventListener('pointerdown', onPointerDown);
        el.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
        el.removeEventListener('pointerleave', onPointerLeave);
        savedRevealOp.forEach((op, img) => {
          img.style.opacity = op;
          img.style.pointerEvents = '';
        });
        savedRevealOp.clear();
        quad.destroy();
      },
    };
  },
};
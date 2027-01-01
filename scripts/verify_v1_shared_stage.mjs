#!/usr/bin/env node
/**
 * FluxFX v1.0 Milestone 3 — Headless Chrome Shared WebGL2 Scissor Stage & Unified Budget QA
 *
 * Verifies:
 *   1A. 16 simultaneous WebGL2 shader cards (aurora, liquid-metal, prism-3d, starfield-warp,
 *       custom shaders) in EXACT 1 WebGL2 context, frustum culling skips offscreen cards,
 *       scroll updates visible/culled sets, and scrolling past all cards auto-sleeps (activeLoops === 0).
 *   1B. Mixed-slot preserveDrawingBuffer:false guardrail: a continuous:false slot stays visibly
 *       painted (verified via real CDP screenshot pixel readback) while a neighboring continuous:true
 *       slot animates across frames, with uBorderRadius SDF clipping & non-isolated child text stacking.
 *   1C. Automatic fallback threshold without sharedStage:true: capping setMaxWebGLContexts(3)
 *       and mounting 6 single-pass effects routes overflow onto SharedWebGLStage with 0 evictions.
 *   2.  Unified "Animate Anything": single fx.scroll() driving fx.dom + fx.video + fx.shader
 *       (targeting a continuous:false SharedWebGLStage slot) simultaneously with 0 forced reflows
 *       in WRITE phase, activeLoops > 0 during motion, activeLoops === 0 after settle, and
 *       real rendered pixel shift.
 *   3.  frosted-hand unified WebGL context budget telemetry, live eviction -> 2D Canvas fallback
 *       with live canvas reference resize check, and capped mount -> 2D fallback (never blank).
 *   4.  webglcontextlost / webglcontextrestored recovery on SharedWebGLStage & full teardown
 *       returning activeLoops === 0, activeContexts === 0, and removing shared canvas from DOM.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const LOCAL_BUNDLE = path.join(ROOT, 'dist', 'fluxfx.min.js');
const DEFAULT_SAMPLE_MP4 =
    '/Users/bcitdeveloper/.gemini/antigravity/brain/a3109ac7-4ea7-4e3f-86f2-43b0b710c055/.user_uploaded/media_1798136810750_09df93d0.mp4';
const CHROME_BIN =
    process.env.CHROME_BIN ||
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

if (!fs.existsSync(LOCAL_BUNDLE)) {
    throw new Error(`Missing built bundle: ${LOCAL_BUNDLE}. Run "npm run build" first.`);
}

const bundleCode = fs.readFileSync(LOCAL_BUNDLE, 'utf8');
const mp4Buf = fs.existsSync(DEFAULT_SAMPLE_MP4) ? fs.readFileSync(DEFAULT_SAMPLE_MP4) : null;

// Minimal lossless PNG decoder (supports 8-bit RGB/RGBA non-interlaced Chrome screenshots)
function decodePng(buf) {
    if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('Invalid PNG signature');
    let off = 8;
    let width = 0;
    let height = 0;
    let colorType = 6;
    const idats = [];
    while (off < buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.toString('ascii', off + 4, off + 8);
        const data = buf.subarray(off + 8, off + 8 + len);
        if (type === 'IHDR') {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            colorType = data[9];
        } else if (type === 'IDAT') {
            idats.push(data);
        } else if (type === 'IEND') {
            break;
        }
        off += 12 + len;
    }
    const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
    const raw = zlib.inflateSync(Buffer.concat(idats));
    const stride = width * bpp;
    const out = new Uint8Array(width * height * 4);
    const prevRow = new Uint8Array(stride);
    const curRow = new Uint8Array(stride);

    let rOff = 0;
    for (let y = 0; y < height; y++) {
        const filter = raw[rOff++];
        for (let x = 0; x < stride; x++) {
            const val = raw[rOff++];
            const a = x >= bpp ? curRow[x - bpp] : 0;
            const b = prevRow[x];
            const c = x >= bpp ? prevRow[x - bpp] : 0;
            let recon = val;
            if (filter === 1) recon = (val + a) & 0xff;
            else if (filter === 2) recon = (val + b) & 0xff;
            else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff;
            else if (filter === 4) {
                const p = a + b - c;
                const pa = Math.abs(p - a);
                const pb = Math.abs(p - b);
                const pc = Math.abs(p - c);
                const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
                recon = (val + pr) & 0xff;
            }
            curRow[x] = recon;
        }
        for (let x = 0; x < width; x++) {
            const di = (y * width + x) * 4;
            const si = x * bpp;
            out[di] = curRow[si];
            out[di + 1] = curRow[si + 1];
            out[di + 2] = curRow[si + 2];
            out[di + 3] = bpp === 4 ? curRow[si + 3] : 255;
        }
        prevRow.set(curRow);
    }
    return { width, height, data: out };
}

function samplePngPixel(png, cssX, cssY, dpr = 1) {
    const px = Math.min(png.width - 1, Math.max(0, Math.round(cssX * dpr)));
    const py = Math.min(png.height - 1, Math.max(0, Math.round(cssY * dpr)));
    const i = (py * png.width + px) * 4;
    return [png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3]];
}

function serveRange(req, res, buf, contentType) {
    const total = buf.length;
    const range = req.headers.range;
    if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
            const start = parseInt(m[1], 10);
            const end = m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
            res.writeHead(206, {
                'Content-Type': contentType,
                'Content-Range': `bytes ${start}-${end}/${total}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': String(end - start + 1),
            });
            res.end(buf.subarray(start, end + 1));
            return;
        }
    }
    res.writeHead(200, {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(total),
    });
    res.end(buf);
}

const qaHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>FluxFX v1.0 Milestone 3 Shared Stage QA</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { background: #0a0c10; color: #f4f4f6; font-family: system-ui, sans-serif; min-height: 100%; }
    #app { width: 100%; }
    .grid-16 {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 20px;
      padding: 20px;
    }
    .shader-card {
      position: relative;
      height: 360px;
      border-radius: 14px;
      overflow: hidden;
      padding: 16px;
    }
    .card-label { font-weight: 700; font-size: 16px; color: #fff; }
    .blank-spacer { height: 2200px; }
    .mixed-row {
      display: flex;
      gap: 24px;
      padding: 24px;
    }
    .mixed-card {
      position: relative;
      width: 320px;
      height: 240px;
      border-radius: 28px;
      padding: 18px;
    }
    .hero-section {
      position: relative;
      height: 2400px;
      padding-top: 40px;
    }
    .hero-sticky {
      position: sticky;
      top: 24px;
      display: grid;
      grid-template-columns: 360px 360px;
      gap: 24px;
      padding: 24px;
    }
    #hero-title {
      position: relative;
      z-index: 5;
      font-size: 28px;
      margin-bottom: 12px;
      grid-column: 1 / -1;
    }
    .video-box {
      position: relative;
      width: 360px;
      height: 220px;
      overflow: hidden;
      background: #141820;
    }
    .video-box video { width: 100%; height: 100%; object-fit: cover; display: block; }
    #hero-shader {
      position: relative;
      width: 360px;
      height: 220px;
      border-radius: 12px;
    }
    .hand-box {
      position: relative;
      width: 340px;
      height: 260px;
      margin: 24px;
      background: #f5f5f5;
      color: #111;
      overflow: hidden;
    }
  </style>
  <script>
    // Spy on shared-stage WebGL2 context creation so Test 4 can trigger genuine WEBGL_lose_context
    window.__STAGE_GL_CONTEXTS__ = [];
    const _origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type, attrs) {
      const ctx = _origGetContext.call(this, type, attrs);
      if (type === 'webgl2' && ctx && this.classList && this.classList.contains('fx-shared-webgl-stage')) {
        window.__STAGE_GL_CONTEXTS__.push(ctx);
      }
      return ctx;
    };
  </script>
</head>
<body>
  <div id="app"></div>
  <script src="/fluxfx.min.js"></script>
  <script>
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const nextFrames = async (n = 3) => {
      for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r));
    };

    const CUSTOM_SOLID_STATIC_FRAG = \`#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform vec2 uResolution;
uniform float uBorderRadius;
uniform vec3 uSolidColor;

void main() {
  vec2 halfSize = uResolution * 0.5;
  vec2 p = (vUv - 0.5) * uResolution;
  float r = min(uBorderRadius, min(halfSize.x, halfSize.y));
  vec2 q = abs(p) - (halfSize - vec2(r));
  float dist = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  float mask = 1.0 - smoothstep(-1.0, 1.0, dist);
  if (mask <= 0.001) discard;
  fragColor = vec4(uSolidColor * mask, mask);
}\`;

    const CUSTOM_ANIM_FRAG = \`#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float uTime;
void main() {
  float r = 0.25 + 0.25 * sin(uTime * 5.0);
  fragColor = vec4(r, 0.15, 0.92, 1.0);
}\`;

    const SCROLL_SIGNAL_FRAG = \`#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float uProgress;
uniform float uGlow;
void main() {
  fragColor = vec4(clamp(uProgress, 0.0, 1.0), clamp(uGlow * 0.6, 0.0, 1.0), 0.25, 1.0);
}\`;

    window.__QA__ = {
      reset() {
        FluxFX.destroyAll();
        FluxFX.fx.stage.destroy();
        FluxFX.setMaxWebGLContexts(8);
        document.getElementById('app').innerHTML = '';
        window.scrollTo(0, 0);
      },

      async runTest1A() {
        this.reset();
        const app = document.getElementById('app');
        const grid = document.createElement('div');
        grid.className = 'grid-16';
        app.appendChild(grid);
        const spacer = document.createElement('div');
        spacer.className = 'blank-spacer';
        app.appendChild(spacer);

        const builtIns = ['aurora', 'liquid-metal', 'prism-3d', 'starfield-warp'];
        const customSlots = [];
        for (let i = 0; i < 16; i++) {
          const card = document.createElement('div');
          card.className = 'shader-card';
          card.id = 'card-' + i;
          card.innerHTML = '<span class="card-label">Card #' + i + '</span>';
          grid.appendChild(card);

          if (i < 12) {
            const fxName = builtIns[i % builtIns.length];
            if (i < 4) {
              card.setAttribute('data-fx', fxName);
              card.setAttribute('data-fx-shared-stage', 'true');
              card.setAttribute('data-fx-defer', 'false');
            } else {
              FluxFX.apply(card, fxName, { sharedStage: true, defer: false });
            }
          } else {
            customSlots.push(
              FluxFX.fx.stage.mount(card, {
                fragmentShader: CUSTOM_ANIM_FRAG,
                continuous: true,
              })
            );
          }
        }
        FluxFX.scan(grid);
        await wait(320);

        const topStats = FluxFX.getStats();
        const topStage = FluxFX.fx.stage.getStats();

        window.scrollTo(0, 1400);
        await wait(280);
        const midStage = FluxFX.fx.stage.getStats();
        const midStats = FluxFX.getStats();

        // Scroll completely below all 16 cards so every slot is culled
        window.scrollTo(0, 3800);
        await wait(300);
        const offStage = FluxFX.fx.stage.getStats();
        const offStats = FluxFX.getStats();

        customSlots.forEach((s) => s.destroy());
        this.reset();
        await wait(80);
        const afterResetStats = FluxFX.getStats();

        return {
          topActiveContexts: topStats.activeContexts,
          topSuspended: topStats.suspendedContexts,
          topTotalSlots: topStage.totalSlots,
          topVisible: topStage.visibleSlots,
          topCulled: topStage.culledSlots,
          topDrawCallsLast: topStage.drawnCallsLastFrame,
          topTotalDrawCalls: topStage.totalDrawCalls,
          midVisible: midStage.visibleSlots,
          midDrawCallsLast: midStage.drawnCallsLastFrame,
          midTotalDrawCalls: midStage.totalDrawCalls,
          midActiveContexts: midStats.activeContexts,
          offVisible: offStage.visibleSlots,
          offCulled: offStage.culledSlots,
          offActiveLoops: offStats.activeLoops,
          afterResetContexts: afterResetStats.activeContexts,
          afterResetLoops: afterResetStats.activeLoops,
        };
      },

      async setupTest1BMixed() {
        this.reset();
        const app = document.getElementById('app');
        const row = document.createElement('div');
        row.className = 'mixed-row';
        row.innerHTML =
          '<div id="mixed-static" class="mixed-card"><span class="card-label">STATIC SLOT</span></div>' +
          '<div id="mixed-anim" class="mixed-card"><span class="card-label">ANIM SLOT</span></div>';
        app.appendChild(row);

        const elStatic = document.getElementById('mixed-static');
        const elAnim = document.getElementById('mixed-anim');

        const sStatic = FluxFX.fx.stage.mount(elStatic, {
          fragmentShader: CUSTOM_SOLID_STATIC_FRAG,
          continuous: false,
          uniforms: { uSolidColor: [0.0, 1.0, 0.25] },
        });
        const sAnim = FluxFX.fx.stage.mount(elAnim, {
          fragmentShader: CUSTOM_ANIM_FRAG,
          continuous: true,
        });

        // Let the neighboring continuous:true slot animate across ~22 frames!
        await wait(380);
        const rStatic = elStatic.getBoundingClientRect();
        const rAnim = elAnim.getBoundingClientRect();
        const stageStats = FluxFX.fx.stage.getStats();
        const engineStats = FluxFX.getStats();
        const staticIsolation = getComputedStyle(elStatic).isolation;
        const childZ = getComputedStyle(elStatic.querySelector('.card-label')).zIndex;

        window.__MIXED_SLOTS__ = [sStatic, sAnim];
        return {
          dpr: window.devicePixelRatio || 1,
          activeContexts: engineStats.activeContexts,
          totalDrawCalls: stageStats.totalDrawCalls,
          drawnCallsLastFrame: stageStats.drawnCallsLastFrame,
          staticIsolation,
          childZ,
          staticCenter: [rStatic.left + rStatic.width * 0.5, rStatic.top + rStatic.height * 0.5],
          staticCorner: [rStatic.left + 3, rStatic.top + 3],
          animCenter: [rAnim.left + rAnim.width * 0.5, rAnim.top + rAnim.height * 0.5],
        };
      },

      async runTest1CAutoFallback() {
        this.reset();
        FluxFX.setMaxWebGLContexts(3);
        const app = document.getElementById('app');
        const grid = document.createElement('div');
        grid.className = 'grid-16';
        app.appendChild(grid);

        const names = ['aurora', 'liquid-metal', 'prism-3d', 'starfield-warp', 'aurora', 'liquid-metal'];
        for (let i = 0; i < names.length; i++) {
          const card = document.createElement('div');
          card.className = 'shader-card';
          card.style.height = '180px';
          grid.appendChild(card);
          // Explicitly omit sharedStage to exercise automatic fallback threshold
          FluxFX.apply(card, names[i], { defer: false });
        }
        await wait(360);
        const stats = FluxFX.getStats();
        const stageStats = FluxFX.fx.stage.getStats();
        return {
          maxWebGLContexts: stats.maxWebGLContexts,
          activeContexts: stats.activeContexts,
          suspendedContexts: stats.suspendedContexts,
          stageTotalSlots: stageStats.totalSlots,
          stageActive: stageStats.active,
        };
      },

      async setupTest2Unified() {
        this.reset();
        const app = document.getElementById('app');
        const sec = document.createElement('section');
        sec.id = 'hero-section';
        sec.className = 'hero-section';
        sec.innerHTML =
          '<div class="hero-sticky">' +
            '<h1 id="hero-title">FluxFX v1.0 Animate Anything</h1>' +
            '<div class="video-box"><video id="hero-video" muted playsinline preload="auto"></video></div>' +
            '<div id="hero-shader"></div>' +
          '</div>';
        app.appendChild(sec);

        const vid = document.getElementById('hero-video');
        vid.src = ${Boolean(mp4Buf)} ? '/clip.mp4' : '';
        if (!vid.src) {
          // Synthetic tiny WebM fallback if sample MP4 absent
          const c = document.createElement('canvas');
          c.width = 320; c.height = 180;
          const ctx = c.getContext('2d');
          const stream = c.captureStream(30);
          const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : 'video/webm';
          const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 400000 });
          const chunks = [];
          rec.ondataavailable = (e) => e.data?.size && chunks.push(e.data);
          const done = new Promise((r) => (rec.onstop = () => r(new Blob(chunks, { type: mime }))));
          rec.start();
          for (let f = 0; f < 45; f++) {
            ctx.fillStyle = 'rgb(' + Math.round((f / 45) * 255) + ',40,180)';
            ctx.fillRect(0, 0, 320, 180);
            await wait(16);
          }
          rec.stop();
          vid.src = URL.createObjectURL(await done);
        }
        await new Promise((res) => {
          if (vid.readyState >= 2) return res();
          vid.addEventListener('loadeddata', () => res(), { once: true });
          setTimeout(res, 2500);
        });

        const shaderEl = document.getElementById('hero-shader');
        const slot = FluxFX.fx.stage.mount(shaderEl, {
          fragmentShader: SCROLL_SIGNAL_FRAG,
          continuous: false,
          uniforms: { uProgress: 0, uGlow: 0.2 },
        });
        await wait(150);

        const scrollSig = FluxFX.fx.scroll('#hero-section', { smooth: true });
        const domBind = FluxFX.fx.dom('#hero-title', { y: [0, -80], opacity: [1, 0.35] });
        const videoBind = FluxFX.fx.video('#hero-video', { fps: 30, renderMode: 'auto' });
        const shaderBind = FluxFX.fx.shader('#hero-shader', {
          uProgress: [0, 1],
          uGlow: [0.2, 1.0],
        });

        // Instrument forced synchronous layout reads after DOM style writes within the SAME rAF frame
        let frameHadDomWrite = false;
        let forcedReflowsInWritePhase = 0;
        let domWriteCount = 0;
        let measuringReflows = true;

        const origBcr = Element.prototype.getBoundingClientRect;
        const origDomApply = domBind.apply;
        domBind.apply = function(p, v) {
          if (measuringReflows) {
            frameHadDomWrite = true;
            domWriteCount++;
          }
          return origDomApply.call(this, p, v);
        };

        const binding = FluxFX.fx.bind(scrollSig, [domBind, videoBind, shaderBind]);

        // Reset flag at the start of every rAF frame (before FluxFX Ticker's WRITE callbacks)
        let stopRafReset = false;
        const resetLoop = () => {
          frameHadDomWrite = false;
          if (!stopRafReset) requestAnimationFrame(resetLoop);
        };
        requestAnimationFrame(resetLoop);

        Element.prototype.getBoundingClientRect = function() {
          if (measuringReflows && frameHadDomWrite) {
            forcedReflowsInWritePhase++;
          }
          return origBcr.call(this);
        };

        let peakActiveLoops = 0;
        for (let y = 120; y <= 1080; y += 120) {
          window.scrollTo(0, y);
          await wait(55);
          peakActiveLoops = Math.max(peakActiveLoops, FluxFX.getStats().activeLoops);
        }

        // Wait for smooth scroll spring + video exact-frame settle (poll up to 2200ms)
        const settleStart = performance.now();
        while (performance.now() - settleStart < 2200) {
          await wait(120);
          if (FluxFX.getStats().activeLoops === 0) break;
        }
        const settleMs = Math.round(performance.now() - settleStart);
        measuringReflows = false;
        stopRafReset = true;
        Element.prototype.getBoundingClientRect = origBcr;
        domBind.apply = origDomApply;

        const settledStats = FluxFX.getStats();
        const stageStats = FluxFX.fx.stage.getStats();
        const titleTransform = document.getElementById('hero-title').style.transform;
        const uProgress = slot.getUniform('uProgress');
        const uGlow = slot.getUniform('uGlow');
        const vidTime = vid.currentTime;
        const shaderRect = shaderEl.getBoundingClientRect();

        window.__T2_CLEANUP__ = () => {
          binding.destroy();
          scrollSig.destroy();
          slot.destroy();
        };

        return {
          dpr: window.devicePixelRatio || 1,
          peakActiveLoops,
          settledActiveLoops: settledStats.activeLoops,
          settleMs,
          scrollIdle: scrollSig.isIdle(),
          slotIdle: slot.isIdle(),
          videoStats: videoBind.getStats(),
          domWriteCount,
          forcedReflowsInWritePhase,
          uProgress,
          uGlow,
          titleTransform,
          vidTime,
          activeContexts: settledStats.activeContexts,
          stageTotalDrawCalls: stageStats.totalDrawCalls,
          shaderCenter: [shaderRect.left + shaderRect.width * 0.5, shaderRect.top + shaderRect.height * 0.5],
        };
      },

      async runTest3FrostedHandBudget() {
        if (window.__T2_CLEANUP__) {
          window.__T2_CLEANUP__();
          window.__T2_CLEANUP__ = null;
        }
        this.reset();
        const app = document.getElementById('app');
        app.innerHTML =
          '<div id="hand-1" class="hand-box"><p>Frosted Hand 1</p></div>' +
          '<div id="stage-holder" class="mixed-card"></div>' +
          '<div id="hand-2" class="hand-box"><p>Frosted Hand 2</p></div>';

        const h1 = document.getElementById('hand-1');
        const h2 = document.getElementById('hand-2');
        const holder = document.getElementById('stage-holder');

        // 1. Mount frosted-hand #1 alone -> must be counted as 1 active WebGL2 context
        FluxFX.apply(h1, 'frosted-hand', { defer: false, showWhenIdle: true, blendMode: 'normal' });
        await wait(160);
        const soloContexts = FluxFX.getStats().activeContexts;
        const h1InitialKind = h1.__fluxFrostedHand?.rendererKind;

        // 2. Mount SharedWebGLStage slot (now 2 active contexts), then cap budget live to 1 -> live eviction to 2D
        const stageSlot = FluxFX.fx.stage.mount(holder, {
          fragmentShader: CUSTOM_ANIM_FRAG,
          continuous: true,
        });
        await wait(160);
        const bothContexts = FluxFX.getStats().activeContexts;

        FluxFX.setMaxWebGLContexts(1);
        await wait(160);
        const afterEvictContexts = FluxFX.getStats().activeContexts;
        const h1AfterEvictKind = h1.__fluxFrostedHand?.rendererKind;

        // 3. Verify live canvas reference updates cleanly on resize after eviction
        h1.style.width = '460px';
        h1.style.height = '310px';
        window.dispatchEvent(new Event('resize'));
        await wait(160);
        const h1Canvas = h1.querySelector('canvas.fx-frosted-hand-canvas');
        const h1CanvasW = h1Canvas ? h1Canvas.width : 0;
        const h1CanvasH = h1Canvas ? h1Canvas.height : 0;
        let h1NonZeroPixels = 0;
        if (h1Canvas) {
          const ctx2d = h1Canvas.getContext('2d');
          if (ctx2d) {
            const img = ctx2d.getImageData(0, 0, h1Canvas.width, h1Canvas.height).data;
            for (let i = 3; i < img.length; i += 16) {
              if (img[i] > 10) h1NonZeroPixels++;
            }
          }
        }

        // 4. Mount frosted-hand #2 while budget is STILL capped at 1 -> immediate 2D Canvas fallback, never exceeds cap
        FluxFX.apply(h2, 'frosted-hand', { defer: false, showWhenIdle: true, blendMode: 'normal' });
        await wait(160);
        const afterSecondHandContexts = FluxFX.getStats().activeContexts;
        const h2Kind = h2.__fluxFrostedHand?.rendererKind;
        const h2Canvas = h2.querySelector('canvas.fx-frosted-hand-canvas');
        let h2NonZeroPixels = 0;
        if (h2Canvas) {
          const ctx2d = h2Canvas.getContext('2d');
          if (ctx2d) {
            const img = ctx2d.getImageData(0, 0, h2Canvas.width, h2Canvas.height).data;
            for (let i = 3; i < img.length; i += 16) {
              if (img[i] > 10) h2NonZeroPixels++;
            }
          }
        }

        stageSlot.destroy();
        this.reset();
        await wait(80);
        const finalContexts = FluxFX.getStats().activeContexts;

        return {
          soloContexts,
          h1InitialKind,
          bothContexts,
          afterEvictContexts,
          h1AfterEvictKind,
          h1CanvasW,
          h1CanvasH,
          h1NonZeroPixels,
          afterSecondHandContexts,
          h2Kind,
          h2NonZeroPixels,
          finalContexts,
        };
      },

      async runTest4ContextLossAndTeardown() {
        this.reset();
        window.__STAGE_GL_CONTEXTS__ = [];
        const app = document.getElementById('app');
        app.innerHTML =
          '<div id="loss-a" class="mixed-card"></div>' +
          '<div id="loss-b" class="mixed-card"></div>';

        const sA = FluxFX.fx.stage.mount('#loss-a', {
          fragmentShader: CUSTOM_ANIM_FRAG,
          continuous: true,
        });
        const sB = FluxFX.fx.stage.mount('#loss-b', {
          fragmentShader: CUSTOM_SOLID_STATIC_FRAG,
          continuous: false,
          uniforms: { uSolidColor: [0.1, 0.8, 1.0] },
        });
        await wait(220);

        const beforeDraws = FluxFX.fx.stage.getStats().totalDrawCalls;
        const gl = window.__STAGE_GL_CONTEXTS__[window.__STAGE_GL_CONTEXTS__.length - 1];
        const ext = gl ? gl.getExtension('WEBGL_lose_context') : null;
        let lostFlag = false;
        let lostLoops = -1;
        let restoredFlag = false;
        let restoredActive = false;
        let afterDraws = beforeDraws;

        if (ext) {
          ext.loseContext();
          await wait(140);
          const lostStats = FluxFX.fx.stage.getStats();
          lostFlag = lostStats.contextLost;
          lostLoops = FluxFX.getStats().activeLoops;

          ext.restoreContext();
          await wait(260);
          const restStats = FluxFX.fx.stage.getStats();
          restoredFlag = !restStats.contextLost;
          restoredActive = restStats.active;
          afterDraws = restStats.totalDrawCalls;
        }

        // Full teardown
        sA.destroy();
        sB.destroy();
        FluxFX.destroyAll();
        await wait(120);

        const endStats = FluxFX.getStats();
        const endStage = FluxFX.fx.stage.getStats();
        const remainingCanvases = document.querySelectorAll('.fx-shared-webgl-stage').length;

        return {
          hasLoseExt: Boolean(ext),
          beforeDraws,
          lostFlag,
          lostLoops,
          restoredFlag,
          restoredActive,
          afterDraws,
          endActiveLoops: endStats.activeLoops,
          endActiveContexts: endStats.activeContexts,
          endStageActive: endStage.active,
          remainingCanvases,
        };
      },
    };
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/' || urlPath === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(qaHtml);
        return;
    }
    if (urlPath === '/fluxfx.min.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(bundleCode);
        return;
    }
    if (urlPath === '/clip.mp4' && mp4Buf) {
        serveRange(req, res, mp4Buf, 'video/mp4');
        return;
    }
    res.writeHead(404);
    res.end('Not found');
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxfx-m3-qa-'));

const chrome = spawn(
    CHROME_BIN,
    [
        '--headless=new',
        '--disable-gpu-sandbox',
        '--no-sandbox',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--autoplay-policy=no-user-gesture-required',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        '--window-size=1280,800',
        'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
);

let wsUrl = '';
const debugReady = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Chrome DevTools timeout')), 15000);
    chrome.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        const m = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
            clearTimeout(timeout);
            wsUrl = m[1];
            resolve();
        }
    });
    chrome.on('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Chrome exited early with code ${code}`));
    });
});

await debugReady;
const debugPort = new URL(wsUrl).port;
const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((r, j) => {
    ws.addEventListener('open', r, { once: true });
    ws.addEventListener('error', j, { once: true });
});

let msgId = 1;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data.toString());
    if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(`Exception: ${msg.params?.exceptionDetails?.text || 'unknown'}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        errors.push(`ConsoleError: ${(msg.params.args || []).map((a) => a.value ?? a.description).join(' ')}`);
    }
});

const cdp = (method, params = {}) =>
    new Promise((resolve, reject) => {
        const id = msgId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
    });

const evalExpr = async (expression) => {
    const res = await cdp('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
    });
    if (res.exceptionDetails) {
        throw new Error(`Eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
};

const assert = (cond, msg) => {
    if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
};

try {
    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
    });

    const loadDone = new Promise((resolve) => {
        const onMsg = (ev) => {
            const m = JSON.parse(ev.data.toString());
            if (m.method === 'Page.loadEventFired') {
                ws.removeEventListener('message', onMsg);
                resolve();
            }
        };
        ws.addEventListener('message', onMsg);
    });
    await cdp('Page.navigate', { url: `${baseUrl}/` });
    await loadDone;

    console.log('\n=== FluxFX v1.0 Milestone 3 — Headless Chrome QA ===\n');

    // TEST 1A: 16 cards in 1 context + frustum culling + offscreen sleep
    const t1a = await evalExpr('window.__QA__.runTest1A()');
    console.log('[Test 1A] 16 Cards / 1 Context & Frustum Culling:', t1a);
    assert(t1a.topActiveContexts === 1, `Expected exact 1 WebGL2 context for 16 cards, got ${t1a.topActiveContexts}`);
    assert(t1a.topSuspended === 0, `Expected 0 suspended contexts, got ${t1a.topSuspended}`);
    assert(t1a.topTotalSlots === 16, `Expected 16 slots, got ${t1a.topTotalSlots}`);
    assert(t1a.topVisible > 0 && t1a.topVisible < 16, `Expected viewport frustum culling (0 < visible < 16), got ${t1a.topVisible}`);
    assert(t1a.topCulled > 0 && t1a.topVisible + t1a.topCulled === 16, `Expected culled + visible === 16`);
    assert(t1a.topDrawCallsLast === t1a.topVisible, `Expected draw calls === visible slots (${t1a.topDrawCallsLast} vs ${t1a.topVisible})`);
    assert(t1a.midVisible > 0 && t1a.midActiveContexts === 1, `Expected mid-scroll still 1 context & visible slots`);
    assert(t1a.midTotalDrawCalls > t1a.topTotalDrawCalls, `Expected draw calls to progress on scroll`);
    assert(t1a.offVisible === 0 && t1a.offCulled === 16, `Expected all 16 cards culled offscreen, got visible=${t1a.offVisible}`);
    assert(t1a.offActiveLoops === 0, `Expected activeLoops === 0 when all cards culled offscreen, got ${t1a.offActiveLoops}`);
    assert(t1a.afterResetContexts === 0 && t1a.afterResetLoops === 0, `Expected clean reset to 0 contexts & 0 loops`);
    console.log('  ✓ Test 1A PASSED\n');

    // TEST 1B: Mixed static (continuous:false) + animated (continuous:true) preserveDrawingBuffer guardrail + uBorderRadius + stacking
    const t1b = await evalExpr('window.__QA__.setupTest1BMixed()');
    const shot1b = await cdp('Page.captureScreenshot', { format: 'png' });
    const png1b = decodePng(Buffer.from(shot1b.data, 'base64'));
    const pxStaticCenter = samplePngPixel(png1b, t1b.staticCenter[0], t1b.staticCenter[1], t1b.dpr);
    const pxStaticCorner = samplePngPixel(png1b, t1b.staticCorner[0], t1b.staticCorner[1], t1b.dpr);
    const pxAnimCenter = samplePngPixel(png1b, t1b.animCenter[0], t1b.animCenter[1], t1b.dpr);
    console.log('[Test 1B] Mixed Static + Anim Preservation & uBorderRadius:', {
        ...t1b,
        pxStaticCenter,
        pxStaticCorner,
        pxAnimCenter,
    });
    assert(t1b.activeContexts === 1, `Expected 1 shared context in mixed slot test, got ${t1b.activeContexts}`);
    assert(t1b.drawnCallsLastFrame === 2, `Expected both visible slots drawn together after gl.clear(), got ${t1b.drawnCallsLastFrame}`);
    assert(t1b.staticIsolation !== 'isolate', `Expected NO isolation:isolate on shared-stage slot container, got ${t1b.staticIsolation}`);
    assert(Number(t1b.childZ) >= 1, `Expected child label lifted above z-index:0 canvas, got zIndex=${t1b.childZ}`);
    assert(pxStaticCenter[1] > 200 && pxStaticCenter[0] < 40, `Static slot was wiped or missing green fill! RGBA=${pxStaticCenter}`);
    assert(pxStaticCorner[1] < 40, `Expected uBorderRadius SDF corner clip outside 28px radius! Corner RGBA=${pxStaticCorner}`);
    assert(pxAnimCenter[2] > 180, `Animated neighbor slot missing blue/purple fill! RGBA=${pxAnimCenter}`);
    console.log('  ✓ Test 1B PASSED\n');

    // TEST 1C: Automatic fallback threshold without sharedStage:true
    const t1c = await evalExpr('window.__QA__.runTest1CAutoFallback()');
    console.log('[Test 1C] Auto-Fallback Threshold (max=3, 6 single-pass cards):', t1c);
    assert(t1c.maxWebGLContexts === 3, `Expected maxWebGLContexts=3`);
    assert(t1c.activeContexts <= 3, `Expected activeContexts <= 3, got ${t1c.activeContexts}`);
    assert(t1c.suspendedContexts === 0, `Expected 0 suspended/evicted contexts via SharedWebGLStage fallback, got ${t1c.suspendedContexts}`);
    assert(t1c.stageActive && t1c.stageTotalSlots >= 4, `Expected >=4 overflow cards routed to SharedWebGLStage, got ${t1c.stageTotalSlots}`);
    console.log('  ✓ Test 1C PASSED\n');

    // TEST 2: Unified fx.scroll -> fx.dom + fx.video + fx.shader(SharedWebGLStage) + 0 forced reflows + settle sleep
    const t2 = await evalExpr('window.__QA__.setupTest2Unified()');
    const shot2 = await cdp('Page.captureScreenshot', { format: 'png' });
    const png2 = decodePng(Buffer.from(shot2.data, 'base64'));
    const pxHeroShader = samplePngPixel(png2, t2.shaderCenter[0], t2.shaderCenter[1], t2.dpr);
    console.log('[Test 2] Unified Animate Anything + Zero Forced Reflows:', {
        ...t2,
        pxHeroShader,
    });
    assert(t2.peakActiveLoops > 0, `Expected activeLoops > 0 during scroll motion, got ${t2.peakActiveLoops}`);
    assert(t2.forcedReflowsInWritePhase === 0, `Expected 0 forced reflows in WRITE phase, got ${t2.forcedReflowsInWritePhase}`);
    assert(typeof t2.uProgress === 'number' && t2.uProgress > 0.25, `Expected fx.shader uProgress > 0.25, got ${t2.uProgress}`);
    assert(typeof t2.uGlow === 'number' && t2.uGlow > 0.4, `Expected fx.shader uGlow > 0.4, got ${t2.uGlow}`);
    assert(t2.titleTransform && t2.titleTransform.includes('translate3d'), `Expected fx.dom transform updated, got ${t2.titleTransform}`);
    assert(t2.vidTime > 0.1, `Expected fx.video scrubbed time > 0.1s, got ${t2.vidTime}`);
    assert(t2.settledActiveLoops === 0, `Expected activeLoops === 0 after settle, got ${t2.settledActiveLoops}`);
    assert(pxHeroShader[0] > 70, `Expected settled SharedWebGLStage card to retain scrolled red channel (uProgress), got RGBA=${pxHeroShader}`);
    console.log('  ✓ Test 2 PASSED\n');

    // TEST 3: frosted-hand budget tracking + live eviction to 2D Canvas + resize check + capped mount
    const t3 = await evalExpr('window.__QA__.runTest3FrostedHandBudget()');
    console.log('[Test 3] frosted-hand Budget Accounting & 2D Fallback:', t3);
    assert(t3.soloContexts === 1, `Expected frosted-hand solo to register 1 active WebGL context, got ${t3.soloContexts}`);
    assert(t3.h1InitialKind === 'webgl2', `Expected frosted-hand initial renderer webgl2, got ${t3.h1InitialKind}`);
    assert(t3.bothContexts === 2, `Expected frosted-hand + SharedWebGLStage === 2 active contexts, got ${t3.bothContexts}`);
    assert(t3.afterEvictContexts === 1, `Expected setMaxWebGLContexts(1) to drop activeContexts to 1, got ${t3.afterEvictContexts}`);
    assert(t3.h1AfterEvictKind === 'canvas2d', `Expected live eviction to switch frosted-hand to canvas2d, got ${t3.h1AfterEvictKind}`);
    assert(t3.h1CanvasW >= 460 && t3.h1CanvasH >= 310, `Expected live canvas ref resized to >=460x310 after eviction, got ${t3.h1CanvasW}x${t3.h1CanvasH}`);
    assert(t3.h1NonZeroPixels > 50, `Expected evicted 2D fallback canvas to render visible silhouette pixels, got ${t3.h1NonZeroPixels}`);
    assert(t3.afterSecondHandContexts === 1, `Expected mounting 2nd frosted-hand under cap=1 to stay at 1 context, got ${t3.afterSecondHandContexts}`);
    assert(t3.h2Kind === 'canvas2d', `Expected capped 2nd frosted-hand to mount directly as canvas2d, got ${t3.h2Kind}`);
    assert(t3.h2NonZeroPixels > 50, `Expected capped 2nd frosted-hand 2D fallback to paint non-blank silhouette, got ${t3.h2NonZeroPixels}`);
    assert(t3.finalContexts === 0, `Expected 0 active contexts after teardown, got ${t3.finalContexts}`);
    console.log('  ✓ Test 3 PASSED\n');

    // TEST 4: Context loss recovery & full teardown
    const t4 = await evalExpr('window.__QA__.runTest4ContextLossAndTeardown()');
    console.log('[Test 4] Context Loss Recovery & Full Teardown:', t4);
    assert(t4.hasLoseExt, 'Expected WEBGL_lose_context extension on shared stage');
    assert(t4.lostFlag === true, `Expected contextLost === true after loseContext()`);
    assert(t4.lostLoops === 0, `Expected activeLoops === 0 while context is lost, got ${t4.lostLoops}`);
    assert(t4.restoredFlag === true && t4.restoredActive === true, `Expected clean recovery on restoreContext()`);
    assert(t4.afterDraws > t4.beforeDraws, `Expected stage to resume drawing after restore (${t4.beforeDraws} -> ${t4.afterDraws})`);
    assert(t4.endActiveLoops === 0, `Expected activeLoops === 0 after full teardown, got ${t4.endActiveLoops}`);
    assert(t4.endActiveContexts === 0, `Expected activeContexts === 0 after full teardown, got ${t4.endActiveContexts}`);
    assert(t4.endStageActive === false, `Expected stage.active === false after teardown`);
    assert(t4.remainingCanvases === 0, `Expected 0 shared stage canvases left in DOM, got ${t4.remainingCanvases}`);
    console.log('  ✓ Test 4 PASSED\n');

    assert(errors.length === 0, `Unexpected browser errors:\n${errors.join('\n')}`);
    console.log('ALL MILESTONE 3 SHARED-STAGE TESTS PASSED (6/6 assertions groups, 0 console errors)!\n');
} finally {
    try { ws.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
}

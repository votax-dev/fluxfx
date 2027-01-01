#!/usr/bin/env node
/**
 * FluxFX v1.0 Milestone 2 — Watertight Headless Chrome Video Engine QA
 *
 * Verifies:
 *   1. fx.video() activeLoops > 0 during scrub & === 0 after settle, mirror canvas
 *      with opacity:0.001 backing <video> (never display:none), zero-flash startup probe,
 *      and clean iOS decoder teardown on destroy().
 *   2. Single-flight coalescing under rapid bursts (0 overlapping seeks while seeking),
 *      zero reversal snap-backs (mirror canvas holds prior frame), GOP=8 keyframe turbo
 *      snapping & exact frame-midpoint settle.
 *   3. 500ms watchdog recovery & adaptive tier step-down on stalled seek + opt-in
 *      forward-only playMode (rate in [0.25, 3.0], never negative) & session fallback on play() reject.
 *   4. Isolated ESM import of @votax572002/fluxfx/core + @votax572002/fluxfx/video sharing
 *      globalThis.__FLUXFX_TICKER__ so FluxFX.getStats().activeLoops tracks fx.video accurately.
 *   5. WebGLQuad GPU-synced upload probe + seeked dirty trigger + 1.2M pixel video canvas cap +
 *      32x18 CPU coverage grid gating + top-bottom 16px gutter uniform + motionScrub byte-budget guard.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const LOCAL_BUNDLE = path.join(DIST_DIR, 'fluxfx.min.js');
const DEFAULT_SAMPLE_MP4 =
    '/Users/bcitdeveloper/.gemini/antigravity/brain/a3109ac7-4ea7-4e3f-86f2-43b0b710c055/.user_uploaded/media_1798136810750_09df93d0.mp4';
const CHROME_BIN =
    process.env.CHROME_BIN ||
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

if (!fs.existsSync(LOCAL_BUNDLE)) {
    throw new Error(`Missing built bundle: ${LOCAL_BUNDLE}. Run "npm run build" first.`);
}
if (!fs.existsSync(path.join(DIST_DIR, 'video.js'))) {
    throw new Error(`Missing dist/video.js. Run "npm run build" first.`);
}

const bundleCode = fs.readFileSync(LOCAL_BUNDLE, 'utf8');
const mp4Buf = fs.existsSync(DEFAULT_SAMPLE_MP4) ? fs.readFileSync(DEFAULT_SAMPLE_MP4) : null;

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
  <title>FluxFX v1.0 Milestone 2 Video Engine QA</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #0a0c10; color: #f4f4f6; font-family: system-ui, sans-serif; }
    .box { position: relative; width: 420px; height: 240px; margin: 12px; background: #141820; overflow: hidden; }
    .box video { width: 100%; height: 100%; object-fit: cover; object-position: 30% 70%; display: block; }
    #tall-gl { position: relative; width: 1280px; height: 1600px; background: #111; }
    #cov-brush { position: relative; width: 420px; height: 240px; margin: 12px; background: #111; }
    #cov-brush button { position: absolute; right: 8px; bottom: 8px; z-index: 5; }
    #scrub-downscale, #scrub-fallback { position: relative; width: 320px; height: 180px; margin: 12px; background: #111; }
  </style>
</head>
<body>
  <div id="s1-host" class="box"></div>
  <div id="s2-host" class="box"><video id="s2-vid" muted playsinline preload="auto"></video></div>
  <div id="s3-host" class="box"><video id="s3-vid" muted playsinline preload="auto"></video></div>
  <div id="s3b-host" class="box"><video id="s3b-vid" muted playsinline preload="auto"></video></div>
  <div id="cov-brush"><button data-fx-reveal>Reveal All</button></div>
  <div id="scrub-downscale"></div>
  <div id="scrub-fallback"></div>
  <div id="tall-gl"></div>
  <script src="/fluxfx.min.js"></script>
  <script>
    window.__QA__ = {
      async getClipUrl() {
        if (${Boolean(mp4Buf)}) return '/clip.mp4';
        const c = document.createElement('canvas');
        c.width = 480; c.height = 270;
        const ctx = c.getContext('2d');
        const stream = c.captureStream(30);
        const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : 'video/webm';
        const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 600000 });
        const chunks = [];
        rec.ondataavailable = (e) => e.data?.size && chunks.push(e.data);
        const done = new Promise((r) => (rec.onstop = () => r(new Blob(chunks, { type: mime }))));
        rec.start();
        const t0 = performance.now();
        await new Promise((res) => {
          const tick = () => {
            const e = performance.now() - t0;
            const p = Math.min(1, e / 2000);
            ctx.fillStyle = 'rgb(' + Math.round(40 + p * 200) + ',80,140)';
            ctx.fillRect(0, 0, 480, 270);
            if (e >= 2000) { rec.stop(); res(); }
            else setTimeout(tick, 33);
          };
          tick();
        });
        return URL.createObjectURL(await done);
      },
      loadVideo(video, url) {
        return new Promise((resolve, reject) => {
          const ok = () => { cleanup(); resolve(); };
          const err = () => { cleanup(); reject(new Error('video load error')); };
          const cleanup = () => {
            video.removeEventListener('loadeddata', ok);
            video.removeEventListener('error', err);
          };
          video.addEventListener('loadeddata', ok, { once: true });
          video.addEventListener('error', err, { once: true });
          video.src = url;
          video.load();
        });
      }
    };
  </script>
</body>
</html>`;

const esmIframeHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /></head>
<body>
  <div id="esm-host" style="position:relative;width:320px;height:180px;">
    <video id="esm-vid" muted playsinline preload="auto" src="/clip.mp4" style="width:100%;height:100%;object-fit:cover;"></video>
  </div>
  <script type="module">
    import { FluxFX, fx } from '/dist/core.js';
    import { video } from '/dist/video.js';

    const vid = document.getElementById('esm-vid');
    await new Promise((resolve) => {
      if (vid.readyState >= 2) return resolve();
      vid.addEventListener('loadeddata', () => resolve(), { once: true });
    });

    const sig = fx.signal(0);
    const vt = video(vid, { fps: 30, gop: 8, adaptiveTier: false });
    const handle = fx.bind(sig, [vt]);
    await new Promise((r) => setTimeout(r, 80));

    sig.set(0.65);
    await new Promise((r) => setTimeout(r, 25));
    const activeLoopsDuring = FluxFX.getStats().activeLoops;

    await new Promise((r) => setTimeout(r, 450));
    const settledLoops = FluxFX.getStats().activeLoops;

    handle.destroy(true);
    sig.destroy();
    const afterDestroyLoops = FluxFX.getStats().activeLoops;
    window.__ESM_RESULT__ = {
      hasFxCore: typeof fx.scroll === 'function',
      coreHasNoVideo: typeof fx.video === 'undefined',
      activeLoopsDuring,
      settledLoops,
      afterDestroyLoops,
      completedSeeks: vt.getStats().completedSeeks,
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
    if (urlPath === '/esm-test.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(esmIframeHtml);
        return;
    }
    if (urlPath === '/fluxfx.min.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(bundleCode);
        return;
    }
    if ((urlPath === '/clip.mp4' || urlPath === '/clip2.mp4') && mp4Buf) {
        serveRange(req, res, mp4Buf, 'video/mp4');
        return;
    }
    if (urlPath.startsWith('/dist/')) {
        const rel = urlPath.slice('/dist/'.length);
        const fp = path.join(DIST_DIR, rel);
        if (fp.startsWith(DIST_DIR) && fs.existsSync(fp) && !fs.statSync(fp).isDirectory()) {
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end(fs.readFileSync(fp));
            return;
        }
    }
    res.writeHead(404);
    res.end('Not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const cdpPort = 9550 + Math.floor(Math.random() * 400);
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffx-v1-video-qa-'));

const chrome = spawn(
    CHROME_BIN,
    [
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,1000',
        '--force-device-scale-factor=2',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        `http://127.0.0.1:${port}/`,
    ],
    { stdio: 'ignore' }
);

async function waitForTarget() {
    for (let i = 0; i < 60; i++) {
        try {
            const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
            const list = await res.json();
            const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
            if (page) return page.webSocketDebuggerUrl;
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('Chrome CDP target did not start');
}

class CDP {
    constructor(ws) {
        this.ws = ws;
        this.id = 0;
        this.pending = new Map();
        this.errors = [];
        ws.onmessage = (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) reject(new Error(msg.error.message));
                else resolve(msg.result);
            } else if (msg.method === 'Runtime.exceptionThrown') {
                const txt =
                    msg.params.exceptionDetails?.exception?.description ||
                    msg.params.exceptionDetails?.text ||
                    'unknown';
                this.errors.push(`Exception: ${txt}`);
            } else if (msg.method === 'Console.messageAdded') {
                if (msg.params.message?.level === 'error') {
                    this.errors.push(`Console error: ${msg.params.message.text}`);
                }
            }
        };
    }
    send(method, params = {}) {
        return new Promise((resolve, reject) => {
            const id = ++this.id;
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }
    async eval(expr) {
        const res = await this.send('Runtime.evaluate', {
            expression: expr,
            awaitPromise: true,
            returnByValue: true,
        });
        if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
        }
        return res.result?.value;
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
    const wsUrl = await waitForTarget();
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const cdp = new CDP(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Console.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 1000,
        deviceScaleFactor: 2,
        mobile: false,
    });

    for (let i = 0; i < 40; i++) {
        const ready = await cdp.eval(`Boolean(window.FluxFX && window.FluxFX.fx && window.FluxFX.fx.video)`).catch(() => false);
        if (ready) break;
        await sleep(100);
    }

    // -------------------------------------------------------------------------
    // SUITE 1: Mirror Canvas (opacity:0.001), Zero-Flash Startup Probe,
    //          activeLoops > 0 while scrubbing -> 0 settled, & iOS teardown
    // -------------------------------------------------------------------------
    const suite1 = await cdp.eval(`(async () => {
        const clipUrl = await window.__QA__.getClipUrl();
        const { fx } = window.FluxFX;
        const host = document.getElementById('s1-host');

        // Track mirror drawImage calls while probe is running to prove ZERO visual flash during probes
        let drawsDuringProbe = 0;
        const origDraw = CanvasRenderingContext2D.prototype.drawImage;
        let vtRef = null;
        CanvasRenderingContext2D.prototype.drawImage = function (...args) {
            if (vtRef && vtRef.getStats().probeState === 'running') {
                drawsDuringProbe++;
            }
            return origDraw.apply(this, args);
        };

        const vt = fx.video(host, {
            fps: 30,
            gop: 8,
            sources: { high: clipUrl, mid: clipUrl, low: clipUrl },
            adaptiveTier: true,
        });
        vtRef = vt;

        // Wait for startup probe (3 scattered seeks + restore) to finish
        for (let i = 0; i < 50; i++) {
            const st = vt.getStats();
            if (st.probeState === 'done' || st.probeState === 'skipped') break;
            await new Promise((r) => setTimeout(r, 40));
        }
        CanvasRenderingContext2D.prototype.drawImage = origDraw;

        const videoEl = host.querySelector('video');
        const mirrorCanvas = host.querySelector('canvas[data-fluxfx-video-mirror]');
        const videoOpacity = videoEl ? getComputedStyle(videoEl).opacity : '';
        const videoDisplay = videoEl ? getComputedStyle(videoEl).display : '';
        const videoVisibility = videoEl ? getComputedStyle(videoEl).visibility : '';
        const probeState = vt.getStats().probeState;

        // Scrub via fx.bind and prove activeLoops > 0 while active, === 0 after settle
        const sig = fx.signal(0);
        const handle = fx.bind(sig, [vt]);
        await new Promise((r) => setTimeout(r, 60));

        sig.set(0.55);
        await new Promise((r) => setTimeout(r, 20));
        const activeLoopsDuring = FluxFX.getStats().activeLoops;

        await new Promise((r) => setTimeout(r, 450));
        const settledLoops = FluxFX.getStats().activeLoops;
        const settledStats = vt.getStats();

        handle.destroy(true);
        sig.destroy();
        await new Promise((r) => setTimeout(r, 50));

        const postDestroyLoops = FluxFX.getStats().activeLoops;
        const videoRemoved = !host.querySelector('video');
        const canvasRemoved = !host.querySelector('canvas[data-fluxfx-video-mirror]');
        const srcCleared = !videoEl.getAttribute('src');

        return {
            hasMirrorCanvas: Boolean(mirrorCanvas),
            videoOpacity,
            videoDisplay,
            videoVisibility,
            probeState,
            drawsDuringProbe,
            activeLoopsDuring,
            settledLoops,
            postDestroyLoops,
            videoRemoved,
            canvasRemoved,
            srcCleared,
            tier: settledStats.tier,
            ewmaSeekMs: settledStats.ewmaSeekMs,
        };
    })()`);

    // -------------------------------------------------------------------------
    // SUITE 2: Single-Flight Coalescing, Zero Reversal Snap-Backs,
    //          GOP=8 Keyframe Turbo & Exact Midpoint Settle
    // -------------------------------------------------------------------------
    const suite2 = await cdp.eval(`(async () => {
        const clipUrl = await window.__QA__.getClipUrl();
        const { fx } = window.FluxFX;
        const video = document.getElementById('s2-vid');
        await window.__QA__.loadVideo(video, clipUrl);
        const dur = video.duration;

        let overlappingSeeks = 0;
        const seekTargets = [];
        const origDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
        Object.defineProperty(video, 'currentTime', {
            configurable: true,
            get() { return origDesc.get.call(this); },
            set(v) {
                if (this.seeking) overlappingSeeks++;
                seekTargets.push(v);
                return origDesc.set.call(this, v);
            },
        });

        const vt = fx.video(video, { fps: 30, gop: 8, adaptiveTier: false });

        // Rapid burst of 40 updates: fast forward flick (>4 video-sec/sec) -> abrupt reversal -> settle at 0.42
        for (let i = 0; i < 24; i++) {
            vt.apply(0.05 + (i / 23) * 0.85);
            await new Promise((r) => setTimeout(r, 6));
        }
        for (let i = 0; i < 16; i++) {
            vt.apply(0.90 - (i / 15) * 0.48);
            await new Promise((r) => setTimeout(r, 6));
        }
        await new Promise((r) => setTimeout(r, 500));

        const afterBurstStats = vt.getStats();
        const expectedExact = (() => {
            const raw = 0.42 * dur;
            const maxF = Math.max(0, Math.floor((dur - 0.001) * 30));
            const f = Math.max(0, Math.min(maxF, Math.round(raw * 30 - 0.5)));
            return Math.min(dur - 0.001, (f + 0.5) / 30);
        })();
        const settleErrSec = afterBurstStats.shownTime !== null ? Math.abs(afterBurstStats.shownTime - expectedExact) : 99;

        // Deterministic Zero-Snap-Back proof:
        // Move to 0.50 (settle), start a forward seek toward 0.80, immediately reverse target to 0.25
        // BEFORE the forward seek completes -> when the stale forward seek lands, it MUST be discarded
        // (mirror canvas draw skipped!) and immediately re-seeked toward 0.25!
        vt.apply(0.50);
        await new Promise((r) => setTimeout(r, 250));
        const shownBeforeFlip = vt.getStats().shownTime;

        let wrongDirDraws = 0;
        const origDraw = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function (...args) {
            if (args[0] === video && video.currentTime > shownBeforeFlip + 0.05) {
                wrongDirDraws++;
            }
            return origDraw.apply(this, args);
        };

        vt.apply(0.82); // dispatches forward seek in-flight
        vt.apply(0.25); // immediately reverses target while forward seek is still in-flight!
        await new Promise((r) => setTimeout(r, 400));

        CanvasRenderingContext2D.prototype.drawImage = origDraw;
        const snapStats = vt.getStats();

        delete video.currentTime;
        vt.destroy(true);
        const endLoops = FluxFX.getStats().activeLoops;

        // Check that at least one seek during turbo snapped cleanly to a GOP=8 frame midpoint ((8k + 0.5)/30)
        const gopSnappedCount = seekTargets.filter((t) => {
            const f = Math.round(t * 30 - 0.5);
            const mid = (f + 0.5) / 30;
            return Math.abs(t - mid) < 0.002 && f % 8 === 0;
        }).length;

        return {
            overlappingSeeks,
            coalescedUpdates: afterBurstStats.coalescedUpdates,
            turboSeeks: afterBurstStats.turboSeeks,
            gopSnappedCount,
            exactSettleSeeks: afterBurstStats.exactSettleSeeks,
            settleErrSec: Number(settleErrSec.toFixed(4)),
            discardedSnapBacks: snapStats.discardedSnapBacks,
            wrongDirDraws,
            finalShownNear025: snapStats.shownTime !== null ? Math.abs(snapStats.shownTime - 0.25 * dur) < 0.08 : false,
            endLoops,
        };
    })()`);

    // -------------------------------------------------------------------------
    // SUITE 3: 500ms Watchdog Recovery + Opt-In Forward-Only playMode Fallback
    // -------------------------------------------------------------------------
    const suite3 = await cdp.eval(`(async () => {
        const clipUrl = await window.__QA__.getClipUrl();
        const { fx } = window.FluxFX;

        // 3a. Watchdog recovery on stalled seeks (first 2 post-apply seeks intentionally swallowed -> watchdog retries & steps down tier)
        const v3 = document.getElementById('s3-vid');
        await window.__QA__.loadVideo(v3, clipUrl);
        let swallowEnabled = false;
        let swallowed = 0;
        const origDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
        Object.defineProperty(v3, 'currentTime', {
            configurable: true,
            get() { return origDesc.get.call(this); },
            set(v) {
                if (swallowEnabled && swallowed < 2) {
                    swallowed++;
                    return; // simulate iOS Safari dropped seek (never fires seeked)
                }
                return origDesc.set.call(this, v);
            },
        });
        const tierChanges = [];
        const vt3 = fx.video(v3, {
            fps: 30,
            gop: 8,
            watchdogMs: 120,
            adaptiveTier: true,
            onTierChange: (t) => tierChanges.push(t),
        });
        // Enable stall simulation right before user scrub so probe is aborted cleanly and 2 real seeks stall
        swallowEnabled = true;
        vt3.apply(0.5);
        await new Promise((r) => setTimeout(r, 560));
        const wdStats = vt3.getStats();
        delete v3.currentTime;
        vt3.destroy(true);

        // 3b. Opt-in forward-only playMode: rate clamped in [0.25, 3.0] quantized 0.05, NEVER negative,
        //     and immediate session fallback to seek-only when play() rejects (Low Power Mode)
        const v3b = document.getElementById('s3b-vid');
        await window.__QA__.loadVideo(v3b, clipUrl);
        const observedRates = [];
        const origRateDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
        Object.defineProperty(v3b, 'playbackRate', {
            configurable: true,
            get() { return origRateDesc.get.call(this); },
            set(r) { observedRates.push(r); return origRateDesc.set.call(this, r); },
        });

        let shouldRejectPlay = false;
        const origPlay = v3b.play.bind(v3b);
        v3b.play = () => {
            if (shouldRejectPlay) {
                return Promise.reject(new DOMException('Low Power Mode blocked play()', 'NotAllowedError'));
            }
            return origPlay();
        };

        const vt3b = fx.video(v3b, { fps: 30, gop: 8, playMode: true, adaptiveTier: false });
        // Forward steady progress -> playMode engages with strictly positive quantized rate
        for (let i = 1; i <= 8; i++) {
            vt3b.apply(i * 0.03);
            await new Promise((r) => setTimeout(r, 40));
        }
        const ratesAllValid =
            observedRates.length > 0 &&
            observedRates.every((r) => r >= 0.25 && r <= 3.0 && Math.abs(r * 20 - Math.round(r * 20)) < 1e-4);
        const hadNegativeRate = observedRates.some((r) => r < 0);

        // Reverse -> pauses playMode cleanly without ever setting negative playbackRate
        vt3b.apply(0.05);
        await new Promise((r) => setTimeout(r, 120));
        const pausedOnReverse = v3b.paused;

        // Now simulate iOS Low Power Mode rejection on play() with gentle forward delta (<= 1.2s)
        shouldRejectPlay = true;
        for (let i = 1; i <= 4; i++) {
            vt3b.apply(0.05 + i * 0.02);
            await new Promise((r) => setTimeout(r, 40));
        }
        await new Promise((r) => setTimeout(r, 250));
        const playRejectStats = vt3b.getStats();

        delete v3b.playbackRate;
        vt3b.destroy(true);

        return {
            watchdogRetries: wdStats.watchdogRetries,
            watchdogTierDrops: wdStats.watchdogTierDrops,
            watchdogRecovered: !wdStats.inFlight && wdStats.completedSeeks >= 1,
            tierChanges,
            observedRates,
            ratesAllValid,
            hadNegativeRate,
            pausedOnReverse,
            playModeBlockedAfterReject: playRejectStats.playModeBlocked,
            seekedAfterReject: playRejectStats.completedSeeks >= 1,
            endLoops: FluxFX.getStats().activeLoops,
        };
    })()`);

    // -------------------------------------------------------------------------
    // SUITE 4: Isolated ESM Import (@votax572002/fluxfx/core + /video) Shared Ticker
    // -------------------------------------------------------------------------
    const suite4 = await cdp.eval(`(async () => {
        const iframe = document.createElement('iframe');
        iframe.src = '/esm-test.html';
        iframe.style.width = '400px';
        iframe.style.height = '240px';
        document.body.appendChild(iframe);
        for (let i = 0; i < 60; i++) {
            if (iframe.contentWindow && iframe.contentWindow.__ESM_RESULT__) {
                const res = iframe.contentWindow.__ESM_RESULT__;
                iframe.remove();
                return res;
            }
            await new Promise((r) => setTimeout(r, 60));
        }
        iframe.remove();
        return null;
    })()`);

    // -------------------------------------------------------------------------
    // SUITE 5: WebGLQuad Upload Probe + seeked Dirty + 1.2M Pixel Cap +
    //          32x18 Coverage Grid + motionScrub Byte-Budget Guard
    // -------------------------------------------------------------------------
    const suite5 = await cdp.eval(`(async () => {
        const clipUrl = await window.__QA__.getClipUrl();
        const clipUrl2 = ${Boolean(mp4Buf)} ? '/clip2.mp4' : clipUrl;

        // 5a. Tall cover container (1280x1600 @ 2x DPR = 2.048M CSS px -> must cap <= 1.2M canvas pixels!)
        const tallEl = document.getElementById('tall-gl');
        const tallVideo = document.createElement('video');
        tallVideo.src = clipUrl;
        tallVideo.muted = true;
        tallVideo.playsInline = true;
        tallVideo.setAttribute('data-fx-base', '');
        tallEl.appendChild(tallVideo);
        const offTall = FluxFX.apply(tallEl, 'brush-reveal', {
            defer: false,
            pauseWhenHidden: false,
            autoPeek: false,
            videoLayout: 'top-bottom',
            atlasGutter: 16,
        });
        await new Promise((r) => setTimeout(r, 420));
        const tallCanvas = tallEl.querySelector('canvas');
        const tallCanvasW = tallCanvas?.width || 0;
        const tallCanvasH = tallCanvas?.height || 0;
        const tallPixelArea = tallCanvasW * tallCanvasH;
        const tallStatsBeforeSeek = FluxFX.getVideoStats(tallEl, 'brush-reveal');
        // Verify WebGLQuad marks video dirty on 'seeked' event even when paused!
        tallVideo.pause();
        await new Promise((r) => setTimeout(r, 80));
        const uploadsBeforeSeek = FluxFX.getVideoStats(tallEl, 'brush-reveal').uploadCount;
        await new Promise((resolve) => {
            tallVideo.addEventListener('seeked', () => resolve(), { once: true });
            tallVideo.currentTime = Math.min(Math.max(0.4, tallVideo.duration * 0.5), Math.max(0.1, tallVideo.duration - 0.1));
        });
        await new Promise((r) => setTimeout(r, 120));
        const tallStatsAfterSeek = FluxFX.getVideoStats(tallEl, 'brush-reveal');
        const seekedTriggeredUpload = tallStatsAfterSeek.uploadCount > uploadsBeforeSeek;
        offTall();
        tallVideo.remove();
        await new Promise((r) => setTimeout(r, 60));

        // 5b. 32x18 CPU coverage grid gating on brush-reveal with dual videos
        const covEl = document.getElementById('cov-brush');
        const offCov = FluxFX.apply(covEl, 'brush-reveal', {
            defer: false,
            autoPeek: false,
            persistent: true,
            baseSrc: clipUrl,
            revealSrc: clipUrl2,
        });
        await new Promise((r) => setTimeout(r, 350));
        const beforeStroke = FluxFX.getVideoStats(covEl, 'brush-reveal');

        // Stamp 12 strokes strictly inside top-left corner (far less than all 576 cells!)
        const r = covEl.getBoundingClientRect();
        covEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + 20, clientY: r.top + 20 }));
        for (let i = 0; i < 12; i++) {
            covEl.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: r.left + 20 + i * 2, clientY: r.top + 20 + i }));
        }
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 250));
        const afterCornerStrokes = FluxFX.getVideoStats(covEl, 'brush-reveal');

        // Reveal all -> saturates all 576 cells -> Layer A MUST pause now!
        covEl.querySelector('[data-fx-reveal]').click();
        await new Promise((r) => setTimeout(r, 250));
        const afterRevealAll = FluxFX.getVideoStats(covEl, 'brush-reveal');
        offCov();
        await new Promise((r) => setTimeout(r, 60));

        // 5c. motionScrub byte-budgeted atlas guard:
        //   Case 1: 8 MB cap with 12 frames -> auto-downscales portrait/HD video and stays <= 8 MB!
        //   Case 2: 1 MB cap with 60 frames -> cleanly falls back to single-flight 'video' mode!
        const msDownEl = document.getElementById('scrub-downscale');
        const offMsDown = FluxFX.apply(msDownEl, 'motion-scrub', {
            defer: false,
            videoSrc: clipUrl,
            mode: 'atlas',
            frameCount: 12,
            maxCacheWidth: 1280,
            maxAtlasBytes: 8 * 1024 * 1024,
        });

        const msFallEl = document.getElementById('scrub-fallback');
        const offMsFall = FluxFX.apply(msFallEl, 'motion-scrub', {
            defer: false,
            videoSrc: clipUrl,
            mode: 'atlas',
            frameCount: 60,
            maxCacheWidth: 1280,
            maxAtlasBytes: 1024 * 1024,
        });

        for (let i = 0; i < 60; i++) {
            const b1 = Number(msDownEl.getAttribute('data-fx-atlas-bytes') || '0');
            const m2 = msFallEl.getAttribute('data-fx-scrub-mode');
            if (b1 > 0 && m2 === 'video') break;
            await new Promise((r) => setTimeout(r, 80));
        }
        await new Promise((r) => setTimeout(r, 250));

        const downMode = msDownEl.getAttribute('data-fx-scrub-mode');
        const downBytes = Number(msDownEl.getAttribute('data-fx-atlas-bytes') || '0');
        const fallMode = msFallEl.getAttribute('data-fx-scrub-mode');
        const fallBytes = Number(msFallEl.getAttribute('data-fx-atlas-bytes') || '0');

        offMsDown();
        offMsFall();
        await new Promise((r) => setTimeout(r, 80));

        return {
            tallUploadPath: tallStatsBeforeSeek?.uploadPath,
            seekedTriggeredUpload,
            tallPixelArea,
            tallCanvasW,
            tallCanvasH,
            beforeStroke,
            afterCornerStrokes,
            afterRevealAll,
            downMode,
            downBytes,
            fallMode,
            fallBytes,
            endLoops: FluxFX.getStats().activeLoops,
        };
    })()`);

    const summary = {
        consoleErrors: cdp.errors,
        suite1,
        suite2,
        suite3,
        suite4,
        suite5,
    };
    console.log(JSON.stringify(summary, null, 2));

    const failures = [];
    if (cdp.errors.length > 0) failures.push(`Console/Runtime errors: ${cdp.errors.join(' | ')}`);

    // Suite 1 assertions
    if (!suite1.hasMirrorCanvas) failures.push('Suite 1: mirror canvas missing');
    if (suite1.videoOpacity !== '0.001' || suite1.videoDisplay === 'none' || suite1.videoVisibility === 'hidden') {
        failures.push(`Suite 1: backing <video> visibility wrong (opacity=${suite1.videoOpacity}, display=${suite1.videoDisplay}, visibility=${suite1.videoVisibility})`);
    }
    if (suite1.probeState !== 'done' || suite1.drawsDuringProbe !== 0) {
        failures.push(`Suite 1: startup probe issue (state=${suite1.probeState}, drawsDuringProbe=${suite1.drawsDuringProbe})`);
    }
    if (suite1.activeLoopsDuring <= 0) failures.push(`Suite 1: activeLoops during scrub was ${suite1.activeLoopsDuring} (expected > 0)`);
    if (suite1.settledLoops !== 0 || suite1.postDestroyLoops !== 0) {
        failures.push(`Suite 1: settled/destroy activeLoops not 0 (settled=${suite1.settledLoops}, destroy=${suite1.postDestroyLoops})`);
    }
    if (!suite1.videoRemoved || !suite1.canvasRemoved || !suite1.srcCleared) {
        failures.push(`Suite 1: iOS teardown incomplete (videoRemoved=${suite1.videoRemoved}, canvasRemoved=${suite1.canvasRemoved}, srcCleared=${suite1.srcCleared})`);
    }

    // Suite 2 assertions
    if (suite2.overlappingSeeks !== 0) failures.push(`Suite 2: single-flight violated (overlappingSeeks=${suite2.overlappingSeeks})`);
    if (suite2.coalescedUpdates <= 0) failures.push('Suite 2: rapid burst did not coalesce updates');
    if (suite2.turboSeeks <= 0 || suite2.gopSnappedCount <= 0) {
        failures.push(`Suite 2: GOP turbo did not engage (turboSeeks=${suite2.turboSeeks}, gopSnapped=${suite2.gopSnappedCount})`);
    }
    if (suite2.exactSettleSeeks < 1 || suite2.settleErrSec > 0.04) {
        failures.push(`Suite 2: exact midpoint settle failed (exactSeeks=${suite2.exactSettleSeeks}, err=${suite2.settleErrSec})`);
    }
    if (suite2.discardedSnapBacks < 1 || suite2.wrongDirDraws !== 0 || !suite2.finalShownNear025) {
        failures.push(`Suite 2: zero snap-back filter failed (discarded=${suite2.discardedSnapBacks}, wrongDirDraws=${suite2.wrongDirDraws}, near025=${suite2.finalShownNear025})`);
    }
    if (suite2.endLoops !== 0) failures.push(`Suite 2: activeLoops leak (${suite2.endLoops})`);

    // Suite 3 assertions
    if (suite3.watchdogRetries < 2 || suite3.watchdogTierDrops < 1 || !suite3.watchdogRecovered) {
        failures.push(`Suite 3: watchdog recovery failed (${JSON.stringify(suite3)})`);
    }
    if (!suite3.ratesAllValid || suite3.hadNegativeRate || !suite3.pausedOnReverse) {
        failures.push(`Suite 3: forward-only playMode validation failed (rates=${JSON.stringify(suite3.observedRates)}, pausedOnReverse=${suite3.pausedOnReverse})`);
    }
    if (!suite3.playModeBlockedAfterReject || !suite3.seekedAfterReject || suite3.endLoops !== 0) {
        failures.push(`Suite 3: playMode rejection fallback failed (${JSON.stringify(suite3)})`);
    }

    // Suite 4 assertions (isolated ESM shared Ticker singleton!)
    if (!suite4 || !suite4.hasFxCore || !suite4.coreHasNoVideo) {
        failures.push(`Suite 4: isolated core/video ESM check failed (${JSON.stringify(suite4)})`);
    } else if (suite4.activeLoopsDuring <= 0 || suite4.settledLoops !== 0 || suite4.afterDestroyLoops !== 0) {
        failures.push(`Suite 4: shared __FLUXFX_TICKER__ check failed (${JSON.stringify(suite4)})`);
    }

    // Suite 5 assertions
    if (suite5.tallUploadPath !== 'subimage' && suite5.tallUploadPath !== 'teximage') {
        failures.push(`Suite 5: WebGLQuad upload probe did not resolve (uploadPath=${suite5.tallUploadPath})`);
    }
    if (!suite5.seekedTriggeredUpload) {
        failures.push('Suite 5: WebGLQuad did not mark video dirty and upload on seeked event');
    }
    if (suite5.tallPixelArea < 500_000 || suite5.tallPixelArea > 1_260_000) {
        failures.push(`Suite 5: 1.2M pixel video canvas cap wrong (${suite5.tallCanvasW}x${suite5.tallCanvasH} = ${suite5.tallPixelArea})`);
    }
    if (suite5.beforeStroke?.playingSlots !== 1 || suite5.beforeStroke?.pausedSlots !== 1) {
        failures.push(`Suite 5: beforeStroke coverage gate wrong (${JSON.stringify(suite5.beforeStroke)})`);
    }
    if (suite5.afterCornerStrokes?.playingSlots !== 2 || suite5.afterCornerStrokes?.pausedSlots !== 0) {
        failures.push(`Suite 5: 32x18 grid prematurely paused Layer A or failed to wake Layer B (${JSON.stringify(suite5.afterCornerStrokes)})`);
    }
    if (suite5.afterRevealAll?.playingSlots !== 1 || suite5.afterRevealAll?.pausedSlots !== 1) {
        failures.push(`Suite 5: 32x18 grid failed to pause Layer A after reveal-all (${JSON.stringify(suite5.afterRevealAll)})`);
    }
    if (suite5.downMode !== 'atlas' || suite5.downBytes <= 0 || suite5.downBytes > 8 * 1024 * 1024) {
        failures.push(`Suite 5: motionScrub downscale byte budget failed (mode=${suite5.downMode}, bytes=${suite5.downBytes})`);
    }
    if (suite5.fallMode !== 'video' || suite5.fallBytes !== 0) {
        failures.push(`Suite 5: motionScrub over-budget fallback to video failed (mode=${suite5.fallMode}, bytes=${suite5.fallBytes})`);
    }
    if (suite5.endLoops !== 0) failures.push(`Suite 5: activeLoops leak (${suite5.endLoops})`);

    ws.close();
    chrome.kill();
    server.close();
    setTimeout(() => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {} }, 250);

    if (failures.length > 0) {
        console.error('\nFAILED ASSERTIONS:\n- ' + failures.join('\n- '));
        process.exit(1);
    }
    console.log('\nALL FLUXFX v1.0 MILESTONE 2 VIDEO ENGINE QA ASSERTIONS PASSED!');
} catch (err) {
    console.error(err);
    chrome.kill();
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    process.exit(1);
}

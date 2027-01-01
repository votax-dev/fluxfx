import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const LOCAL_BUNDLE = path.join(ROOT, 'dist', 'fluxfx.min.js');
const CHROME_BIN =
  process.env.CHROME_BIN ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

if (!fs.existsSync(LOCAL_BUNDLE)) {
  throw new Error(`Missing built bundle: ${LOCAL_BUNDLE}. Run "npm run build" first.`);
}

const bundleCode = fs.readFileSync(LOCAL_BUNDLE, 'utf8');

const htmlPage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>FluxFX v1.0 Milestone 1 Core Signal & Ticker QA</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, sans-serif; background: #0a0a0c; color: #f4f4f6; min-height: 4200px; overflow-anchor: none; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; padding: 24px; }
    .scroll-card, .tl-item {
      height: 70px;
      border-radius: 10px;
      background: #18221e;
      border: 1px solid rgba(255,255,255,0.12);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
    }
    #scroll-section { margin-top: 600px; height: 900px; background: #101418; padding: 24px; }
    .test-row { display: flex; gap: 16px; padding: 12px 24px; align-items: flex-start; }
    #ptr-box { width: 300px; height: 180px; background: #151922; border: 1px solid #334; }
    #aurora-box, #aurora-box-main { width: 260px; height: 180px; position: relative; }
    #plain-div { width: 120px; height: 60px; background: #222; }
    .v05-stage { display: flex; gap: 16px; padding: 24px; flex-wrap: wrap; }
    .v05-box { width: 220px; height: 160px; position: relative; overflow: hidden; background: #141418; }
  </style>
</head>
<body>
  <div class="grid" id="scroll-grid"></div>
  <div class="grid" id="tl-grid"></div>
  <div class="test-row">
    <div id="ptr-box">Pointer Target</div>
    <div id="aurora-box"></div>
    <div id="aurora-box-main"></div>
    <div id="plain-div">No WebGL</div>
  </div>
  <div id="scroll-section">Section Scroll Target</div>
  <div class="v05-stage">
    <div id="v05-frosted" class="v05-box">Frosted Hand Live Text</div>
    <div id="v05-brush" class="v05-box"></div>
    <div id="v05-fracture" class="v05-box"></div>
    <div id="v05-scrub" class="v05-box"></div>
  </div>
  <script src="/fluxfx.min.js"></script>
  <script>
    const sg = document.getElementById('scroll-grid');
    for (let i = 0; i < 20; i++) {
      const d = document.createElement('div');
      d.className = 'scroll-card';
      d.textContent = 'Card ' + i;
      sg.appendChild(d);
    }
    const tg = document.getElementById('tl-grid');
    for (let i = 0; i < 6; i++) {
      const d = document.createElement('div');
      d.className = 'tl-item';
      d.textContent = 'TL ' + i;
      tg.appendChild(d);
    }
    window.__makePngDataUrl = (c1, c2) => {
      const c = document.createElement('canvas');
      c.width = 128;
      c.height = 128;
      const ctx = c.getContext('2d');
      const g = ctx.createLinearGradient(0, 0, 128, 128);
      g.addColorStop(0, c1);
      g.addColorStop(1, c2);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 128, 128);
      return c.toDataURL('image/png');
    };
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/' || urlPath === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(htmlPage);
    return;
  }
  if (urlPath === '/fluxfx.min.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(bundleCode);
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const cdpPort = 9400 + Math.floor(Math.random() * 450);
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffx-v1-core-qa-'));

const chrome = spawn(
  CHROME_BIN,
  [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,900',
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
    this.warnings = [];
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
        const lvl = msg.params.message?.level;
        const txt = msg.params.message?.text || '';
        if (lvl === 'error') this.errors.push(`Console error: ${txt}`);
        else if (lvl === 'warning') this.warnings.push(txt);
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
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text
      );
    }
    return res.result?.value;
  }
  async mouseMove(x, y, buttons = 0) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: buttons ? 'left' : 'none',
      buttons,
    });
  }
  async mouseDown(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
  }
  async mouseUp(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const wsUrl = await waitForTarget();
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Console.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });

  for (let i = 0; i < 40; i++) {
    const ready = await cdp.eval(`Boolean(window.FluxFX && window.FluxFX.fx)`).catch(() => false);
    if (ready) break;
    await sleep(100);
  }

  // ---------------------------------------------------------------------------
  // TEST 1: Two-phase Read/Write batching on FluxEngine + CentralizedTicker
  // ---------------------------------------------------------------------------
  const test1 = await cdp.eval(`(async () => {
    const log = [];
    let frame = 0;
    FluxFX.register({
      name: '__qa-phased',
      mount(el, opts) {
        const id = opts.id;
        return {
          read() { log.push({ frame, phase: 'read', id }); },
          write() {
            log.push({ frame, phase: 'write', id });
            if (id === 4) frame++;
          },
          destroy() {},
        };
      },
    });
    const els = Array.from(document.querySelectorAll('.tl-item')).slice(0, 5);
    const cleanups = els.map((el, idx) => FluxFX.apply(el, '__qa-phased', { id: idx, defer: false }));
    await new Promise((r) => setTimeout(r, 120));
    cleanups.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 50));

    // Check per-frame ordering: every read must strictly precede every write within the same frame
    const byFrame = new Map();
    for (const entry of log) {
      if (!byFrame.has(entry.frame)) byFrame.set(entry.frame, []);
      byFrame.get(entry.frame).push(entry.phase);
    }
    let interleaved = 0;
    let completeFrames = 0;
    for (const phases of byFrame.values()) {
      if (phases.length < 10) continue;
      completeFrames++;
      let seenWrite = false;
      for (const p of phases) {
        if (p === 'write') seenWrite = true;
        else if (seenWrite && p === 'read') interleaved++;
      }
    }
    return {
      completeFrames,
      interleaved,
      postDestroyActiveLoops: FluxFX.getStats().activeLoops,
    };
  })()`);

  // ---------------------------------------------------------------------------
  // TEST 2: Single fx.scroll() driving 20 DOM elements with 0 forced reflows
  // ---------------------------------------------------------------------------
  const test2 = await cdp.eval(`(async () => {
    const { fx } = window.FluxFX;
    const cards = Array.from(document.querySelectorAll('.scroll-card'));
    cards.forEach((c) => {
      c.style.transform = 'translate3d(1px, 2px, 0px)';
      c.style.opacity = '0.95';
    });

    const winScroll = fx.scroll(window, { smooth: true });
    const secScroll = fx.scroll('#scroll-section', { start: 'top bottom', end: 'bottom top' });

    const domTarget = fx.dom('.scroll-card', {
      y: [80, -40],
      scale: [0.92, 1.05],
      rotate: [-4, 4],
      opacity: [0.25, 1],
      clipPath: ['inset(10% 0% 10% 0%)', 'inset(0% 0% 0% 0%)'],
      '--progress': [0, 1],
    });
    const binding = fx.bind(winScroll, domTarget);

    // Let initial write settle before instrumenting layout reads
    await new Promise((r) => setTimeout(r, 120));

    let layoutReadsDuringScroll = 0;
    const origGBCR = Element.prototype.getBoundingClientRect;
    const origOffsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop');
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    const origGCS = window.getComputedStyle;

    Element.prototype.getBoundingClientRect = function (...args) {
      layoutReadsDuringScroll++;
      return origGBCR.apply(this, args);
    };
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
      configurable: true,
      get() {
        layoutReadsDuringScroll++;
        return origOffsetTop.get.call(this);
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        layoutReadsDuringScroll++;
        return origOffsetHeight.get.call(this);
      },
    });
    window.getComputedStyle = function (...args) {
      layoutReadsDuringScroll++;
      return origGCS.apply(this, args);
    };

    const waitFrames = (n = 3) =>
      new Promise((resolve) => {
        let left = n;
        const step = () => (--left <= 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      });

    // Scroll down across 10 steps
    let duringScrollActiveLoops = 0;
    for (let i = 1; i <= 10; i++) {
      window.scrollTo(0, i * 220);
      await waitFrames(1);
      duringScrollActiveLoops = Math.max(duringScrollActiveLoops, FluxFX.getStats().activeLoops);
      await waitFrames(1);
    }
    const downDir = winScroll.direction;
    const midProgress = winScroll.rawProgress;
    const secProgressMid = secScroll.rawProgress;

    // Scroll partially back up to verify direction hysteresis flips to -1
    for (let i = 9; i >= 5; i--) {
      window.scrollTo(0, i * 220);
      await waitFrames(2);
    }
    const upDir = winScroll.direction;

    // Wait for spring + velocity EMA to settle completely
    await new Promise((r) => setTimeout(r, 1100));

    const readsSnapshot = layoutReadsDuringScroll;

    // Restore DOM prototypes before layout-shift sub-check
    Element.prototype.getBoundingClientRect = origGBCR;
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', origOffsetTop);
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
    window.getComputedStyle = origGCS;

    const all20Transformed = cards.every(
      (c) =>
        c.style.transform.includes('translate3d(') &&
        c.style.transform.includes('scale(') &&
        c.style.transform.includes('rotate(') &&
        c.style.clipPath.startsWith('inset(') &&
        c.style.getPropertyValue('--progress') !== ''
    );
    const sampleTransform = cards[0].style.transform;
    const sampleOpacity = cards[0].style.opacity;
    const sampleVar = cards[0].style.getPropertyValue('--progress');

    const settledIdle = winScroll.isIdle() && secScroll.isIdle();
    const settledActiveLoops = FluxFX.getStats().activeLoops;

    // Ancestor layout-shift sub-check: scroll into #scroll-section, insert a 200px spacer above it,
    // and verify ScrollDriver automatically refreshes cached docTop to match exact new progress.
    window.scrollTo(0, 1500);
    await new Promise((r) => setTimeout(r, 400));
    const sectionEl = document.getElementById('scroll-section');
    const secTopBefore = sectionEl.getBoundingClientRect().top + window.scrollY;
    const secProgressBeforeSpacer = secScroll.rawProgress;
    const spacer = document.createElement('div');
    spacer.id = 'qa-layout-spacer';
    spacer.style.height = '200px';
    sectionEl.parentNode.insertBefore(spacer, sectionEl);
    await new Promise((r) => setTimeout(r, 120));
    const secTopAfter = sectionEl.getBoundingClientRect().top + window.scrollY;
    const secProgressAfterSpacer = secScroll.rawProgress;
    const vhNow = document.documentElement.clientHeight || window.innerHeight;
    const expectedAfterSpacer = Math.max(
      0,
      Math.min(1, (window.scrollY - (secTopAfter - vhNow)) / (sectionEl.getBoundingClientRect().height + vhNow))
    );
    await new Promise((r) => setTimeout(r, 1100));
    const postSpacerIdle = secScroll.isIdle() && winScroll.isIdle();
    const postSpacerLoops = FluxFX.getStats().activeLoops;
    spacer.remove();
    await new Promise((r) => setTimeout(r, 120));

    // Verify destroy(true) restores original inline styles
    binding.destroy(true);
    const restoredOk = cards.every(
      (c) =>
        c.style.transform === 'translate3d(1px, 2px, 0px)' &&
        c.style.opacity === '0.95' &&
        c.style.getPropertyValue('--progress') === ''
    );

    winScroll.destroy();
    secScroll.destroy();
    window.scrollTo(0, 0);
    await waitFrames(2);

    return {
      layoutReadsDuringScroll: readsSnapshot,
      duringScrollActiveLoops,
      all20Transformed,
      sampleTransform,
      sampleOpacity,
      sampleVar,
      downDir,
      upDir,
      midProgress: Number(midProgress.toFixed(3)),
      secProgressMid: Number(secProgressMid.toFixed(3)),
      secTopDelta: Math.round(secTopAfter - secTopBefore),
      secProgressBeforeSpacer: Number(secProgressBeforeSpacer.toFixed(3)),
      secProgressAfterSpacer: Number(secProgressAfterSpacer.toFixed(3)),
      expectedAfterSpacer: Number(expectedAfterSpacer.toFixed(3)),
      postSpacerIdle,
      postSpacerLoops,
      settledIdle,
      settledActiveLoops,
      restoredOk,
      postDestroyLoops: FluxFX.getStats().activeLoops,
    };
  })()`);

  // ---------------------------------------------------------------------------
  // TEST 3: fx.timeline() stagger + relative offset + cubic-bezier + controls
  // ---------------------------------------------------------------------------
  const test3 = await cdp.eval(`(async () => {
    const { fx } = window.FluxFX;
    const items = Array.from(document.querySelectorAll('.tl-item'));
    items.forEach((el) => {
      el.style.transform = '';
      el.style.opacity = '';
    });

    let updates = 0;
    let completed = 0;
    const tl = fx.timeline({
      onUpdate: () => { updates++; },
      onComplete: () => { completed++; },
    });
    tl.to('.tl-item', {
      y: [48, 0],
      opacity: [0, 1],
      scale: [0.9, 1],
      duration: 0.22,
      stagger: { each: 0.025, from: 'center' },
      ease: 'power3.out',
    }).to(
      '.tl-item',
      {
        rotate: [0, 8],
        duration: 0.14,
        ease: 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
      '-=0.08'
    );

    const expectedDuration = Number((0.22 + 2.5 * 0.025 - 0.08 + 0.14).toFixed(4));
    const actualDuration = Number(tl.duration.toFixed(4));

    await new Promise((r) => setTimeout(r, 120));
    const midPlaying = !tl.isIdle();
    const midActiveLoops = FluxFX.getStats().activeLoops;
    const midProgress = tl.progress.get();

    await new Promise((r) => setTimeout(r, 420));
    const completedIdle = tl.isIdle();
    const completedLoops = FluxFX.getStats().activeLoops;
    const finalTransform = items[0].style.transform;
    const finalOpacity = items[0].style.opacity;

    // Test seek() while idle (must stay idle and update styles)
    tl.seek(0.24);
    const seekIdle = tl.isIdle();
    const seekTransform = items[0].style.transform;

    // Test pause() + reverse() back to 0 and idle sleep
    tl.reverse();
    await new Promise((r) => setTimeout(r, 80));
    tl.pause();
    const pausedIdle = tl.isIdle();
    const pausedLoops = FluxFX.getStats().activeLoops;
    tl.reverse();
    await new Promise((r) => setTimeout(r, 450));
    const reversedTime = tl.currentTime;
    const reversedIdle = tl.isIdle();
    const reversedLoops = FluxFX.getStats().activeLoops;

    tl.destroy(true);
    const restoredAfterDestroy = items.every((el) => el.style.transform === '' && el.style.opacity === '');

    // Standalone fx.to() check
    let toDone = false;
    const single = fx.to(items[0], { x: [0, 30], duration: 0.12, ease: 'expo.out', onComplete: () => { toDone = true; } });
    await new Promise((r) => setTimeout(r, 260));
    const toTransform = items[0].style.transform;
    const toIdle = single.isIdle();
    const toLoops = FluxFX.getStats().activeLoops;
    single.destroy(true);

    return {
      expectedDuration,
      actualDuration,
      updates,
      completed,
      midPlaying,
      midActiveLoops,
      midProgress: Number(midProgress.toFixed(3)),
      completedIdle,
      completedLoops,
      finalTransform,
      finalOpacity,
      seekIdle,
      seekTransform,
      pausedIdle,
      pausedLoops,
      reversedTime,
      reversedIdle,
      reversedLoops,
      restoredAfterDestroy,
      toDone,
      toTransform,
      toIdle,
      toLoops,
    };
  })()`);

  // ---------------------------------------------------------------------------
  // TEST 4: fx.pointer(), fx.spring(), fx.signal() & fx.shader()
  // ---------------------------------------------------------------------------
  const ptrBox = await cdp.eval(`(() => {
    const r = document.getElementById('ptr-box').getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  })()`);

  await cdp.eval(`(() => {
    const { fx } = window.FluxFX;
    window.__ptr = fx.pointer('#ptr-box', { smooth: true });
    window.__ptrStates = [];
    window.__ptr.subscribe((s) => {
      window.__ptrStates.push({ x: s.x, y: s.y, pressed: s.pressed });
    });
  })()`);

  // Move pointer across left -> right edge + press & release inside #ptr-box
  await cdp.mouseMove(ptrBox.x + 10, ptrBox.y + 10);
  await sleep(60);
  await cdp.mouseDown(ptrBox.x + ptrBox.width * 0.5, ptrBox.y + ptrBox.height * 0.5);
  await sleep(50);
  await cdp.mouseMove(ptrBox.x + ptrBox.width - 6, ptrBox.y + ptrBox.height - 6, 1);
  await sleep(60);
  await cdp.mouseUp(ptrBox.x + ptrBox.width - 6, ptrBox.y + ptrBox.height - 6);
  await sleep(950);

  const test4 = await cdp.eval(`(async () => {
    const { fx } = window.FluxFX;
    const ptr = window.__ptr;
    const states = window.__ptrStates;
    const sawPressed = states.some((s) => s.pressed === true);
    const inRange = states.length > 0 && states.every((s) => s.x >= -1 && s.x <= 1 && s.y >= -1 && s.y <= 1);
    const ptrEndX = Number(ptr.x.toFixed(3));
    const ptrEndY = Number(ptr.y.toFixed(3));
    const ptrIdle = ptr.isIdle();
    const ptrSettledLoops = FluxFX.getStats().activeLoops;
    ptr.destroy();

    // Spring + Signal convergence, activeLoops > 0 during motion & sleep at 0
    const sig = fx.signal(0);
    const sp = fx.spring(sig, { stiffness: 240, damping: 24 });
    sig.set(1);
    const springActiveLoops = FluxFX.getStats().activeLoops;
    await new Promise((r) => setTimeout(r, 30));
    const springMidLoops = FluxFX.getStats().activeLoops;
    await new Promise((r) => setTimeout(r, 900));
    const springVal = Number(sp.get().toFixed(4));
    const springIdle = sp.isIdle();
    const springLoops = FluxFX.getStats().activeLoops;
    sp.destroy();
    sig.destroy();

    // 4a. Custom { setUniform } shader target proof
    const customLog = [];
    const customTarget = {
      setUniform(name, value) {
        customLog.push({ name, value: Array.isArray(value) ? Array.from(value) : value });
      },
    };
    const customSig = fx.signal(0);
    const customBind = fx.bind(
      customSig,
      fx.shader(customTarget, {
        uSpeed: [0.5, 2.5],
        uTint: (p) => [Number(p.toFixed(2)), 0.5, Number((1 - p).toFixed(2))],
      })
    );
    customSig.set(1);
    await new Promise((r) => setTimeout(r, 60));
    customBind.destroy();
    customSig.destroy();

    // 4b. Live WebGL2 aurora in OffscreenWorker mode: intercept Worker.prototype.postMessage
    const workerMsgs = [];
    const origPostMessage = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (msg, transfer) {
      if (msg && typeof msg === 'object') {
        workerMsgs.push({ type: msg.type, name: msg.name, value: msg.value });
      }
      return origPostMessage.call(this, msg, transfer);
    };

    const auroraEl = document.getElementById('aurora-box');
    const offAurora = FluxFX.apply(auroraEl, 'aurora', { defer: false, speed: 0.5 });
    await new Promise((r) => setTimeout(r, 150));
    const auroraMounted = Boolean(auroraEl.querySelector('canvas'));
    const auroraUsedWorker = workerMsgs.some((m) => m.type === 'init');

    const shSig = fx.signal(0);
    const shBind = fx.bind(
      shSig,
      fx.shader('#aurora-box', {
        uSpeed: [0.5, 2.5],
        uIntensity: [0.8, 1.6],
      })
    );
    shSig.set(1);
    await new Promise((r) => setTimeout(r, 100));
    const workerUniformSpeed = workerMsgs.find((m) => m.type === 'uniform' && m.name === 'uSpeed' && m.value === 2.5);
    const workerUniformIntensity = workerMsgs.find((m) => m.type === 'uniform' && m.name === 'uIntensity' && m.value === 1.6);

    Worker.prototype.postMessage = origPostMessage;

    // 4c. Live WebGL2 aurora in main-thread mode (offscreen: false): intercept gl.uniform1f
    const glUniformCalls = [];
    const locToName = new WeakMap();
    const origGetLoc = WebGL2RenderingContext.prototype.getUniformLocation;
    const origUniform1f = WebGL2RenderingContext.prototype.uniform1f;
    WebGL2RenderingContext.prototype.getUniformLocation = function (prog, name) {
      const loc = origGetLoc.call(this, prog, name);
      if (loc) locToName.set(loc, name);
      return loc;
    };
    WebGL2RenderingContext.prototype.uniform1f = function (loc, v) {
      const name = loc && locToName.get(loc);
      if (name === 'uTheme') glUniformCalls.push(v);
      return origUniform1f.call(this, loc, v);
    };

    const auroraMainEl = document.getElementById('aurora-box-main');
    const offAuroraMain = FluxFX.apply(auroraMainEl, 'aurora', { defer: false, offscreen: false, speed: 0.5 });
    await new Promise((r) => setTimeout(r, 120));
    const mainSig = fx.signal(0);
    const mainBind = fx.bind(mainSig, fx.shader('#aurora-box-main', { uTheme: [0, 1] }));
    mainSig.set(1);
    await new Promise((r) => setTimeout(r, 120));
    const mainGlReceivedTheme1 = glUniformCalls.some((v) => Math.abs(v - 1) < 0.001);

    WebGL2RenderingContext.prototype.getUniformLocation = origGetLoc;
    WebGL2RenderingContext.prototype.uniform1f = origUniform1f;

    // 4d. Non-WebGL div warning (should emit exactly 1 warning, never spam)
    const noopBind = fx.bind(shSig, fx.shader('#plain-div', { uSpeed: [0, 1] }));
    shSig.set(0.2);
    await new Promise((r) => setTimeout(r, 40));
    shSig.set(0.8);
    await new Promise((r) => setTimeout(r, 40));

    shBind.destroy();
    mainBind.destroy();
    noopBind.destroy();
    shSig.destroy();
    mainSig.destroy();
    offAurora();
    offAuroraMain();
    await new Promise((r) => setTimeout(r, 60));

    return {
      ptrEventCount: states.length,
      sawPressed,
      inRange,
      ptrEndX,
      ptrEndY,
      ptrIdle,
      ptrSettledLoops,
      springActiveLoops,
      springMidLoops,
      springVal,
      springIdle,
      springLoops,
      customShaderSpeedDelivered: customLog.some((c) => c.name === 'uSpeed' && c.value === 2.5),
      customShaderTintDelivered: customLog.some(
        (c) => c.name === 'uTint' && Array.isArray(c.value) && c.value[0] === 1 && c.value[2] === 0
      ),
      auroraMounted,
      auroraUsedWorker,
      workerReceivedSpeed25: Boolean(workerUniformSpeed),
      workerReceivedIntensity16: Boolean(workerUniformIntensity),
      mainGlReceivedTheme1,
      postAuroraLoops: FluxFX.getStats().activeLoops,
    };
  })()`);

  // ---------------------------------------------------------------------------
  // TEST 5: Existing v0.5.0 effects smoke check (zero regressions)
  // ---------------------------------------------------------------------------
  const test5 = await cdp.eval(`(async () => {
    const imgA = window.__makePngDataUrl('#1e293b', '#0f766e');
    const imgB = window.__makePngDataUrl('#f59e0b', '#be185d');

    const c1 = FluxFX.apply(document.getElementById('v05-frosted'), 'frosted-hand', { defer: false });
    const c2 = FluxFX.apply(document.getElementById('v05-brush'), 'brush-reveal', {
      defer: false,
      baseSrc: imgA,
      revealSrc: imgB,
    });
    const c3 = FluxFX.apply(document.getElementById('v05-fracture'), 'fracture-surface-reveal', {
      defer: false,
      baseSrc: imgA,
      revealSrc: imgB,
    });
    const c4 = FluxFX.apply(document.getElementById('v05-scrub'), 'motion-scrub', {
      defer: false,
      frames: [imgA, imgB],
    });

    await new Promise((r) => setTimeout(r, 350));
    const mounted = FluxFX.getStats().mounted;
    const canvases = {
      frosted: Boolean(document.querySelector('#v05-frosted canvas')),
      brush: Boolean(document.querySelector('#v05-brush canvas')),
      fracture: Boolean(document.querySelector('#v05-fracture canvas')),
      scrub: Boolean(document.querySelector('#v05-scrub canvas')),
    };

    c1(); c2(); c3(); c4();
    await new Promise((r) => setTimeout(r, 100));
    return {
      mounted,
      canvases,
      afterDestroyMounted: FluxFX.getStats().mounted,
      afterDestroyLoops: FluxFX.getStats().activeLoops,
    };
  })()`);

  const shaderWarnings = cdp.warnings.filter((w) => w.includes('[FluxFX:shader]'));

  const summary = {
    consoleErrors: cdp.errors,
    shaderWarningCount: shaderWarnings.length,
    test1,
    test2,
    test3,
    test4,
    test5,
  };
  console.log(JSON.stringify(summary, null, 2));

  const failures = [];
  if (cdp.errors.length > 0) failures.push(`Console/Runtime errors: ${cdp.errors.join(' | ')}`);

  // Test 1 assertions
  if (test1.completeFrames < 2) failures.push(`Test 1: expected >=2 complete phased frames, got ${test1.completeFrames}`);
  if (test1.interleaved !== 0) failures.push(`Test 1: read/write interleaving detected (${test1.interleaved})`);
  if (test1.postDestroyActiveLoops !== 0) failures.push(`Test 1: post-destroy activeLoops=${test1.postDestroyActiveLoops}`);

  // Test 2 assertions
  if (test2.layoutReadsDuringScroll !== 0) failures.push(`Test 2: forced layout reads during scroll=${test2.layoutReadsDuringScroll} (expected 0)`);
  if (test2.duringScrollActiveLoops <= 0) failures.push(`Test 2: activeLoops during active scroll was ${test2.duringScrollActiveLoops} (expected > 0)`);
  if (!test2.all20Transformed) failures.push('Test 2: not all 20 scroll elements received batched transform/clipPath/--var updates');
  if (test2.downDir !== 1 || test2.upDir !== -1) failures.push(`Test 2: scroll direction expected (1, -1), got (${test2.downDir}, ${test2.upDir})`);
  if (test2.midProgress <= 0.3) failures.push(`Test 2: expected midProgress > 0.3, got ${test2.midProgress}`);
  if (test2.secProgressMid <= 0) failures.push(`Test 2: expected secProgressMid > 0, got ${test2.secProgressMid}`);
  if (test2.secTopDelta < 200) failures.push(`Test 2: expected >=200px spacer shift, got ${test2.secTopDelta}px`);
  if (
    test2.secProgressBeforeSpacer <= 0.2 ||
    test2.secProgressAfterSpacer <= 0 ||
    test2.secProgressAfterSpacer >= test2.secProgressBeforeSpacer - 0.05 ||
    Math.abs(test2.secProgressAfterSpacer - test2.expectedAfterSpacer) > 0.02
  ) {
    failures.push(
      `Test 2: ScrollDriver failed to auto-refresh cached docTop after 200px spacer (before=${test2.secProgressBeforeSpacer}, after=${test2.secProgressAfterSpacer}, expected=${test2.expectedAfterSpacer})`
    );
  }
  if (!test2.postSpacerIdle || test2.postSpacerLoops !== 0) {
    failures.push(`Test 2: post-spacer refresh did not return to idle (idle=${test2.postSpacerIdle}, loops=${test2.postSpacerLoops})`);
  }
  if (!test2.settledIdle) failures.push('Test 2: scroll driver did not reach isIdle() === true');
  if (test2.settledActiveLoops !== 0) failures.push(`Test 2: settled scroll activeLoops=${test2.settledActiveLoops} (expected 0)`);
  if (!test2.restoredOk) failures.push('Test 2: destroy(true) did not restore original inline styles');
  if (test2.postDestroyLoops !== 0) failures.push(`Test 2: post-destroy activeLoops=${test2.postDestroyLoops}`);

  // Test 3 assertions
  if (Math.abs(test3.actualDuration - test3.expectedDuration) > 0.002) {
    failures.push(`Test 3: timeline relative offset '-=0.08' duration mismatch (${test3.actualDuration} vs ${test3.expectedDuration})`);
  }
  if (!test3.midPlaying || test3.midActiveLoops <= 0 || test3.midProgress <= 0 || test3.midProgress >= 1) {
    failures.push(`Test 3: timeline not actively mid-flight (midPlaying=${test3.midPlaying}, midActiveLoops=${test3.midActiveLoops}, midProgress=${test3.midProgress})`);
  }
  if (test3.completed < 1) failures.push('Test 3: timeline onComplete did not fire');
  if (!test3.completedIdle || test3.completedLoops !== 0) {
    failures.push(`Test 3: timeline did not sleep on complete (idle=${test3.completedIdle}, loops=${test3.completedLoops})`);
  }
  if (
    !test3.finalTransform.includes('translate3d(0px, 0px, 0px)') ||
    !test3.finalTransform.includes('scale(1)') ||
    !test3.finalTransform.includes('rotate(8deg)') ||
    test3.finalOpacity !== '1'
  ) {
    failures.push(`Test 3: unexpected composed final styles (${test3.finalTransform}, opacity=${test3.finalOpacity})`);
  }
  if (!test3.seekIdle || test3.seekTransform === test3.finalTransform) {
    failures.push(`Test 3: seek() failed (seekIdle=${test3.seekIdle}, seekTransform=${test3.seekTransform})`);
  }
  if (!test3.pausedIdle || test3.pausedLoops !== 0) {
    failures.push(`Test 3: pause() failed to sleep (pausedIdle=${test3.pausedIdle}, pausedLoops=${test3.pausedLoops})`);
  }
  if (test3.reversedTime !== 0 || !test3.reversedIdle || test3.reversedLoops !== 0) {
    failures.push(`Test 3: reverse() failed to settle at 0 (time=${test3.reversedTime}, idle=${test3.reversedIdle}, loops=${test3.reversedLoops})`);
  }
  if (!test3.restoredAfterDestroy) failures.push('Test 3: timeline.destroy(true) failed to restore inline styles');
  if (!test3.toDone || !test3.toIdle || test3.toLoops !== 0 || !test3.toTransform.includes('30px')) {
    failures.push(`Test 3: fx.to() failed (done=${test3.toDone}, idle=${test3.toIdle}, loops=${test3.toLoops}, tf=${test3.toTransform})`);
  }

  // Test 4 assertions
  if (!test4.sawPressed || !test4.inRange || test4.ptrEndX < 0.7 || test4.ptrEndY < 0.7) {
    failures.push(`Test 4: pointer normalization failed (sawPressed=${test4.sawPressed}, inRange=${test4.inRange}, end=[${test4.ptrEndX},${test4.ptrEndY}])`);
  }
  if (!test4.ptrIdle || test4.ptrSettledLoops !== 0) {
    failures.push(`Test 4: pointer driver failed to sleep (idle=${test4.ptrIdle}, loops=${test4.ptrSettledLoops})`);
  }
  if (test4.springActiveLoops <= 0 || test4.springMidLoops <= 0) {
    failures.push(`Test 4: spring did not report activeLoops > 0 while animating (start=${test4.springActiveLoops}, mid=${test4.springMidLoops})`);
  }
  if (Math.abs(test4.springVal - 1) > 0.005 || !test4.springIdle || test4.springLoops !== 0) {
    failures.push(`Test 4: spring failed to converge/sleep (val=${test4.springVal}, idle=${test4.springIdle}, loops=${test4.springLoops})`);
  }
  if (!test4.customShaderSpeedDelivered || !test4.customShaderTintDelivered) {
    failures.push(`Test 4: custom { setUniform } target did not receive expected uniforms (speed=${test4.customShaderSpeedDelivered}, tint=${test4.customShaderTintDelivered})`);
  }
  if (!test4.auroraMounted || !test4.auroraUsedWorker || !test4.workerReceivedSpeed25 || !test4.workerReceivedIntensity16) {
    failures.push(
      `Test 4: OffscreenWorker aurora uniform delivery failed (mounted=${test4.auroraMounted}, worker=${test4.auroraUsedWorker}, uSpeed=${test4.workerReceivedSpeed25}, uIntensity=${test4.workerReceivedIntensity16})`
    );
  }
  if (!test4.mainGlReceivedTheme1 || test4.postAuroraLoops !== 0) {
    failures.push(`Test 4: main-thread WebGL2 uniform delivery or cleanup failed (uTheme=${test4.mainGlReceivedTheme1}, loops=${test4.postAuroraLoops})`);
  }
  if (shaderWarnings.length !== 1) {
    failures.push(`Test 4: expected exactly 1 non-WebGL shader warning, got ${shaderWarnings.length}`);
  }

  // Test 5 assertions
  if (test5.mounted !== 4 || !test5.canvases.frosted || !test5.canvases.brush || !test5.canvases.fracture || !test5.canvases.scrub) {
    failures.push(`Test 5: v0.5.0 effects failed to mount cleanly (${JSON.stringify(test5)})`);
  }
  if (test5.afterDestroyMounted !== 0 || test5.afterDestroyLoops !== 0) {
    failures.push(`Test 5: v0.5.0 cleanup leak (mounted=${test5.afterDestroyMounted}, loops=${test5.afterDestroyLoops})`);
  }

  ws.close();
  chrome.kill();
  server.close();
  setTimeout(() => {
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }, 250);

  if (failures.length > 0) {
    console.error('\nFAILED ASSERTIONS:\n- ' + failures.join('\n- '));
    process.exit(1);
  }
  console.log('\nALL FLUXFX v1.0 MILESTONE 1 QA ASSERTIONS PASSED!');
} catch (err) {
  console.error(err);
  chrome.kill();
  server.close();
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  process.exit(1);
}

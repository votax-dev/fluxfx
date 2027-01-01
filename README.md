# FluxFX

<p align="left">
  <a href="https://www.npmjs.com/package/@votax572002/fluxfx"><img src="https://img.shields.io/npm/v/@votax572002/fluxfx?color=10b981&label=npm&style=flat-square" alt="npm version" /></a>
  <a href="https://fluxfx.js.org/docs/guides/htmx-alpine/"><img src="https://img.shields.io/badge/auto--lazy%20loader-2.38%20KB%20gzip-10b981?style=flat-square" alt="Smart Auto-Lazy Loader 2.38 KB gzipped" /></a>
  <img src="https://img.shields.io/badge/dependencies-0-0ea5e9?style=flat-square" alt="Zero external dependencies" />
  <img src="https://img.shields.io/badge/idle%20CPU-0%25%20when%20settled-10b981?style=flat-square" alt="0% idle CPU when settled" />
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/license-MIT-22c55e?style=flat-square" alt="MIT License" /></a>
</p>

**Native CSS handles static keyframes. FluxFX handles everything CSS still can't — real-time pointer physics, interruptible 120Hz springs, and WebGL2 shaders (with zero-copy video textures) — across HTML, HTMX, Alpine.js, React, Next.js, Astro, and WordPress with 0 lines of custom JS to write.**

> **100% MIT Licensed** — Safe to embed in SaaS, Visual Builders & Commercial Themes. Zero external dependencies. 0% idle CPU when settled or off-viewport.

<p align="center">
  <a href="https://fluxfx.js.org/docs/blocks/">
    <img src="docs/assets/fluxfx-preview.gif" alt="FluxFX live motion preview: WebGL2 Brush Reveal, Ripped-Paper Fracture Reveal, and 3D Frosted Hand" width="760" />
  </a>
</p>

<p align="center">
  <a href="https://fluxfx.js.org/docs/blocks/"><strong>Copy-Paste UI Blocks (5 Free)</strong></a> ·
  <a href="https://fluxfx.js.org/docs/effects/"><strong>All 21 Effects</strong></a> ·
  <a href="https://fluxfx.js.org/docs/guides/htmx-alpine/"><strong>HTMX &amp; 2.38 KB Loader</strong></a> ·
  <a href="https://fluxfx.js.org/docs/wordpress/"><strong>WordPress Plugin</strong></a> ·
  <a href="https://codepen.io/collection/xejNko"><strong>Live CodePen Collection</strong></a>
</p>

---

- **21 Built-in Effects:**
  - **WebGL2 Shaders (10):** `aurora`, `liquid-metal`, `fluid`, `ink`, `aetheria`, `prism-3d`, `brush-reveal`, `fracture-surface-reveal`, `face-react`, `starfield-warp`
  - **Zero-WebGL DOM Motion Primitives (11):** `pendulum`, `tilt-3d`, `magnetic`, `depth-carousel`, `motion-scrub`, `card-stack`, `card-reveal`, `typewriter`, `count-up`, `flip-card`, `frosted-hand`
- **Declarative API:** Attach 120Hz springs, pointer physics, and WebGL2 shaders in 1 HTML `data-fx` attribute (**0 lines of custom JS to write**), or use typed React components, `useFX`, Astro helpers, Web Components, and the dedicated WordPress plugin.
- **New in `v1.0.0` — Unified "Animate Anything" Engine:**
  - **Two-Phase Read/Write Signal Runtime (`@votax572002/fluxfx/core`, `14.47 KB` gz, `0 KB` WebGL2):** Drive DOM transforms (`fx.dom`), custom/built-in shader uniforms (`fx.shader`), timelines (`fx.timeline`, `fx.to`), and springs (`fx.spring`) from shared passive scroll (`fx.scroll`) and pointer (`fx.pointer`) signals with zero forced reflows and `0%` idle CPU auto-sleep.
  - **Mobile-First Video Scrub Engine (`@votax572002/fluxfx/video`, `6.78 KB` gz, `0 KB` WebGL2):** Single-flight seek gate, `500ms` watchdog, zero snap-back direction filter, GOP keyframe turbo, iOS-safe mirror `<canvas>`, zero-flash startup probes, and live EWMA seek-latency tiering (plus `scripts/encode-scrub-video.mjs` FFmpeg ladder CLI).
  - **Single-Context `SharedWebGLStage` & Unified Budget (`fx.stage` / `sharedStage: true`):** Render 16+ simultaneous WebGL2 shader cards inside **1** WebGL2 context using `gl.SCISSOR_TEST`, viewport frustum culling, cached `uBorderRadius`, `webglcontextlost` recovery, automatic fallback routing near browser context caps, and unified context accounting across `WebGLQuad`, `SharedWebGLStage`, and `frosted-hand` (with live 2D Canvas fallback).
- **Zero-Copy Video Textures:** Run live `<video>` / `.mp4` / `.webm` layers inside `brush-reveal` and `fracture-surface-reveal` using GPU-probed `texStorage2D` + `texSubImage2D`, `requestVideoFrameCallback` + `seeked` frame pacing, `1.2M` pixel video canvas capping, `32×18` CPU mask-coverage decode gating, dual-video Proportional PLL sync, Split-Atlas (`side-by-side` / `top-bottom` with optional `atlasGutter`), and Rec.709 monochrome-to-color `lumaReveal`.
- **Production Safeguards:** Explicit cleanup helpers, `prefers-reduced-motion` static fallbacks, `IntersectionObserver` viewport pausing, `OffscreenCanvas` Web Workers (with Safari/iOS main-thread fallback), `PerformanceGuard`, and `0%` idle CPU when settled or off-viewport.

## Copy-Paste UI Blocks (Ready-Made Sections)

Need everyday production sections without writing custom animation boilerplate? Grab **5 ready-made HTML, HTMX, and React blocks** at **[fluxfx.js.org/docs/blocks/](https://fluxfx.js.org/docs/blocks/)**:

1. **SaaS Hero + Live Count-Up KPI Strip** (`typewriter` + `magnetic` + `count-up` · `0 KB` WebGL2)
2. **Interactive Pricing Cards + Billing Toggle** (`tilt-3d` glare + `magnetic` CTAs · `~9.65 KB` tree-shaken)
3. **HTMX Live Product Grid** (zero-leak `htmx:afterSwap` auto-hydration on `tilt-3d` + `card-reveal`)
4. **3D Feature Showcase Deck + Quick FAQ** (zero-WebGL `depth-carousel` + `<details>`)
5. **Zero-Copy Video & Image X-Ray Reveal** (`brush-reveal` Dissolve, Split Compare & Rec.709 `lumaReveal`)

## Install

```bash
npm install @votax572002/fluxfx
```

React is an optional peer dependency (`>=18`). Install it separately when using `@votax572002/fluxfx/react`:

```bash
npm install react
```

## Exact Measured Bundle Sizes (`v1.0.0`)

Measured automatically during `npm run build` (`scripts/report-sizes.mjs`, `gzip -c` level 6). Zero external runtime dependencies.

| Entry Point / Target | Output File(s) | Minified | Gzipped | Scope |
| :--- | :--- | ---: | ---: | :--- |
| **Smart Auto-Lazy Loader (`@votax572002/fluxfx/loader`)** | `dist/fluxfx-loader.min.js` | `5.88 KB` | **`2.38 KB`** | Scans `[data-fx]`, `300px` `IntersectionObserver`, throttled `MutationObserver` + HTMX/Livewire/Astro hooks |
| **Core Engine + Unified Signals (`@votax572002/fluxfx/core`)** | `dist/core.js` (+ shared core) | `33.19 KB` | **`14.47 KB`** | `0 KB` WebGL2 — `FluxEngine`, two-phase `CentralizedTicker`, `fx.scroll`, `fx.pointer`, `fx.spring`, `fx.timeline`, `fx.dom`, `fx.shader`, `fx.bind` |
| **Mobile Video Scrub Subpath (`@votax572002/fluxfx/video`)** | `dist/video.js` | `16.26 KB` | **`6.78 KB`** | `0 KB` WebGL2 — standalone mobile-first `fx.video()` target sharing `CentralizedTicker` |
| **Individual DOM Effects (`@votax572002/fluxfx/effects/*`)** | `dist/effects/<slug>.js` | `0.14–59.64 KB` | **`0.11–19.39 KB`** | `0 KB` WebGLQuad/Worker (`magnetic`: `0.97 KB` gz, `tilt-3d`: `1.52 KB` gz, `card-reveal`: `1.63 KB` gz) |
| **Lazy DOM Physics Chunk** *(0 KB WebGL2)* | `dist/chunks/fluxfx-dom.js` (+ engine core) | `54.74 KB` | **`19.26 KB`** | DOM-only pages via Smart Loader (`21.64 KB` gz w/ loader) — **never downloads WebGL2** |
| **Lazy WebGL2 Core Chunk** | `dist/chunks/fluxfx-webgl.js` (+ core, `WebGLQuad` & `SharedWebGLStage`) | `199.31 KB` | **`53.18 KB`** | Base shaders + `WebGLQuad` + `SharedWebGLStage`; heavy shaders lazy-fetch at `8.09–14.38 KB` gz |
| **Tree-Shakeable Category Barrels** | `@votax572002/fluxfx/dom` / `@votax572002/fluxfx/webgl` | `160.1 / 291.5 KB` | **`51.73 / 79.85 KB`** | Un-shaken full DOM (11) / WebGL2 (10 + `SharedWebGLStage`) barrels; unused effects tree-shake cleanly |
| **Custom Element (`@votax572002/fluxfx/elements`)** | `dist/elements.js` | `45.49 KB` | **`16.32 KB`** | Standalone `<flux-pendulum>` DOM Web Component |
| **Full Core / CDN / Astro** | `dist/index.js`, `dist/fluxfx.min.js`, `dist/astro.js` | `483.5–484.3 KB` | **`145.0–145.1 KB`** | All 21 effects + `fx.*` signals + `fx.video` + `SharedWebGLStage` + zero-copy video textures |
| **Full React Entry (`@votax572002/fluxfx/react`)** | `dist/react.js` | `502.93 KB` | **`150.28 KB`** | Typed components for all 21 effects + `useFX` (`'use client'`) |

## Animate Anything (`v1.0.0` Unified Signals + Single-Context WebGL Stage)

Drive DOM motion, scrubbed video, and custom or built-in WebGL2 shaders on a single shared scissor canvas from one passive scroll signal — with zero forced reflows and automatic `0%` idle CPU sleep once settled:

```ts
import { fx } from '@votax572002/fluxfx';

// Mount custom or built-in shaders onto the single shared WebGL2 context
const slot = fx.stage.mount('#shader-card', {
  continuous: false,
  fragmentShader: `#version 300 es
    precision highp float;
    in vec2 vUv;
    out vec4 fragColor;
    uniform float uProgress;
    void main() { fragColor = vec4(vUv.x * uProgress, 0.35, 0.85, 1.0); }
  `,
});

const scroll = fx.scroll('#hero', { smooth: true });
const binding = fx.bind(scroll, [
  fx.dom('#hero-title', { y: [0, -80], opacity: [1, 0.35] }),
  fx.video('#hero-video', { fps: 30, renderMode: 'auto' }),
  fx.shader('#shader-card', { uProgress: [0, 1] }),
]);

// Clean teardown returns activeLoops & activeContexts to 0
// binding.destroy(); scroll.destroy(); slot.destroy();
```

Or enable the shared single-context scissor stage declaratively on any single-pass WebGL2 effect (`aurora`, `liquid-metal`, `prism-3d`, `starfield-warp`) with one attribute:

```html
<div data-fx="aurora" data-fx-shared-stage="true" style="height: 360px;"></div>
```

## Zero-Copy Video Textures (`v1.0.0`)

Both `brush-reveal` and `fracture-surface-reveal` accept live `.mp4`/`.webm` URLs, child `<video>` elements, or `{ type: 'video', src, poster }` descriptors directly on `WebGLQuad`:

- **Zero-Copy Driver Path & `rVFC` Pacing:** Keeps `UNPACK_FLIP_Y_WEBGL = 0` and `UNPACK_PREMULTIPLY_ALPHA_WEBGL = 0`, allocates immutable `gl.texStorage2D(RGBA8)` once, streams frames via `gl.texSubImage2D`, and paces settled draws strictly to decoded `requestVideoFrameCallback` frames (e.g. 29 uploads / 29 draws on a 60Hz display — ~50–75% lower GPU fill-rate).
- **Analytical Mask-Coverage Gating:** Hidden Layer B videos remain paused with `0` GPU uploads until the first brush stroke or paper tear; Layer A auto-pauses on full reveal.
- **Dual-Video PLL Sync & Single-Stream Modes:** Smooth `0.92–1.08×` playback-rate PLL lock for two separate videos, `videoLayout="side-by-side" | "top-bottom"` for 0ms single-decoder Split-Atlas reveals, and `lumaReveal="true"` for Rec.709 monochrome-to-color reveals.

```html
<!-- Image -> Video Brush Reveal (Layer B pauses at 0 GPU uploads until brushed) -->
<div data-fx="brush-reveal"
     data-fx-base-src="/poster.webp"
     data-fx-reveal-src="/product-reel.mp4"
     data-fx-auto-peek="false"
     style="height: 440px;"></div>

<!-- Single-Video Rec.709 Monochrome -> Color Paper Tear -->
<div data-fx="fracture-surface-reveal"
     data-fx-base-src="/cinema-color.mp4"
     data-fx-video-poster="/cinema-poster.webp"
     data-fx-luma-reveal="true"
     style="height: 440px;"></div>

<script defer src="https://cdn.jsdelivr.net/npm/@votax572002/fluxfx@1.0.0/dist/fluxfx-loader.min.js"></script>
```

Inspect live video telemetry at any time with `FluxFX.getVideoStats(el)` (`videoSlots`, `uploadCount`, `drawCount`, `pausedSlots`, `playingSlots`, `pllErrorMs`, `pllRate`).

## Tree-Shaking / Minimal Bundle Import (`0 KB` WebGL2)

For Vite, Next.js, and Astro apps that only need signals, scrubbed video, or 1–2 effects, import modular subpaths (`@votax572002/fluxfx/core`, `@votax572002/fluxfx/video`, and `@votax572002/fluxfx/effects/*`) instead of the full barrel. Your bundler ships **0 KB of WebGL2** for DOM and video-only routes:

```ts
import { FluxFX, fx } from '@votax572002/fluxfx/core';
import { createVideoTarget } from '@votax572002/fluxfx/video';
import { magneticEffect } from '@votax572002/fluxfx/effects/magnetic';
import { tilt3dEffect } from '@votax572002/fluxfx/effects/tilt-3d';

FluxFX.register(magneticEffect).register(tilt3dEffect);
FluxFX.init(); // 0 KB WebGL2 (/core: 14.47 KB gz, /video: 6.78 KB gz, magnetic: 0.97 KB gz)
```

You can also import named plugins directly from `@votax572002/fluxfx/dom` or `@votax572002/fluxfx/webgl` — unused effects tree-shake out automatically.

## Quick start: HTML, HTMX & Alpine.js (2.38 KB Smart Auto-Lazy Loader)

Drop `fluxfx-loader.min.js` once and mark elements with `data-fx`. DOM-only pages never download WebGL2, offscreen heavy shaders wait until within `300px` of the viewport, and dynamically swapped HTMX (`htmx:afterSwap` / `htmx:afterSettle`), Alpine.js (`x-if`), Livewire (`livewire:navigated`), and Astro (`astro:page-load`) HTML auto-hydrates and cleans up removed nodes automatically with **0 lines of custom JS**.

```html
<section data-fx="aurora" data-fx-speed="1" style="min-height: 60vh">
  <h1>Interactive hero</h1>
</section>

<button hx-get="/card" hx-target="#slot" data-fx="magnetic">Load Card</button>
<div id="slot"></div>

<script defer src="https://cdn.jsdelivr.net/npm/@votax572002/fluxfx@1.0.0/dist/fluxfx-loader.min.js"></script>
```

Prefer a single file with all 21 effects pre-bundled? Load `dist/fluxfx.min.js` instead. See the [HTMX, Alpine.js & Smart Loader guide](https://fluxfx.js.org/docs/guides/htmx-alpine/).

## Quick start: React & Next.js

```tsx
'use client';

import { Aurora, Magnetic } from '@votax572002/fluxfx/react';

export function Hero() {
  return (
    <Aurora style={{ minHeight: '60vh', padding: '3rem' }}>
      <h1>Interactive hero</h1>
      <Magnetic strength={0.35}>
        <button type="button">Explore</button>
      </Magnetic>
    </Aurora>
  );
}
```

In Next.js App Router, mount FluxFX inside a Client Component (`'use client'`). See the [React and Next.js guide](https://fluxfx.js.org/docs/guides/react-nextjs/).

## Quick start: JavaScript API

```ts
import { FluxFX } from '@votax572002/fluxfx';

const element = document.querySelector<HTMLElement>('#hero');

if (element) {
  const cleanup = FluxFX.apply(element, 'aurora', {
    speed: 1.1,
    quality: 'medium',
    colors: ['#4f46e5', '#06b6d4', '#a855f7'],
  });

  // Call cleanup() when the element is removed.
}
```

`FluxFX.apply()` returns a cleanup function. The engine also exposes `init()`, `scan()`, `update()`, `destroyElement()`, `pruneDisconnected()`, `startAutoObserve()`, `destroyAll()`, `register()`, `getStats()`, and `getVideoStats()`.

For a small declarative scene schema covering selected effects, see [Declarative scenes (PoC)](docs/reference/declarative-scenes.md).

## Documentation

- [Copy-Paste UI Blocks (5 Free Sections)](https://fluxfx.js.org/docs/blocks/)
- [Getting started](https://fluxfx.js.org/docs/getting-started/)
- [All 21 effects gallery](https://fluxfx.js.org/docs/effects/)
- [HTMX, Alpine.js & Smart Loader guide](https://fluxfx.js.org/docs/guides/htmx-alpine/)
- [HTML and CDN guide](https://fluxfx.js.org/docs/guides/html/)
- [React and Next.js guide](https://fluxfx.js.org/docs/guides/react-nextjs/)
- [Astro guide](https://fluxfx.js.org/docs/guides/astro/)
- [WordPress Plugin (Gutenberg, Elementor, Bricks)](https://fluxfx.js.org/docs/wordpress/)
- [Engine API](https://fluxfx.js.org/docs/api/)
- [Architecture](https://fluxfx.js.org/docs/architecture/)
- [Examples](https://fluxfx.js.org/docs/examples/)

Machine-readable documentation and the coding-agent skill are in [`docs/`](https://github.com/votax-dev/fluxfx/tree/main/docs), including [`llms.txt`](https://github.com/votax-dev/fluxfx/blob/main/docs/llms.txt) and the [FluxFX skill](https://github.com/votax-dev/fluxfx/blob/main/docs/skills/fluxfx/SKILL.md).

## Browser support and honest performance notes

- WebGL shader effects require WebGL2. DOM motion primitives create zero WebGL contexts.
- Worker rendering uses `OffscreenCanvas` when supported and falls back cleanly to the main thread on Safari/iOS or restricted environments.
- One shared `requestAnimationFrame` ticker drives active DOM physics and sleeps at `0%` idle CPU when settled, hidden, or scrolled out of the viewport.
- Actual frame pacing depends on device GPU, browser, effect complexity, and page workload — test on your target devices and keep core content readable when `prefers-reduced-motion` is enabled.
- FluxFX is a client-side visual animation engine with zero runtime dependencies and zero AI API calls.

## License & Project links

**MIT License** — free and safe to embed in commercial websites, SaaS products, visual builders, and client themes.

- [Documentation](https://fluxfx.js.org/)
- [Copy-Paste UI Blocks](https://fluxfx.js.org/docs/blocks/)
- [GitHub repository](https://github.com/votax-dev/fluxfx)
- [npm package](https://www.npmjs.com/package/@votax572002/fluxfx)
- [CodePen collection](https://codepen.io/collection/xejNko)

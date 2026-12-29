# FluxFX

**Native CSS handles static keyframes. FluxFX handles everything CSS still can't — real-time pointer physics, interruptible 120Hz springs, and WebGL2 shaders — across HTML, HTMX, Alpine.js, React, Next.js, Astro, and WordPress with 0 lines of custom JS to write.**

> **100% MIT Licensed** — Safe to embed in SaaS, Visual Builders & Commercial Themes. Zero external dependencies. 0% idle CPU when settled or off-viewport.

- **21 Built-in Effects:**
  - **WebGL2 Shaders (10):** `aurora`, `liquid-metal`, `fluid`, `ink`, `aetheria`, `prism-3d`, `brush-reveal`, `fracture-surface-reveal`, `face-react`, `starfield-warp`
  - **Zero-WebGL DOM Motion Primitives (11):** `pendulum`, `tilt-3d`, `magnetic`, `depth-carousel`, `motion-scrub`, `card-stack`, `card-reveal`, `typewriter`, `count-up`, `flip-card`, `frosted-hand`
- **Declarative API:** Picks up where Native CSS stops — attach 120Hz springs, pointer physics, and WebGL2 shaders in 1 HTML `data-fx` attribute (**0 lines of custom JS to write**), or use typed React components, `useFX`, Astro helpers, Web Components, and the dedicated WordPress plugin.
- **Production Safeguards:** Explicit cleanup helpers, `prefers-reduced-motion` static fallbacks, `IntersectionObserver` viewport pausing, `OffscreenCanvas` Web Workers (with Safari/iOS main-thread fallback), `PerformanceGuard`, and `0%` idle CPU when settled or off-viewport.

## Install

```bash
npm install @votax572002/fluxfx
```

React is an optional peer dependency (`>=18`). Install it separately when using `@votax572002/fluxfx/react`:

```bash
npm install react
```

## Exact Measured Bundle Sizes (`v0.3.0`)

Measured automatically during `npm run build` (`scripts/report-sizes.mjs`, `gzip -c` level 6). Zero external runtime dependencies.

| Entry Point / Target | Output File(s) | Minified | Gzipped | Scope |
| :--- | :--- | ---: | ---: | :--- |
| **Smart Auto-Lazy Loader (`@votax572002/fluxfx/loader`)** | `dist/fluxfx-loader.min.js` | `5.88 KB` | **`2.38 KB`** | Scans `[data-fx]`, `300px` `IntersectionObserver`, throttled `MutationObserver` + HTMX/Livewire/Astro hooks |
| **Tree-Shaken Core + 1–2 DOM Effects** *(esbuild verified)* | `@votax572002/fluxfx/core` + `/effects/magnetic` (+ `tilt-3d`) | `26.2–29.9 KB` | **`8.46–9.50 KB`** | Bundler-shaken app output (`0 KB` WebGL2; `/core` alone: `9.70 KB` gz, `magnetic`: `0.97 KB` gz, `tilt-3d`: `1.52 KB` gz) |
| **Lazy DOM Physics Chunk** *(0 KB WebGL2)* | `dist/chunks/fluxfx-dom.js` (+ engine core) | `64.73 KB` | **`20.86 KB`** | DOM-only pages via Smart Loader (`23.24 KB` gz w/ loader) — **never downloads WebGL2** |
| **Lazy WebGL2 Core Chunk** | `dist/chunks/fluxfx-webgl.js` (+ core & `WebGLQuad`) | `165.16 KB` | **`43.30 KB`** | Base shaders + `WebGLQuad` (`45.68 KB` gz w/ loader); heavy shaders fetch at `5.71–14.37 KB` gz |
| **Tree-Shakeable Category Barrels** | `@votax572002/fluxfx/dom` / `@votax572002/fluxfx/webgl` | `155.6 / 233.1 KB` | **`49.96 / 62.76 KB`** | Un-shaken full DOM (11) / WebGL2 (10) barrels; named imports tree-shake unused effects (`sideEffects: false`) |
| **Custom Element (`@votax572002/fluxfx/elements`)** | `dist/elements.js` | `54.11 KB` | **`17.34 KB`** | Standalone `<flux-pendulum>` DOM Web Component |
| **Full Core / CDN / Astro** | `dist/index.js`, `dist/fluxfx.min.js`, `dist/astro.js` | `405.5–405.8 KB` | **`118.5–118.6 KB`** | All 21 effects (10 WebGL2 + 11 DOM) + built-in zero-leak observer |
| **Full React Entry (`@votax572002/fluxfx/react`)** | `dist/react.js` | `423.93 KB` | **`123.53 KB`** | Typed components for all 21 effects + `useFX` (`'use client'`) |

## Tree-Shaking / Minimal Bundle Import (~8.5–9.5 KB gzip)

For Vite, Next.js, and Astro apps that only need 1–2 effects, import the empty core engine (`@votax572002/fluxfx/core`) plus individual effect subpaths (`@votax572002/fluxfx/effects/*`) instead of the full barrel. Your bundler ships **0 KB of WebGL2** for DOM-only effects:

```ts
import { FluxFX } from '@votax572002/fluxfx/core';
import { magneticEffect } from '@votax572002/fluxfx/effects/magnetic';
import { tilt3dEffect } from '@votax572002/fluxfx/effects/tilt-3d';

FluxFX.register(magneticEffect).register(tilt3dEffect);
FluxFX.init(); // ~9.50 KB gzipped total (0 KB WebGL2)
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

<script defer src="https://cdn.jsdelivr.net/npm/@votax572002/fluxfx/dist/fluxfx-loader.min.js"></script>
```

Prefer a single file with all 21 effects pre-bundled? Load `dist/fluxfx.min.js` instead. See the [HTMX, Alpine.js & Smart Loader guide](https://fluxfx.votax.website/docs/guides/htmx-alpine/).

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

In Next.js App Router, mount FluxFX inside a Client Component (`'use client'`). See the [React and Next.js guide](https://fluxfx.votax.website/docs/guides/react-nextjs/).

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

`FluxFX.apply()` returns a cleanup function. The engine also exposes `init()`, `scan()`, `update()`, `destroyAll()`, `register()`, and `getStats()`.

For a small declarative scene schema covering selected effects, see [Declarative scenes (PoC)](docs/reference/declarative-scenes.md).

## Cursor-tracking character & 360° scrub

Use a sprite grid, video clip, or ordered frames with `motion-scrub` (`preset="gaze"` or `"product"`). Motion Scrub runs a 120Hz coupled eye-head spring with soft anatomical joint limits, `ImageBitmap` atlas pre-decoding, and `0%` idle CPU when settled.

```tsx
import { MotionScrub } from '@votax572002/fluxfx/react';

export function CharacterHero() {
  return (
    <MotionScrub
      preset="gaze"
      spriteSrc="/images/avatar-poses.jpg"
      cols={3}
      rows={3}
      frameCount={9}
      style={{ minHeight: 420, position: 'relative', overflow: 'hidden' }}
    />
  );
}
```

The HTML API uses `data-fx="motion-scrub"`; see the [Motion Scrub guide](https://fluxfx.votax.website/docs/effects/motion-scrub/) for source lists, 360° drag turntables, and touch fallback options.

For a configurable, physics-based hanging swing and Hero Q&A Wipe, use the `pendulum` DOM effect via HTML attributes, the JavaScript API, `<FluxPendulum/>` in React, or `<flux-pendulum>` from `@votax572002/fluxfx/elements`. See [the Pendulum guide](https://fluxfx.votax.website/docs/effects/pendulum/).

## Documentation

- [Getting started](https://fluxfx.votax.website/docs/getting-started/)
- [All 21 effects gallery](https://fluxfx.votax.website/docs/effects/)
- [HTMX, Alpine.js & Smart Loader guide](https://fluxfx.votax.website/docs/guides/htmx-alpine/)
- [HTML and CDN guide](https://fluxfx.votax.website/docs/guides/html/)
- [React and Next.js guide](https://fluxfx.votax.website/docs/guides/react-nextjs/)
- [Astro guide](https://fluxfx.votax.website/docs/guides/astro/)
- [WordPress Plugin (Gutenberg, Elementor, Bricks)](https://fluxfx.votax.website/docs/wordpress/)
- [Engine API](https://fluxfx.votax.website/docs/api/)
- [Architecture](https://fluxfx.votax.website/docs/architecture/)
- [Examples](https://fluxfx.votax.website/docs/examples/)

Machine-readable documentation and the coding-agent skill are in [`docs/`](https://github.com/votax-dev/fluxfx/tree/main/docs), including [`llms.txt`](https://github.com/votax-dev/fluxfx/blob/main/docs/llms.txt) and the [FluxFX skill](https://github.com/votax-dev/fluxfx/blob/main/docs/skills/fluxfx/SKILL.md).

## Browser support and honest performance notes

- WebGL shader effects require WebGL2. DOM motion primitives create zero WebGL contexts.
- Worker rendering uses `OffscreenCanvas` when supported and falls back cleanly to the main thread on Safari/iOS or restricted environments.
- One shared `requestAnimationFrame` ticker drives active DOM physics and sleeps at `0%` idle CPU when settled, hidden, or scrolled out of the viewport.
- Actual frame pacing depends on device GPU, browser, effect complexity, and page workload — test on your target devices and keep core content readable when `prefers-reduced-motion` is enabled.
- FluxFX is a client-side visual animation engine with zero runtime dependencies and zero AI API calls.

## License & Project links

**MIT License** — free and safe to embed in commercial websites, SaaS products, visual builders, and client themes.

- [Documentation](https://fluxfx.votax.website/)
- [GitHub repository](https://github.com/votax-dev/fluxfx)
- [npm package](https://www.npmjs.com/package/@votax572002/fluxfx)
- [CodePen collection](https://codepen.io/collection/xejNko)

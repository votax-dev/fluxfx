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

## Exact Measured Bundle Sizes (`v0.1.10`)

Measured directly from `npm run build` output in `dist/` using `gzip -c` (level 6). Zero external runtime dependencies.

| Entry Point / Target | Output File(s) | Minified | Gzipped | Scope |
| :--- | :--- | ---: | ---: | :--- |
| **Modular DOM-Only** *(WordPress / Code-Split)* | `dist/wp-modular/` (`fluxfx-runtime` + core + `magnetic` or `tilt-3d`) | `34.9–36.4 KB` | **`12.5–13.0 KB`** | 0 KB WebGL2 downloaded; loader shell is `3.5 KB` gz |
| **Custom Element (`@votax572002/fluxfx/elements`)** | `dist/elements.js` | `51.6 KB` | **`16.6 KB`** | Standalone `<flux-pendulum>` DOM Web Component |
| **Modular Single WebGL2 Shader** *(Code-Split)* | `dist/wp-modular/` (`fluxfx-runtime` + core + `WebGLQuad` + `aurora` / `brush-reveal`) | `137.4–159.1 KB` | **`38.4–44.5 KB`** | Loads shared `WebGLQuad` (`24.8 KB` gz) + active shader only |
| **Full Core ESM (`@votax572002/fluxfx`)** | `dist/index.js` | `402.9 KB` | **`117.2 KB`** | Full engine with all 21 effects (10 WebGL2 + 11 DOM) registered |
| **Full CDN IIFE (`@votax572002/fluxfx/cdn`)** | `dist/fluxfx.min.js` | `403.2 KB` | **`117.3 KB`** | Drop-in script tag; auto-initializes `[data-fx]` on DOM ready |
| **Astro Helper (`@votax572002/fluxfx/astro`)** | `dist/astro.js` | `403.3 KB` | **`117.3 KB`** | SSR-safe `initFluxAstro()` + full 21-effect engine |
| **React Entry (`@votax572002/fluxfx/react`)** | `dist/react.js` | `421.4 KB` | **`122.2 KB`** | Typed components for all 21 effects + `useFX` (`'use client'`) |

## Quick start: HTML, HTMX & Alpine.js (0 lines of custom JS)

Load the deferred CDN bundle and add a `data-fx` attribute. FluxFX mounts progressively after hydration without hiding server-rendered HTML.

```html
<section data-fx="aurora" data-fx-speed="1" style="min-height: 60vh">
  <h1>Interactive hero</h1>
</section>

<script defer src="https://cdn.jsdelivr.net/npm/@votax572002/fluxfx/dist/fluxfx.min.js"></script>
```

For a self-hosted setup, serve `dist/fluxfx.min.js` from the installed package.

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

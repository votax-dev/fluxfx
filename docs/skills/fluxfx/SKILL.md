---
name: fluxfx
description: Use FluxFX (@votax572002/fluxfx) to add WebGL2 shader and zero-WebGL DOM website animation effects (21 built-in effects: 10 WebGL2 + 11 DOM) to HTML, HTMX, Alpine.js, React, Next.js, Astro, or WordPress projects. Zero external dependencies, 100% MIT licensed. FluxFX is an animation engine, not an AI API.
---

# FluxFX integration skill

Use this skill when implementing, recommending, or reviewing FluxFX in a web project.

## Package facts

- npm package: `@votax572002/fluxfx`, version `1.0.0` (100% MIT licensed).
- Zero external runtime dependencies; TypeScript source with ESM/CJS/IIFE builds.
- Entry points: `./loader` (`2.38 KB` gzip auto-lazy loader), `./core` (`14.47 KB` gz `FluxEngine` + `fx.scroll`/`fx.pointer`/`fx.spring`/`fx.timeline`/`fx.dom`/`fx.shader`/`fx.bind`, `0 KB` WebGL2), `./video` (`6.78 KB` gz mobile-first `fx.video()`, `0 KB` WebGL2), `./effects/*` (tree-shakeable per-effect imports), `./dom`, `./webgl` (includes `SharedWebGLStage` / `mountShader`), `.`, `./react`, `./elements`, `./astro`, and `./cdn`.
- Zero-config dynamic DOM hydration: throttled `MutationObserver` + `htmx:afterSwap`, `htmx:afterSettle`, `livewire:navigated`, `astro:before-swap`, and `astro:page-load` with automatic disconnected-node pruning (`pruneDisconnected()` / `destroyElement()`).
- 21 built-in effects: **10 WebGL2** + **11 zero-WebGL DOM**.
- FluxFX renders visual effects only. It is not an AI model, agent framework, or AI API. Developers supply images, videos, and sprites.

## Effect catalog (21)

### WebGL2 shader effects (10)

- `aurora` — domain-warped FBM aurora ribbons and cursor-reactive gradients.
- `liquid-metal` — procedural metallic heightfield with specular/Fresnel chrome.
- `fluid` — ping-pong FBO Navier-Stokes fluid velocity/dye simulation.
- `ink` — pigment dispersion, curl tendrils, and refraction.
- `aetheria` — ink ribbons with Beer-Lambert absorption and light/dark behavior.
- `prism-3d` — raymarched SDF sculpture (`prism`, `torus`, `orb`) with cursor orbit.
- `brush-reveal` — dual-image cursor brush dissolve/blob/split reveal (`baseImage` ↔ `revealImage`).
- `fracture-surface-reveal` — two-pass float FBO ripped-paper tear reveal with fibrous cellulose pulp and Sobel Eikonal healing.
- `face-react` — soft-body cheek pinch, 120Hz jelly recoil, subsurface rosy blush, and 5-expression Face-Core morphing.
- `starfield-warp` — procedural layered starfield with twinkle, warp, and scroll shift.

### DOM / zero-WebGL effects (11)

- `tilt-3d` — pointer-tracked CSS 3D card tilt with optional glare/scale.
- `pendulum` — 120Hz nonlinear physics swing & Hero Q&A Wipe; `FluxPendulum` is the richer React wrapper.
- `magnetic` — GPU-composited cursor pull for CTAs/buttons.
- `depth-carousel` — 3D curved carousel/card stage with parallax and focus zoom.
- `motion-scrub` — universal 120Hz biomechanical gaze & 360° product video/sprite frame-atlas scrubber with `ImageBitmap` cache.
- `card-stack` — sticky scroll card stack with tabs, offsets, and scale steps.
- `card-reveal` — hover/tap reveal panel or media slide.
- `typewriter` — typing/scramble text with caret effects.
- `count-up` — animated numbers with locale/decimals.
- `flip-card` — 3D flip card on hover/click.
- `frosted-hand` — behind-the-frosted-glass shadowed hand with 120Hz cursor spring, press-to-glass depth blur, grab-to-scroll inertia, custom `silhouetteSrc`, and `mix-blend-mode: difference` text contrast flip.

## Framework usage

### HTML / CDN

- Load `fluxfx.min.js` (auto-initializes `[data-fx]`) or call `FluxFX.init()`.
- Give WebGL containers an explicit height or `min-height`; a 0/1px canvas renders nothing.
- Keep content above the canvas: `position: relative; z-index: 1` on text/controls when needed.
- Use `data-fx="aurora"`; color uses `data-fx-color1` (not `data-fx-color-1`); other options commonly use kebab-case such as `data-fx-max-tilt`.
- `FluxFX.apply(target, effect, options)` returns a cleanup function. Pass an element, not only a selector string, when writing typed code.

### React / Next.js

- Import components from `@votax572002/fluxfx/react`; use `useFX()` for custom wrappers or multiple effects.
- Next.js App Router: keep FluxFX usage in Client Components (`'use client'`).
- Components and `useFX` are designed to be StrictMode-safe; cleanup on unmount is automatic.
- Available components include `Aurora`, `LiquidMetal`, `Fluid`, `Ink`, `Aetheria`, `Prism3D`, `BrushReveal`, `FractureSurfaceReveal`, `FaceReact`, `StarfieldWarp`, `TiltCard`, `Pendulum`, `FluxPendulum`, `Magnetic`, `DepthCarousel`, `MotionScrub`, `CardStack`, `CardReveal`, `Typewriter`, `CountUp`, `FlipCard`, and `FrostedHand`.

### Astro and custom elements

- Astro: use `initFluxAstro()` from `@votax572002/fluxfx/astro`; it is SSR-safe, registers `<flux-pendulum>`, scans `[data-fx]` on load/page load, and destroys on `astro:before-swap`.
- Custom elements: `@votax572002/fluxfx/elements` exports `defineFluxElements` and `FluxPendulumElement`, registering `<flux-pendulum>`.
- CDN (recommended): load `dist/fluxfx-loader.min.js` (`2.38 KB` gzipped) — splits DOM (`19.26 KB` gz, 0 KB WebGL2) from WebGL2 (`53.18 KB` gz), defers offscreen shaders (`300px` `IntersectionObserver`), and auto-hydrates HTMX/Alpine/Livewire/Astro swaps.
- Tree-shaking (Vite/Next.js/Astro): import `FluxFX` / `fx` from `@votax572002/fluxfx/core` (`14.47 KB` gz, `0 KB` WebGL2), `createVideoTarget` from `@votax572002/fluxfx/video` (`6.78 KB` gz, `0 KB` WebGL2), and individual effects from `@votax572002/fluxfx/effects/*`.
- Full CDN fallback: load `dist/fluxfx.min.js` (`145.07 KB` gzipped) with all 21 effects + `fx.*` signals + `fx.video` + `SharedWebGLStage` (`fx.stage`) pre-registered.

## Engine API

- `FluxFX.init(root?)` / `FluxFX.scan(root?)` — scan/initialize `[data-fx]` inside root or document.
- `FluxFX.apply(el, effect, options)` — mount manually; returns a cleanup function. Reapplying replaces the previous instance.
- `FluxFX.update(el, effect, options)` — hot-update options when possible; returns a boolean.
- `FluxFX.destroyAll()` — destroy all active effects, listeners, and contexts.
- `FluxFX.getStats()` — telemetry: mounted/visible/paused counts, active loops, registered plugins, WebGL context counts, FPS/frame time, reduced-motion state, and protection tier.
- `FluxFX.register(plugin)` — register a custom plugin with `name` and `mount`.

## Non-negotiables

- Always call cleanup from `apply` or `useEffect`; use `destroyAll()` for bulk teardown.
- Do not put `tilt-3d` + `magnetic` on the same element (both write CSS transform). Use parent/child.
- WebGL + DOM effects can combine on one element, e.g. `liquid-metal tilt-3d`.
- Respect reduced motion and keep content readable without animation.
- Do not claim FluxFX is an AI API or generates media.
- Verify effect names/options from docs or installed types; do not invent props/defaults.
- Avoid many heavy FBO shaders in one view; use `quality="low"`/`"medium"` on mobile/low-end devices.

## Performance notes

- Shared ticker; off-screen pause via IntersectionObserver; hidden-tab sleep.
- OffscreenCanvas worker when supported; main-thread fallback otherwise.
- `DynamicResolution` and `PerformanceGuard` adapt resolution/frame pacing under frame drops.
- Context budgets default to about 6 mobile/Safari and 8 desktop.
- Quality scales: low ~0.35, medium ~0.5, high ~0.65; max dimensions around 512/896/1152.
- 30/60 FPS are design targets, not guarantees; test on real devices.

## Debugging quick fixes

- Blank canvas: container height 0/1px; set `min-height` or explicit height.
- Text hidden: raise content above the canvas with positioning/z-index.
- `data-fx-color-1` not working: use `data-fx-color1`.
- Next.js `window is not defined`: add `'use client'` or dynamically import client-only code.
- Duplicate canvas in StrictMode: components/useFX are safe; check custom manual mounts.
- Mobile battery drain: lower quality, reduce heavy shaders, avoid reading-heavy sections.
- Dynamic content/modal: call `FluxFX.init(containerEl)` and clean up after removal.
- Cleanup: use the returned destroy function or `FluxFX.destroyAll()`.

## Route by task

- Effect details/options: https://fluxfx.js.org/docs/effects/
- Getting started: https://fluxfx.js.org/docs/getting-started/
- HTML/CDN: https://fluxfx.js.org/docs/guides/html/
- React/Next.js: https://fluxfx.js.org/docs/guides/react-nextjs/
- Astro: https://fluxfx.js.org/docs/guides/astro/
- API: https://fluxfx.js.org/docs/api/
- Architecture/performance: https://fluxfx.js.org/docs/architecture/
- Custom plugins: https://fluxfx.js.org/docs/guides/custom-effects/
- Color blending: https://fluxfx.js.org/docs/guides/color-blending/
- AI media prompts: https://fluxfx.js.org/docs/effects/motion-scrub/#ai-prompts
- Focused skill suite in the library repo: https://github.com/votax-dev/fluxfx/tree/main/docs/skills/fluxfx

## Focused skills

For deeper renderer, creative, API, performance, docs, maintenance, or roadmap work, load only the focused FluxFX skills from the library repo (`docs/skills/fluxfx/`) instead of reading this entire file. Choose 1–3 based on the task; do not load all of them.

| Task | Focused skill |
| --- | --- |
| WebGL shaders, FBOs, workers, render pipeline, custom effects | `core-rendering` |
| Effect choice, visual composition, media, creative direction | `creative-technologist` |
| Imports, props, React/Next/Astro/HTML, plugins, migrations | `library-api-dx` |
| Performance, QA, reduced motion, browser support | `performance-qa` |
| `llms.txt`, manifest, README, docs consistency, SEO | `docs-devrel` |
| Legacy code, deprecations, upgrades, incidents | `maintenance-legacy` |
| Roadmap, 2027 planning | `future-2027` |

Focused skills: https://github.com/votax-dev/fluxfx/tree/main/docs/skills/fluxfx/

## Careful claims

- FluxFX is an animation library, not an AI API/model/agent framework.
- It does not generate images/videos; developers supply media.
- Performance depends on device, effect, quality, and scene.
- Some public docs may lag behind source; verify counts/types in the installed package or repository.
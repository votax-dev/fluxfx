---
name: fluxfx
description: Use when implementing, reviewing, debugging, or documenting FluxFX (@votax572002/fluxfx) v0.4.0. Routes to focused skills for rendering, creative direction, API DX, performance QA, docs/devrel, legacy maintenance, and 2027 planning. FluxFX is a 21-effect WebGL2/DOM animation library with 2.38 KB auto-lazy loader and tree-shakeable /core + /effects/* subpaths, not an AI API.
---

# FluxFX Master Router

Use this file as the entry point for any FluxFX task. Identify the task, read the focused skill, then verify against the source and public docs. This router is an index, not a replacement for the focused guides.

## Library facts

- Package: `@votax572002/fluxfx`, version `0.4.0` (100% MIT licensed).
- 21 built-in effects: **10 WebGL2** + **11 zero-WebGL DOM**.
- Package entries: `.`, `./core`, `./dom`, `./webgl`, `./effects/*`, `./loader` (`dist/fluxfx-loader.min.js`, `2.38 KB` gzip), `./chunks/*`, `./react`, `./elements`, `./astro`, and `./cdn` (`dist/fluxfx.min.js`).
- Tree-shaking: `/core` + `/effects/magnetic` bundles to `8.46 KB` gzip (`0 KB` WebGL2); `/core` + `tilt-3d` + `magnetic` = `9.50 KB` gzip.
- Zero-config dynamic DOM: built-in throttled `MutationObserver` + `htmx:afterSwap`, `htmx:afterSettle`, `livewire:navigated`, `astro:before-swap`, and `astro:page-load` with automatic disconnected-node cleanup (`pruneDisconnected()`).
- React is an optional peer dependency (`>=18`).
- Zero external runtime dependencies; all subpath entries (`/core`, `/dom`, `/webgl`, `/effects/*`) are side-effect-free.
- FluxFX renders visual effects only. It is not an AI model, agent framework, or AI API. Images, sprites, and videos are supplied by the developer.

### Effects (21)

WebGL2 (10): `aurora`, `liquid-metal`, `fluid`, `ink`, `aetheria`, `prism-3d`, `brush-reveal`, `fracture-surface-reveal`, `face-react`, `starfield-warp`.

DOM (11): `tilt-3d`, `pendulum`, `magnetic`, `depth-carousel`, `motion-scrub`, `card-stack`, `card-reveal`, `typewriter`, `count-up`, `flip-card`, `frosted-hand`.

`src/index.ts` registers 20 effect plugins directly, plus `patternEffects` (`starfield-warp`).

## Routing

| Task | Read |
| --- | --- |
| WebGL shaders, FBOs, OffscreenCanvas workers, render pipeline, custom effects | [core-rendering.md](core-rendering.md) |
| Effect choice, visual composition, color/theme, media assets, creative direction | [creative-technologist.md](creative-technologist.md) |
| Imports, props, React/Next/Astro/HTML usage, plugins, declarative scenes, migrations | [library-api-dx.md](library-api-dx.md) |
| Performance measurement, budgets, QA matrix, leaks, reduced motion, browser support | [performance-qa.md](performance-qa.md) |
| `llms.txt`, manifest, README, docs consistency, SEO, release docs | [docs-devrel.md](docs-devrel.md) |
| Legacy modules, deprecations, upgrades, compatibility, incident triage | [maintenance-legacy.md](maintenance-legacy.md) |
| Roadmap, 2027 themes, experiments, new capabilities | [future-2027.md](future-2027.md) |

If multiple skills apply, start with [library-api-dx.md](library-api-dx.md) for implementation and [performance-qa.md](performance-qa.md) for verification. Use [creative-technologist.md](creative-technologist.md) before choosing an effect, and [docs-devrel.md](docs-devrel.md) when changing documentation.

## Non-negotiables

- `FluxFX.apply()` returns a cleanup function. Call it on unmount, modal close, or route change. React effects need `useEffect` cleanup. Use `FluxFX.destroyAll()` for bulk teardown.
- Give WebGL containers a non-zero height (`min-height` or explicit height). Keep content above the canvas with `position: relative` and a positive `z-index` where needed.
- WebGL + DOM effects can share an element (for example `liquid-metal tilt-3d`). `tilt-3d` + `magnetic` cannot share one element because both write CSS `transform`; use a parent/child structure instead.
- Respect `prefers-reduced-motion` and keep content readable without animation. Do not make critical information decorative-only.
- Do not claim FluxFX is an AI API or that it generates media. Developers supply images, sprites, and videos.
- Do not invent effect names, props, or defaults. Verify against `src/core/types.ts`, the effect source, or the public docs.
- Do not treat stale counts in the repo as truth. See the documentation coverage warning below.

## Workflow

1. Classify the task: implementation, debugging, creative direction, docs, maintenance, or roadmap.
2. Read this router and the matching focused skill.
3. Read `docs/llms.txt`, the relevant local doc, and the source/type definitions. For effects without a local page, use the public docs and note the coverage gap.
4. Implement the smallest working change using existing patterns. Prefer the public API over internals unless the task requires a plugin or renderer change.
5. Verify:
   - Source changes: `npm install`, `npm run typecheck`, `npm run build`.
   - Integration changes: run the consumer app typecheck/build and test mount, update, cleanup, reduced motion, and route transitions.
   - Docs changes: check links, manifest paths, counts, code samples, and assets.
6. Update `docs/llms.txt`, the manifest, or docs pages when public behavior or documentation coverage changes. Do not commit unless the user asks.

## Documentation coverage

The library and public docs site cover **21 built-in effects** (**10 WebGL2** + **11 DOM**).

- WebGL2 (10): `aetheria`, `aurora`, `brush-reveal`, `face-react`, `fluid`, `fracture-surface-reveal`, `ink`, `liquid-metal`, `prism-3d`, `starfield-warp`.
- DOM (11): `card-reveal`, `card-stack`, `count-up`, `depth-carousel`, `flip-card`, `frosted-hand`, `magnetic`, `motion-scrub`, `pendulum`, `tilt-3d`, `typewriter`.

## File map

- `src/core/`: `Engine.ts`, `Ticker.ts`, `WebGLQuad.ts`, `OffscreenWorker.ts`, `PerformanceGuard.ts`, `DynamicResolution.ts`, `ShaderCache.ts`, `BufferPool.ts`, `Visibility.ts`, `color.ts`, `scene.ts`, `types.ts`.
- `src/effects/webgl/`: 10 WebGL effects plus `factory.ts`, `helpers.ts`, `patterns.ts`. `brushRevealMulti.ts` is the internal implementation delegated by `brushReveal.ts`.
- `src/effects/dom/`: 10 DOM effects plus `helpers.ts`, `text.ts`, `ui.ts`. `pendulumWipe.ts` is the internal implementation delegated by `pendulum.ts`.
- `src/react/index.tsx`: components, `useFX`, and prop types.
- `src/astro/index.ts`: SSR-safe Astro bootstrapper.
- `src/elements/`: `<flux-pendulum>` custom element.
- `src/cdn.ts`: CDN bootstrap.
- `docs/`: markdown docs, manifest, catalog, and this skill suite.
- `dist/`: generated build output; do not edit directly.

## Verification

- Library: `npm run typecheck` and `npm run build` pass for the current v0.1.8 tree.
- Package consumers: verify the entry point they use (`.`, `./react`, `./elements`, `./astro`, `./cdn`) and the generated declarations.
- Browser integration: test WebGL2 and non-WebGL2 contexts, mobile/desktop, reduced motion, hidden tabs, dynamic content, and cleanup.
- Docs: validate frontmatter, links, manifest paths, code samples, asset paths, and effect counts.

## Links

- Public docs: https://fluxfx.votax.website/
- Effect gallery: https://fluxfx.votax.website/docs/effects/
- Repository: https://github.com/votax-dev/fluxfx
- npm: https://www.npmjs.com/package/@votax572002/fluxfx
- Machine-readable docs: [../../llms.txt](../../llms.txt)
- Manifest: [../../manifest.json](../../manifest.json)
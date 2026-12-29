import type { FluxEngine } from './core/Engine';

export interface FluxFXLoaderAPI {
    readonly isLoader: true;
    readonly loadedChunks: Set<string>;
    readonly chunkBase: string;
    scan(root?: ParentNode): Promise<void>;
    ensure(effectName: string): Promise<FluxEngine | null>;
    prune(): number;
    destroyElement(el: HTMLElement): number;
    disconnect(): void;
}

type ChunkModule = {
    engine?: FluxEngine;
    default?: FluxEngine;
};

const CHUNK_MAP: Record<string, string> = {
    // Lightweight DOM physics chunk (zero WebGL2)
    'tilt-3d': 'fluxfx-dom.js',
    magnetic: 'fluxfx-dom.js',
    'depth-carousel': 'fluxfx-dom.js',
    'card-stack': 'fluxfx-dom.js',
    'card-reveal': 'fluxfx-dom.js',
    typewriter: 'fluxfx-dom.js',
    'count-up': 'fluxfx-dom.js',
    'flip-card': 'fluxfx-dom.js',
    // Standalone DOM physics chunks (zero WebGL2)
    pendulum: 'fx-pendulum.js',
    'frosted-hand': 'fx-frosted-hand.js',
    'motion-scrub': 'fx-motion-scrub.js',
    // Core WebGL2 shader chunk
    aurora: 'fluxfx-webgl.js',
    'liquid-metal': 'fluxfx-webgl.js',
    fluid: 'fluxfx-webgl.js',
    ink: 'fluxfx-webgl.js',
    aetheria: 'fluxfx-webgl.js',
    'prism-3d': 'fluxfx-webgl.js',
    'starfield-warp': 'fluxfx-webgl.js',
    // Heavy offscreen WebGL2 shader chunks (lazy-fetched via IntersectionObserver)
    'brush-reveal': 'fx-brush-reveal.js',
    'fracture-surface-reveal': 'fx-fracture-surface-reveal.js',
    'face-react': 'fx-face-react.js',
};

const VIEWPORT_MARGIN_PX = 300;
const OBSERVER_THROTTLE_MS = 60;

const currentScriptEl =
    typeof document !== 'undefined' ? (document.currentScript as HTMLScriptElement | null) : null;

function resolveChunkBase(): string {
    if (typeof window === 'undefined') return './chunks/';
    const winOverride = (window as unknown as { FLUXFX_CHUNK_BASE?: string }).FLUXFX_CHUNK_BASE;
    if (typeof winOverride === 'string' && winOverride.trim()) {
        return winOverride.endsWith('/') ? winOverride : `${winOverride}/`;
    }

    const scriptEl =
        currentScriptEl ||
        (typeof document !== 'undefined'
            ? document.querySelector<HTMLScriptElement>(
                  'script[data-fx-chunk-base], script[src*="fluxfx-loader"]'
              )
            : null);

    const attrBase = scriptEl?.getAttribute('data-fx-chunk-base');
    if (attrBase && attrBase.trim()) {
        return attrBase.endsWith('/') ? attrBase : `${attrBase}/`;
    }

    if (scriptEl?.src) {
        try {
            return new URL('./chunks/', scriptEl.src).href;
        } catch {
            // fallback below
        }
    }
    return './chunks/';
}

const chunkBase = resolveChunkBase();
const loadedChunks = new Set<string>();
const inflight = new Map<string, Promise<FluxEngine | null>>();
let activeEngine: FluxEngine | null = null;
let io: IntersectionObserver | null = null;
let mo: MutationObserver | null = null;
let listenersBound = false;
const observedEls = new WeakSet<Element>();
const mountingEls = new WeakSet<Element>();

function isNearViewport(el: HTMLElement): boolean {
    if (typeof window === 'undefined') return true;
    if (el.getAttribute('data-fx-eager') === 'true') return true;
    if (el.getAttribute('data-fx-defer') === 'visible') return false;
    const pos = window.getComputedStyle(el).position;
    if (pos === 'fixed') return true;
    const rect = el.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    return rect.top <= vh + VIEWPORT_MARGIN_PX && rect.bottom >= -VIEWPORT_MARGIN_PX;
}

function attachEngineToWindow(eng: FluxEngine): void {
    activeEngine = eng;
    if (typeof window !== 'undefined') {
        (window as unknown as Record<string, unknown>).FluxFX = Object.assign(eng, {
            isLoader: true as const,
            loadedChunks,
            chunkBase,
            scanLazy: scan,
            ensure,
            disconnect,
        });
    }
}

function loadChunkFile(file: string): Promise<FluxEngine | null> {
    if (loadedChunks.has(file) && activeEngine) {
        return Promise.resolve(activeEngine);
    }
    const existing = inflight.get(file);
    if (existing) return existing;

    const url = chunkBase + file;
    const promise = (import(/* @vite-ignore */ url) as Promise<ChunkModule>)
        .then((mod) => {
            loadedChunks.add(file);
            const eng = mod?.engine ?? mod?.default ?? activeEngine;
            if (eng) attachEngineToWindow(eng);
            return eng ?? null;
        })
        .catch((err) => {
            console.warn(`[FluxFX Loader] Failed to load chunk "${file}":`, err);
            return null;
        })
        .finally(() => {
            inflight.delete(file);
        });

    inflight.set(file, promise);
    return promise;
}

export async function ensure(effectName: string): Promise<FluxEngine | null> {
    const file = CHUNK_MAP[String(effectName || '').trim()];
    if (!file) return activeEngine;
    return loadChunkFile(file);
}

async function hydrateElement(el: HTMLElement): Promise<void> {
    if (!el || !el.isConnected || mountingEls.has(el)) return;
    const raw = (el.getAttribute('data-fx') || '').trim();
    if (!raw) return;

    const files = new Set<string>();
    const names = raw.split(/\s+/);
    for (let i = 0; i < names.length; i++) {
        const f = CHUNK_MAP[names[i]];
        if (f) files.add(f);
    }
    if (files.size === 0) return;

    mountingEls.add(el);
    try {
        await Promise.all(Array.from(files, loadChunkFile));
        if (el.isConnected && activeEngine) {
            activeEngine.scan(el);
        }
    } finally {
        mountingEls.delete(el);
    }
}

function ensureIntersectionObserver(): IntersectionObserver | null {
    if (typeof window === 'undefined' || typeof IntersectionObserver === 'undefined') return null;
    if (!io) {
        io = new IntersectionObserver(
            (entries) => {
                for (let i = 0; i < entries.length; i++) {
                    const entry = entries[i];
                    if (!entry.isIntersecting) continue;
                    const el = entry.target as HTMLElement;
                    io?.unobserve(el);
                    observedEls.delete(el);
                    void hydrateElement(el);
                }
            },
            { rootMargin: `${VIEWPORT_MARGIN_PX}px 0px` }
        );
    }
    return io;
}

export async function scan(root: ParentNode = document): Promise<void> {
    if (typeof document === 'undefined' || !root) return;

    const targets: HTMLElement[] = [];
    if (typeof HTMLElement !== 'undefined' && root instanceof HTMLElement && root.hasAttribute('data-fx')) {
        targets.push(root);
    }
    const found = root.querySelectorAll<HTMLElement>('[data-fx]');
    for (let i = 0; i < found.length; i++) {
        targets.push(found[i]);
    }

    const observer = ensureIntersectionObserver();
    const immediate: Promise<void>[] = [];

    for (let i = 0; i < targets.length; i++) {
        const el = targets[i];
        if (!el.isConnected) continue;
        if (observer && !isNearViewport(el)) {
            if (!observedEls.has(el)) {
                observedEls.add(el);
                observer.observe(el);
            }
        } else {
            immediate.push(hydrateElement(el));
        }
    }

    const hasPendulumEl =
        (typeof HTMLElement !== 'undefined' &&
            root instanceof HTMLElement &&
            root.tagName.toLowerCase() === 'flux-pendulum') ||
        Boolean(root.querySelector('flux-pendulum'));

    if (hasPendulumEl && typeof customElements !== 'undefined' && !customElements.get('flux-pendulum')) {
        immediate.push(loadChunkFile('fx-elements.js').then(() => undefined));
    }

    if (immediate.length > 0) {
        await Promise.all(immediate);
    }
}

export function prune(): number {
    return activeEngine ? activeEngine.pruneDisconnected() : 0;
}

export function destroyElement(el: HTMLElement): number {
    if (io && observedEls.has(el)) {
        io.unobserve(el);
        observedEls.delete(el);
    }
    return activeEngine ? activeEngine.destroyElement(el) : 0;
}

let flushTimer = 0;
let needsPrune = false;
const pendingAdded = new Set<HTMLElement>();

function flushMutations(): void {
    flushTimer = 0;
    if (needsPrune) {
        needsPrune = false;
        prune();
    }
    if (pendingAdded.size > 0) {
        const batch = Array.from(pendingAdded);
        pendingAdded.clear();
        for (let i = 0; i < batch.length; i++) {
            const node = batch[i];
            if (node.isConnected) void scan(node);
        }
    }
}

function scheduleFlush(): void {
    if (flushTimer || typeof window === 'undefined') return;
    flushTimer = window.setTimeout(flushMutations, OBSERVER_THROTTLE_MS);
}

function onHtmxSwap(evt: Event): void {
    const detail = (evt as CustomEvent<{ target?: HTMLElement; elt?: HTMLElement }>).detail;
    const swapRoot =
        (detail?.target instanceof HTMLElement && detail.target) ||
        (detail?.elt instanceof HTMLElement && detail.elt) ||
        (evt.target instanceof HTMLElement && evt.target) ||
        document.body;
    prune();
    if (swapRoot && swapRoot.isConnected) void scan(swapRoot);
}

function onLivewireNavigated(): void {
    prune();
    void scan(document);
}

function onAstroBeforeSwap(): void {
    activeEngine?.destroyTransient();
}

function onAstroPageLoad(): void {
    prune();
    void scan(document);
}

function startObserving(): void {
    if (typeof document === 'undefined' || !document.body) return;

    if (!mo && typeof MutationObserver !== 'undefined') {
        mo = new MutationObserver((mutations) => {
            let dirty = false;
            for (let i = 0; i < mutations.length; i++) {
                const m = mutations[i];
                if (m.type !== 'childList') continue;

                if (m.removedNodes.length > 0 && activeEngine) {
                    needsPrune = true;
                    dirty = true;
                }

                for (let j = 0; j < m.addedNodes.length; j++) {
                    const n = m.addedNodes[j];
                    if (n.nodeType !== 1) continue;
                    const el = n as HTMLElement;
                    if (
                        el.hasAttribute('data-fx') ||
                        el.tagName.toLowerCase() === 'flux-pendulum' ||
                        el.querySelector('[data-fx], flux-pendulum')
                    ) {
                        pendingAdded.add(el);
                        dirty = true;
                    }
                }
            }
            if (dirty) scheduleFlush();
        });
        mo.observe(document.body, { childList: true, subtree: true });
    }

    if (!listenersBound) {
        listenersBound = true;
        document.addEventListener('htmx:afterSwap', onHtmxSwap);
        document.addEventListener('htmx:afterSettle', onHtmxSwap);
        document.addEventListener('livewire:navigated', onLivewireNavigated);
        document.addEventListener('astro:before-swap', onAstroBeforeSwap);
        document.addEventListener('astro:page-load', onAstroPageLoad);
    }
}

export function disconnect(): void {
    io?.disconnect();
    io = null;
    mo?.disconnect();
    mo = null;
    if (flushTimer && typeof window !== 'undefined') {
        window.clearTimeout(flushTimer);
        flushTimer = 0;
    }
    pendingAdded.clear();
    if (listenersBound && typeof document !== 'undefined') {
        listenersBound = false;
        document.removeEventListener('htmx:afterSwap', onHtmxSwap);
        document.removeEventListener('htmx:afterSettle', onHtmxSwap);
        document.removeEventListener('livewire:navigated', onLivewireNavigated);
        document.removeEventListener('astro:before-swap', onAstroBeforeSwap);
        document.removeEventListener('astro:page-load', onAstroPageLoad);
    }
}

export const FluxFXLoader: FluxFXLoaderAPI = {
    isLoader: true,
    loadedChunks,
    chunkBase,
    scan,
    ensure,
    prune,
    destroyElement,
    disconnect,
};

function boot(): void {
    void scan(document);
    startObserving();
}

if (typeof window !== 'undefined') {
    const win = window as unknown as Record<string, unknown>;
    win.FluxFXLoader = FluxFXLoader;
    if (!win.FluxFX) {
        win.FluxFX = FluxFXLoader;
    }
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
}

export default FluxFXLoader;

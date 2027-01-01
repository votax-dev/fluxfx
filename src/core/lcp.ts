import type { FXOptions } from './types';

export type DeferMode = 'auto' | 'idle' | 'visible' | 'hydration' | false;

export interface FluxPreloadAsset {
    href: string;
    as: 'image';
    fetchpriority: 'high' | 'low';
    key: string;
}

const VIDEO_RE = /\.(?:mp4|webm|mov|m4v|ogv)(?:$|[?#])/i;
const PRI_KEYS = 'baseSrc,topSrc,baseImage,src,image,poster,videoPoster'.split(',');
const SEC_KEYS = 'revealSrc,bottomSrc,revealImage,depthMap,depthSrc,spriteSrc,hurtSrc,angrySrc,shySrc,happySrc,blinkSrc,talkSrc,silhouetteSrc,depthMapSrc,relaxedDepthMapSrc'.split(',');
const injected = new Set<string>();

export const isVideoUrl = (raw: unknown): boolean =>
    typeof raw === 'string' && Boolean(raw.trim()) && (/^data:video\//i.test(raw.trim()) || VIDEO_RE.test(raw.trim()));

const normUrl = (url: string): string => {
    const t = url.trim();
    if (typeof window === 'undefined') return t;
    try { return new URL(t, window.location.href).href; } catch { return t; }
};

export function extractTexturePreloads(options: Partial<FXOptions>, priority = true): FluxPreloadAsset[] {
    const seen = new Set<string>(), out: FluxPreloadAsset[] = [];
    const push = (raw: unknown, hi: boolean, key: string) => {
        if (typeof raw !== 'string') return;
        const href = raw.trim();
        if (href.length < 2 || /^(data:|blob:|javascript:)/i.test(href) || isVideoUrl(href)) return;
        const d = normUrl(href);
        if (seen.has(d)) return;
        seen.add(d);
        out.push({ href, as: 'image', fetchpriority: hi ? 'high' : 'low', key });
    };
    PRI_KEYS.forEach((k) => push(options[k], priority, k));
    SEC_KEYS.forEach((k) => push(options[k], false, k));
    if (options.states && typeof options.states === 'object' && !Array.isArray(options.states)) {
        Object.entries(options.states).forEach(([n, u]) => push(u, n === 'neutral' && priority, `states.${n}`));
    }
    if (Array.isArray(options.frames) && options.frames[0]) push(options.frames[0], priority, 'frames[0]');
    else if (Array.isArray(options.sources) && options.sources[0]) push(options.sources[0], priority, 'sources[0]');
    return out;
}

const ESC: Record<string, string> = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' };
export const renderPreloadLinkTags = (assets: FluxPreloadAsset[]): string =>
    assets.map((a) => `<link rel="preload" as="image" href="${a.href.replace(/[&"<>]/g, (c) => ESC[c])}" fetchpriority="${a.fetchpriority}" />`).join('\n');

export function injectPreloadLinks(
    assets: FluxPreloadAsset[],
    doc: Document | undefined = typeof document !== 'undefined' ? document : undefined
): void {
    if (!doc?.head || !assets.length) return;
    const existing = new Set(Array.from(doc.head.querySelectorAll<HTMLLinkElement>('link[rel="preload"]'), (l) => normUrl(l.getAttribute('href') || '')));
    for (const a of assets) {
        const d = normUrl(a.href);
        if (injected.has(d)) continue;
        injected.add(d);
        if (existing.has(d)) continue;
        const l = doc.createElement('link');
        l.rel = 'preload';
        l.as = 'image';
        l.href = a.href;
        l.setAttribute('fetchpriority', a.fetchpriority);
        l.setAttribute('data-fluxfx-preload', a.key);
        doc.head.appendChild(l);
    }
}

export function scheduleIdleTask(cb: () => void, timeoutMs = 200): () => void {
    if (typeof window === 'undefined') { cb(); return () => {}; }
    let off = false, id = 0;
    const w = window as unknown as { requestIdleCallback?: (f: () => void, o?: { timeout?: number }) => number; cancelIdleCallback?: (id: number) => void };
    const useRic = typeof w.requestIdleCallback === 'function';
    const run = () => { if (!off) { id = 0; cb(); } };
    id = useRic ? w.requestIdleCallback!(run, { timeout: Math.max(16, timeoutMs) }) : window.setTimeout(run, 16);
    return () => { off = true; if (id) useRic ? w.cancelIdleCallback?.(id) : window.clearTimeout(id); id = 0; };
}

export function scheduleAfterHydration(cb: () => void, options?: { idleTimeout?: number }): () => void {
    const ms = options?.idleTimeout ?? 180;
    if (typeof requestAnimationFrame !== 'function') return scheduleIdleTask(cb, ms);
    let off = false, raf = 0, cancelIdle: (() => void) | null = null;
    raf = requestAnimationFrame(() => {
        if (!off) raf = requestAnimationFrame(() => { if (!off) { raf = 0; cancelIdle = scheduleIdleTask(() => { if (!off) cb(); }, ms); } });
    });
    return () => { off = true; if (raf) cancelAnimationFrame(raf); cancelIdle?.(); };
}

export function isElementNearViewport(el: HTMLElement, marginPx = 120): boolean {
    if (typeof window === 'undefined' || (typeof document !== 'undefined' && el === document.body)) return true;
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
    const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
    return vh <= 0 || vw <= 0 ? true : !r.width && !r.height ? false : r.bottom >= -marginPx && r.top <= vh + marginPx && r.right >= -marginPx && r.left <= vw + marginPx;
}

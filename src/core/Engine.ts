import { performanceGuard, type ProtectionLabel, type ProtectionTier } from './PerformanceGuard';
import { Ticker } from './Ticker';
import { isReducedMotionPreferred, isWin, toggleEvents } from './signals/Signal';
import {
    extractTexturePreloads,
    injectPreloadLinks,
    isElementNearViewport,
    scheduleAfterHydration,
    scheduleIdleTask,
} from './lcp';
import {
    getDefaultPendingMaxWebGL,
    getWebGLBridge,
    setMaxWebGLContextsBridge,
} from './webglRegistry';
import type { DeferMode, DevicePreset, FXInstance, FXOptions, FXPlugin, FXVideoStats } from './types';

const NON_BOOL_STR_RE =
    /^(?:text|prefix|suffix|scrambleChars|cursorChar|badge|badgeAlt|locale|separator|nav|media|src|defer|tone|blendMode|deformMode|expressionMask|videoLayout)$|(?:Src|Color|Selector|Image|Map|Tint|Poster)$/;
const DATASET_LIST_PROPS = new Set('colors,lightColors,darkColors,scrollColors,frames,sources,devices'.split(','));

const DEVICE_QUERIES: Record<Exclude<DevicePreset, 'all'>, string> = {
    mobile: '(max-width:767px)',
    tablet: '(min-width:768px) and (max-width:1023px)',
    desktop: '(min-width:1024px)',
};

function parseDevicesList(raw: unknown): Set<Exclude<DevicePreset, 'all'>> | 'all' {
    if (!raw || raw === 'all') return 'all';
    const parts = (Array.isArray(raw) ? raw.map(String) : String(raw).split(',')).map((s) => s.trim().toLowerCase());
    if (parts.includes('all')) return 'all';
    const set = new Set(parts.filter((p): p is Exclude<DevicePreset, 'all'> => p in DEVICE_QUERIES));
    return set.size ? set : 'all';
}

interface ActiveEntry {
    e: HTMLElement;
    n: string;
    p: FXPlugin;
    i: FXInstance | null;
    o: FXOptions;
    v: boolean;
    f: boolean;
    pm: boolean;
    cd: (() => void) | null;
    uo: (() => void) | null;
    d: () => void;
}

export interface AutoObserveOptions {
    root?: HTMLElement;
    throttleMs?: number;
}

export interface InitOptions {
    observe?: boolean;
    throttleMs?: number;
}

export interface FluxStats {
    mounted: number;
    deferred: number;
    visible: number;
    pausedEffects: number;
    activeLoops: number;
    registered: number;
    webglContexts: number;
    activeContexts: number;
    maxWebGLContexts: number;
    suspendedContexts: number;
    fps: number;
    frameTimeMs: number;
    reducedMotion: boolean;
    protectionTier: ProtectionTier;
    protectionLabel: ProtectionLabel;
}

function isDeviceAllowed(options: FXOptions): boolean {
    if (!isWin()) return true;
    const w = window.innerWidth || document.documentElement?.clientWidth || 1024;
    const bp = +(options.mobileBreakpoint || 0) > 0 ? +options.mobileBreakpoint! : 768;
    if ((options.disableOnMobile && w < bp) || (options.disableOnDesktop && w >= bp)) return false;
    const dev = String(options.device || 'all').trim().toLowerCase();
    if ((dev === 'desktop' && w < bp) || (dev === 'mobile' && w >= bp) || (dev === 'tablet' && (w < bp || w >= 1024))) return false;
    if ((typeof options.minWidth === 'number' && w < options.minWidth) || (typeof options.maxWidth === 'number' && w > options.maxWidth)) return false;
    if (window.matchMedia) {
        const cm = String(options.media || '').trim();
        if (cm) {
            try { if (!window.matchMedia(cm).matches) return false; }
            catch { console.warn(`[FluxFX] Invalid media query "${cm}"`); }
        }
        const ps = parseDevicesList(options.devices);
        if (ps !== 'all' && ![...ps].some((p) => window.matchMedia(DEVICE_QUERIES[p]).matches)) return false;
    }
    return true;
}

const hasDeviceConstraints = (o: FXOptions): boolean =>
    Boolean((o.device && o.device !== 'all') || (o.devices && o.devices !== 'all') || (typeof o.media === 'string' && o.media.trim()) || o.disableOnMobile || o.disableOnDesktop || typeof o.minWidth === 'number' || typeof o.maxWidth === 'number');

const resolveDeferMode = (o: FXOptions): DeferMode =>
    o.eager === true || o.defer === false
        ? false
        : o.defer === 'idle' || o.defer === 'visible' || o.defer === 'hydration' || o.defer === 'auto'
          ? o.defer
          : 'auto';

function cancelDeferred(en: ActiveEntry): void {
    en.cd?.();
    en.cd = null;
    en.pm = false;
}

function splitSafeList(raw: string): string[] {
    const out: string[] = [];
    let cur = '', depth = 0;
    for (const ch of raw) {
        if (ch === '(') depth++;
        else if (ch === ')' && depth) depth--;
        if (ch === ',' && !depth && !/^data:[^,]*$/i.test(cur.trim())) {
            if (cur.trim()) out.push(cur.trim());
            cur = '';
        } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

function parseDatasetOptions(el: HTMLElement): FXOptions {
    const opts: FXOptions = {};
    for (const [key, rawVal] of Object.entries(el.dataset)) {
        if (!key.startsWith('fx') || key === 'fx' || rawVal === undefined) continue;
        const prop = key[2].toLowerCase() + key.slice(3), tr = rawVal.trim(), lo = tr.toLowerCase(), isStr = NON_BOOL_STR_RE.test(prop);
        if (!tr && !isStr) opts[prop] = true;
        else if (lo === 'true' || lo === 'false') opts[prop] = lo === 'true';
        else if ((/^(?:slides|customZones)$/.test(prop) && tr[0] === '[') || (/^(?:states|watchFocus|watchHover)$/.test(prop) && tr[0] === '{')) {
            try { const p = JSON.parse(tr); if (typeof p === 'object' && p) opts[prop] = p; } catch {}
        } else if (DATASET_LIST_PROPS.has(prop)) opts[prop] = splitSafeList(tr);
        else if (prop === 'zones') opts.zones = tr.split(',').map(Number).filter(Number.isFinite);
        else if (!isStr && tr && Number.isFinite(+tr) && !/^0x/i.test(tr)) opts[prop] = +tr;
        else opts[prop] = tr;
    }
    return opts;
}

const logErr = (m: string, e: unknown) => console.error(`[FluxFX] ${m}`, e);

export class FluxEngine {
    public register!: (plugin: FXPlugin) => this;
    public has!: (name: string) => boolean;
    public setMaxWebGLContexts!: (limit: number) => void;
    public getVideoStats!: (el: HTMLElement, name?: string) => FXVideoStats | null;
    public getStats!: () => FluxStats;
    public apply!: (el: HTMLElement, name: string, options?: FXOptions) => () => void;
    public update!: (el: HTMLElement, name: string, options?: FXOptions) => boolean;
    public scan!: (root?: ParentNode) => void;
    public init!: (root?: ParentNode, options?: InitOptions) => void;
    public destroyElement!: (root: HTMLElement) => number;
    public pruneDisconnected!: () => number;
    public startAutoObserve!: (options?: AutoObserveOptions) => () => void;
    public stopAutoObserve!: () => void;
    public refresh!: (el: HTMLElement) => void;
    public destroyAll!: () => void;
    public destroyTransient!: () => void;

    constructor() {
        const plugins = new Map<string, FXPlugin>();
        const byEl = new WeakMap<HTMLElement, Map<string, ActiveEntry>>();
        const active = new Set<ActiveEntry>();
        const visCbs = new WeakMap<Element, Set<(v: boolean) => void>>();
        const initRoots = new Set<ParentNode>();
        let visObs: IntersectionObserver | null = null;
        let offTick: (() => void) | null = null;
        let offVis: (() => void) | null = null;
        let hasResize = false;
        let resizeRaf = 0;
        let autoStop: (() => void) | null = null;
        let dclBound = false;
        let pendObs: AutoObserveOptions | null = null;

        const hasTickWork = () => {
            for (const en of active) {
                const inst = en.i;
                if (en.v && !en.f && inst && (inst.read || inst.update || inst.write) && !inst.isIdle?.()) return true;
            }
            return false;
        };

        const syncTicker = () => {
            if (hasTickWork()) {
                if (offTick) return;
                const offR = Ticker.addRead((t, d) => {
                    active.forEach((en) => {
                        const inst = en.i;
                        if (!en.v || en.f || !inst?.read || inst.isIdle?.()) return;
                        try { inst.read(t, d); }
                        catch (err) { en.f = true; logErr(en.n, err); }
                    });
                });
                const offW = Ticker.addWrite((t, d) => {
                    let any = false;
                    active.forEach((en) => {
                        const inst = en.i;
                        if (!en.v || en.f || !inst || (!inst.read && !inst.update && !inst.write) || inst.isIdle?.()) return;
                        try { inst.update?.(t, d); inst.write?.(t, d); }
                        catch (err) { en.f = true; logErr(en.n, err); return; }
                        if (!inst.isIdle?.()) any = true;
                    });
                    if (!any) syncTicker();
                });
                offTick = () => { offR(); offW(); };
            } else if (offTick) {
                offTick();
                offTick = null;
            }
        };

        const bindWake = (en: ActiveEntry) => {
            en.i?.onWake?.(() => { if (active.has(en)) syncTicker(); });
        };

        const ensureObs = (): IntersectionObserver | null => {
            if (!isWin() || typeof IntersectionObserver === 'undefined') return null;
            if (!visObs) {
                visObs = new IntersectionObserver(
                    (recs) => recs.forEach((r) => visCbs.get(r.target)?.forEach((cb) => cb(r.isIntersecting))),
                    { rootMargin: '50px' }
                );
            }
            return visObs;
        };

        const attachObs = (en: ActiveEntry) => {
            if ((en.o.pauseWhenHidden ?? true) === false || en.uo) return;
            const obs = ensureObs();
            if (!obs) return;
            let cbs = visCbs.get(en.e);
            if (!cbs) { cbs = new Set(); visCbs.set(en.e, cbs); obs.observe(en.e); }
            const onVis = (v: boolean) => {
                en.v = v;
                if (!en.i) return;
                if (v && !Ticker.isHidden) en.i.resume?.();
                else en.i.pause?.();
                syncTicker();
            };
            cbs.add(onVis);
            en.uo = () => {
                cbs?.delete(onVis);
                if (cbs && !cbs.size) { obs.unobserve(en.e); visCbs.delete(en.e); }
            };
        };

        const mountInst = (en: ActiveEntry): boolean => {
            if (en.i) return true;
            cancelDeferred(en);
            try {
                const inst = en.p.mount(en.e, en.o);
                en.i = inst;
                en.f = false;
                bindWake(en);
                attachObs(en);
                if (!en.v || Ticker.isHidden) inst.pause?.();
                return true;
            } catch (err) {
                en.f = true;
                logErr(en.n, err);
                return false;
            }
        };

        const unmountInst = (en: ActiveEntry) => {
            cancelDeferred(en);
            en.uo?.();
            en.uo = null;
            if (!en.i) return;
            try { en.i.destroy(); } catch (err) { logErr(en.n, err); }
            en.i = null;
            en.v = true;
        };

        const preloadFor = (o: FXOptions, pri: boolean) => {
            if (o.preload !== false && typeof document !== 'undefined') injectPreloadLinks(extractTexturePreloads(o, pri));
        };

        const schedMount = (en: ActiveEntry) => {
            if (en.i || en.pm) return;
            const mode = resolveDeferMode(en.o);
            if (isElementNearViewport(en.e, 120) || en.o.priority === true) preloadFor(en.o, true);
            if (mode === false || !isWin()) {
                mountInst(en);
                return syncTicker();
            }
            en.pm = true;
            const idleMs = +(en.o.deferTimeout || 0) > 0 ? +en.o.deferTimeout! : 180;
            const commit = () => {
                en.cd = null;
                en.pm = false;
                if (active.has(en) && en.e.isConnected && isDeviceAllowed(en.o) && mountInst(en)) syncTicker();
            };
            const needVis = mode === 'visible' || (mode === 'auto' && (en.o.pauseWhenHidden ?? true) && !isElementNearViewport(en.e, 120));
            if (needVis && typeof IntersectionObserver !== 'undefined') {
                en.v = false;
                let cancelIdle: (() => void) | null = null;
                const io = new IntersectionObserver((recs) => {
                    if (!recs.some((r) => r.isIntersecting)) return;
                    io.disconnect();
                    en.v = true;
                    cancelIdle = scheduleIdleTask(commit, idleMs);
                }, { rootMargin: '120px 0px', threshold: 0.01 });
                io.observe(en.e);
                en.cd = () => { io.disconnect(); cancelIdle?.(); cancelIdle = null; };
                return;
            }
            en.cd = mode === 'idle' ? scheduleIdleTask(commit, idleMs) : scheduleAfterHydration(commit, { idleTimeout: idleMs });
        };

        const onResize = () => {
            if (resizeRaf) return;
            resizeRaf = requestAnimationFrame(() => {
                resizeRaf = 0;
                let ch = false;
                active.forEach((en) => {
                    if (!hasDeviceConstraints(en.o)) return;
                    const ok = isDeviceAllowed(en.o);
                    if (ok && !en.i && !en.pm) { schedMount(en); ch = true; }
                    else if (!ok && (en.i || en.pm)) { unmountInst(en); ch = true; }
                });
                if (ch) syncTicker();
            });
        };

        const syncResize = () => {
            if (!isWin()) return;
            let need = false;
            active.forEach((en) => { if (!need && hasDeviceConstraints(en.o)) need = true; });
            if (need && !hasResize) { window.addEventListener('resize', onResize, { passive: true }); hasResize = true; }
            else if (!need && hasResize) {
                window.removeEventListener('resize', onResize);
                hasResize = false;
                if (resizeRaf) { cancelAnimationFrame(resizeRaf); resizeRaf = 0; }
            }
        };

        const ensureVisSub = () => {
            if (offVis) return;
            offVis = Ticker.onVisibilityChange((hidden) => {
                active.forEach((en) => {
                    if (en.f || !en.i) return;
                    if (hidden) en.i.pause?.();
                    else if (en.v) en.i.resume?.();
                });
                syncTicker();
            });
        };

        const cleanupEmpty = () => {
            syncTicker();
            syncResize();
            if (!active.size && offVis) { offVis(); offVis = null; }
        };

        Object.assign(this, {
            register: (plugin: FXPlugin) => { plugins.set(plugin.name, plugin); return this; },
            has: (name: string) => plugins.has(name),
            setMaxWebGLContexts: setMaxWebGLContextsBridge,
            getVideoStats: (el: HTMLElement, name?: string) => {
                const m = byEl.get(el);
                if (!m) return null;
                if (name) return m.get(name)?.i?.getVideoStats?.() ?? null;
                for (const en of m.values()) { const s = en.i?.getVideoStats?.(); if (s) return s; }
                return null;
            },
            getStats: () => {
                let visible = 0, deferred = 0, pausedEffects = 0, hasDom = false;
                const hid = Ticker.isHidden;
                active.forEach((en) => {
                    if (!en.i) { if (en.pm) deferred++; pausedEffects++; return; }
                    if (en.v) visible++;
                    const idl = en.i.isIdle?.() ?? false;
                    if (hid || !en.v || en.f || idl) pausedEffects++;
                    else if (!en.i.isWebGL && en.i.isIdle) hasDom = true;
                });
                const gl = getWebGLBridge();
                const gls = gl ? gl.getRenderStats() : { activeRendering: 0, fps: 0, frameTimeMs: 0 };
                const activeContexts = gl ? gl.getActiveContexts() : 0;
                let fps = hid ? 0 : Ticker.fps, frameTimeMs = hid ? 0 : Ticker.frameTimeMs;
                if (!hid && gls.activeRendering > 0 && !hasDom) { fps = gls.fps; frameTimeMs = gls.frameTimeMs; }
                const g = performanceGuard.getSnapshot();
                return {
                    mounted: active.size,
                    deferred,
                    visible,
                    pausedEffects,
                    activeLoops: Ticker.isRunning ? Ticker.activeCount : 0,
                    registered: plugins.size,
                    webglContexts: activeContexts,
                    activeContexts,
                    maxWebGLContexts: gl ? gl.getMaxActiveContexts() : getDefaultPendingMaxWebGL(),
                    suspendedContexts: gl ? gl.getSuspendedContexts() : 0,
                    fps,
                    frameTimeMs,
                    reducedMotion: isReducedMotionPreferred(),
                    protectionTier: g.tier,
                    protectionLabel: g.label,
                };
            },
        });

        const apply = (el: HTMLElement, name: string, options: FXOptions = {}): (() => void) => {
            const plugin = plugins.get(name);
            if (!plugin) { console.warn(`[FluxFX] Effect "${name}" is not registered.`); return () => {}; }
            let map = byEl.get(el);
            if (!map) { map = new Map(); byEl.set(el, map); }
            map.get(name)?.d();
            let dead = false;
            const en: ActiveEntry = {
                e: el, n: name, p: plugin, i: null, o: { ...options }, v: true, f: false, pm: false, cd: null, uo: null,
                d: () => {
                    if (dead) return;
                    dead = true;
                    unmountInst(en);
                    active.delete(en);
                    map?.delete(name);
                    cleanupEmpty();
                },
            };
            map.set(name, en);
            active.add(en);
            ensureVisSub();
            syncResize();
            if (isDeviceAllowed(en.o)) schedMount(en);
            syncTicker();
            return en.d;
        };

        const update = (el: HTMLElement, name: string, options: FXOptions = {}): boolean => {
            const en = byEl.get(el)?.get(name);
            if (!en) return false;
            const m = (en.o = { ...en.o, ...options });
            syncResize();
            preloadFor(m, m.priority ?? false);
            if (!isDeviceAllowed(m)) { unmountInst(en); syncTicker(); return true; }
            if (!en.i) { if (!en.pm) { schedMount(en); syncTicker(); } return true; }
            if (en.i.setOptions) {
                try { en.i.setOptions(m); syncTicker(); return true; }
                catch (err) { logErr(name, err); return false; }
            }
            try {
                const prev = en.i;
                en.i = null;
                prev.destroy();
                return mountInst(en) && (syncTicker(), true);
            } catch (err) {
                en.i = null;
                en.f = true;
                logErr(name, err);
                syncTicker();
                return false;
            }
        };

        const scan = (root: ParentNode = document) => {
            if (typeof document === 'undefined') return;
            const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-fx]'));
            if (typeof HTMLElement !== 'undefined' && root instanceof HTMLElement && root.hasAttribute('data-fx')) nodes.unshift(root);
            nodes.forEach((el) => {
                const raw = el.getAttribute('data-fx');
                if (!raw) return;
                const opts = parseDatasetOptions(el);
                const ex = byEl.get(el);
                raw.trim().split(/\s+/).filter(Boolean).forEach((name) => { if (!ex?.has(name)) apply(el, name, opts); });
            });
        };

        const dropWhere = (pred: (en: ActiveEntry) => boolean): number => {
            let c = 0;
            [...active].forEach((en) => { if (pred(en)) { en.d(); c++; } });
            return c;
        };
        const resetEmpty = () => {
            if (!active.size) { getWebGLBridge()?.purgeRecycledContexts(); performanceGuard.resetAll(true); }
        };
        const pruneDisconnected = (): number => dropWhere((en) => !en.e.isConnected);
        const destroyTransient = () => {
            dropWhere((en) => !en.e.closest('[data-astro-transition-persist]'));
            resetEmpty();
        };

        const startAutoObserve = (options: AutoObserveOptions = {}): (() => void) => {
            if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {};
            if (autoStop) return autoStop;
            const root = options.root ?? document.body ?? document.documentElement;
            if (!root) return () => {};
            const ms = typeof options.throttleMs === 'number' && options.throttleMs >= 16 ? options.throttleMs : 60;
            const added = new Set<HTMLElement>();
            let prune = false, timer = 0;
            const flush = () => {
                timer = 0;
                if (prune) { prune = false; pruneDisconnected(); }
                if (added.size) { const b = Array.from(added); added.clear(); b.forEach((n) => n.isConnected && scan(n)); }
            };
            const obs = new MutationObserver((muts) => {
                let d = false;
                for (const m of muts) {
                    if (m.removedNodes.length && active.size) prune = d = true;
                    m.addedNodes.forEach((n) => {
                        if (n.nodeType === 1 && ((n as HTMLElement).hasAttribute('data-fx') || (n as HTMLElement).querySelector('[data-fx]'))) {
                            added.add(n as HTMLElement);
                            d = true;
                        }
                    });
                }
                if (d && !timer) timer = window.setTimeout(flush, ms);
            });
            obs.observe(root, { childList: true, subtree: true });

            const asEl = (v: unknown) => (v instanceof HTMLElement ? v : null);
            const onHtmx = (evt: Event) => {
                const det = (evt as CustomEvent<{ target?: HTMLElement; elt?: HTMLElement }>).detail;
                const t = asEl(det?.target) || asEl(det?.elt) || asEl(evt.target) || document.body;
                pruneDisconnected();
                if (t?.isConnected) scan(t);
            };
            const onNav = () => { pruneDisconnected(); scan(document); };
            const evs: ReadonlyArray<readonly [string, EventListener]> = [
                ['htmx:afterSwap', onHtmx],
                ['htmx:afterSettle', onHtmx],
                ['livewire:navigated', onNav],
                ['astro:before-swap', destroyTransient],
                ['astro:page-load', onNav],
            ];
            toggleEvents(document, evs, true);
            const stop = () => {
                obs.disconnect();
                if (timer) { window.clearTimeout(timer); timer = 0; }
                added.clear();
                toggleEvents(document, evs, false);
                if (autoStop === stop) autoStop = null;
            };
            return (autoStop = stop);
        };

        Object.assign(this, {
            apply,
            update,
            scan,
            pruneDisconnected,
            destroyTransient,
            startAutoObserve,
            stopAutoObserve: () => autoStop?.(),
            init: (root?: ParentNode, options?: InitOptions) => {
                if (typeof document === 'undefined') return;
                const t = root ?? document;
                const obsCfg = options?.observe !== false ? { root: t instanceof HTMLElement ? t : undefined, throttleMs: options?.throttleMs } : null;
                if (document.readyState === 'loading') {
                    initRoots.add(t);
                    if (obsCfg) pendObs = obsCfg;
                    if (!dclBound) {
                        dclBound = true;
                        document.addEventListener('DOMContentLoaded', () => {
                            dclBound = false;
                            initRoots.forEach((r) => scan(r));
                            initRoots.clear();
                            if (pendObs) { const c = pendObs; pendObs = null; startAutoObserve(c); }
                        }, { once: true });
                    }
                } else {
                    scan(t);
                    if (obsCfg) startAutoObserve(obsCfg);
                }
            },
            destroyElement: (root: HTMLElement) => (root ? dropWhere((en) => en.e === root || root.contains(en.e)) : 0),
            refresh: (el: HTMLElement) => {
                if (!el?.isConnected) return;
                const wanted = new Set((el.getAttribute('data-fx') || '').trim().split(/\s+/).filter(Boolean));
                const ex = byEl.get(el);
                if (ex) [...ex.entries()].forEach(([n, en]) => { if (!wanted.has(n)) en.d(); });
                if (!wanted.size) return;
                const opts = parseDatasetOptions(el);
                wanted.forEach((n) => (ex?.has(n) ? update(el, n, opts) : apply(el, n, opts)));
            },
            destroyAll: () => {
                dropWhere(() => true);
                visObs?.disconnect();
                visObs = null;
                resetEmpty();
            },
        });
    }
}

const gHost = globalThis as unknown as { __FLUXFX_ENGINE__?: FluxEngine };
export const engine: FluxEngine = gHost.__FLUXFX_ENGINE__ ?? (gHost.__FLUXFX_ENGINE__ = new FluxEngine());
export const Engine = engine;

import { Ticker } from '../Ticker';
import {
    clamp,
    createSignal,
    isReducedMotionPreferred,
    isWin,
    makeRO,
    resolveSmoothConfig,
    resolveTargetEl,
    toggleEvents,
    type ReadableSignal,
} from './Signal';
import { createSpring, type SpringOptions, type SpringSignal } from './Spring';

export type ScrollTargetInput = Element | Window | string | null | undefined;
export interface ScrollDriverOptions {
    start?: string | number;
    end?: string | number;
    smooth?: boolean | number | SpringOptions;
    velocitySmoothing?: number;
    directionThreshold?: number;
    respectReducedMotion?: boolean;
}
export interface ScrollSignal extends ReadableSignal {
    readonly progress: number;
    readonly rawProgress: number;
    readonly direction: -1 | 0 | 1;
    pause(): void;
    resume(): void;
    refresh(): void;
}

type SJob = [(y: number) => void, (y: number, dt: number, inst: boolean) => boolean];

const jobs = new Set<SJob>();
let bound = false, sDirty = false, bDirty = false, vh = 800, docRange = 1, lastY = 0;
let ro: ResizeObserver | null = null, mo: MutationObserver | null = null, offRead: (() => void) | null = null;

const getY = () => (isWin() ? window.scrollY || window.pageYOffset || 0 : 0);
const measureGlobal = () => {
    if (!isWin()) return;
    vh = Math.max(1, document.documentElement?.clientHeight || window.visualViewport?.height || window.innerHeight || 800);
    docRange = Math.max(1, Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0) - vh);
};
const stopRead = () => { offRead?.(); offRead = null; };
const wake = () => { if (!offRead && jobs.size) offRead = Ticker.addRead(onRead); };
const onScroll = () => { sDirty = true; wake(); };
const onResize = () => { bDirty = sDirty = true; wake(); };

function onRead(_t: number, dt: number): void {
    if (!jobs.size) return stopRead();
    const y = getY();
    const moved = Math.abs(y - lastY) > 0.05;
    lastY = y;
    if (bDirty) { bDirty = false; measureGlobal(); jobs.forEach((j) => j[0](y)); }
    const dirty = sDirty || moved;
    sDirty = false;
    let active = false;
    jobs.forEach((j) => (active = j[1](y, dt, false) || active));
    if (!dirty && !active && !sDirty && !bDirty) stopRead();
}

const WIN_EVS: ReadonlyArray<readonly [string, EventListener]> = [['scroll', onScroll], ['resize', onResize]];

function syncShared(on: boolean): void {
    if (!isWin() || on === bound || (!on && jobs.size)) return;
    bound = on;
    if (on) {
        measureGlobal();
        lastY = getY();
        ro = makeRO(onResize);
        document.documentElement && ro?.observe(document.documentElement);
        document.body && ro?.observe(document.body);
        if (typeof MutationObserver !== 'undefined' && document.body) {
            mo = new MutationObserver(onResize);
            mo.observe(document.body, { childList: true, subtree: true });
        }
    } else {
        stopRead();
        ro?.disconnect();
        mo?.disconnect();
        ro = mo = null;
    }
    toggleEvents(window, WIN_EVS, on);
    toggleEvents(window.visualViewport, [['resize', onResize]], on);
}

const KW = ['top', 'center', 'bottom'];
const parseOffset = (v: string | number | undefined, dE: number, dV: number): [number, number, number, number] => {
    if (typeof v === 'number' && Number.isFinite(v)) return [v, 0, 0, 1];
    if (typeof v !== 'string' || !v.trim()) return [dE, dV, 0, 0];
    const tok = (s: string | undefined, fb: number): [number, number] => {
        if (!s) return [fb, 0];
        const t = s.toLowerCase(), idx = KW.indexOf(t);
        if (idx >= 0) return [idx * 0.5, 0];
        const n = parseFloat(t);
        return Number.isNaN(n) ? [fb, 0] : t.endsWith('%') ? [n * 0.01, 0] : t.endsWith('px') ? [0, n] : [n, 0];
    };
    const [p0, p1] = v.trim().split(/\s+/);
    const a = tok(p0, dE), b = tok(p1, dV);
    return [a[0], b[0], a[1] - b[1], 0];
};

export function createScrollDriver(target?: ScrollTargetInput, options: ScrollDriverOptions = {}): ScrollSignal {
    const el = resolveTargetEl(target);
    const sOff = parseOffset(options.start, 0, 1), eOff = parseOffset(options.end, 1, 0);
    const velAlpha = clamp(options.velocitySmoothing ?? 0.25, 0.05, 1);
    const dirThresh = Math.max(0, options.directionThreshold ?? 0.002);
    const rm = options.respectReducedMotion !== false;
    const smOpts = resolveSmoothConfig(options.smooth, 120, 24);

    let startY = 0, endY = 1, raw = 0, emaVel = 0, dir: -1 | 0 | 1 = 0, paused = false, dead = false;
    let sp: SpringSignal | null = null;
    const sig = createSignal(0, () => dead || paused || (!offRead && Math.abs(emaVel) < 0.002 && (!sp || sp.isIdle())));

    const measure = (y: number) => {
        if (!el) { startY = sOff[3] ? sOff[0] * docRange : 0; endY = eOff[3] ? eOff[0] * docRange : docRange; }
        else {
            const r = el.getBoundingClientRect(), top = r.top + y;
            startY = top + sOff[0] * r.height - sOff[1] * vh + sOff[2];
            endY = top + eOff[0] * r.height - eOff[1] * vh + eOff[2];
        }
        if (Math.abs(endY - startY) < 1) endY = startY + 1;
    };

    const evalAt = (y: number, dt: number, inst: boolean): boolean => {
        if (dead || paused) return false;
        const next = clamp((y - startY) / (endY - startY), 0, 1), delta = next - raw;
        raw = next;
        if (delta > dirThresh) dir = 1; else if (delta < -dirThresh) dir = -1;
        emaVel = inst ? 0 : emaVel + ((dt > 0 ? delta / dt : 0) - emaVel) * velAlpha;
        if (Math.abs(emaVel) < 0.002 && Math.abs(delta) < 1e-5) emaVel = 0;
        if (sp && !(rm && isReducedMotionPreferred())) inst ? sp.jump(next) : sp.set(next);
        else sig.setWithVelocity(next, emaVel);
        return Math.abs(emaVel) >= 0.002;
    };

    const job: SJob = [measure, evalAt];
    if (isWin()) {
        syncShared(true);
        el && ro?.observe(el);
        const y = getY();
        measure(y);
        raw = clamp((y - startY) / (endY - startY), 0, 1);
        if (smOpts) { sp = createSpring(raw, smOpts); sp.subscribe((v, vel) => sig.setWithVelocity(v, vel)); }
        sig.setWithVelocity(raw, 0);
        jobs.add(job);
    }

    return {
        get: sig.get,
        get progress() { return sig.get(); },
        get rawProgress() { return raw; },
        get velocity() { return sig.velocity; },
        get direction() { return dir; },
        subscribe: sig.subscribe,
        isIdle: sig.isIdle,
        pause() { paused = true; },
        resume() { if (!dead && paused) { paused = false; sDirty = true; wake(); } },
        refresh() { if (!dead && isWin()) { measureGlobal(); const y = getY(); measure(y); evalAt(y, 0, true); } },
        destroy() {
            if (dead) return;
            dead = true;
            jobs.delete(job);
            el && ro?.unobserve(el);
            sp?.destroy();
            sp = null;
            sig.destroy();
            syncShared(false);
        },
    };
}

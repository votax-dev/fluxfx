import { Ticker } from '../Ticker';
import {
    clamp,
    createSignal,
    isReducedMotionPreferred,
    isWin,
    makeRO,
    resolveSmoothConfig,
    resolveTargetEl,
    subSet,
    toggleEvents,
    type ReadableSignal,
} from './Signal';
import { createSpring, type SpringOptions, type SpringSignal } from './Spring';

export type PointerTargetInput = Element | Window | string | null | undefined;
export interface PointerState { x: number; y: number; vx: number; vy: number; velocity: number; pressed: boolean; }
export type PointerSubscriber = (state: PointerState) => void;
export interface PointerDriverOptions { smooth?: boolean | number | SpringOptions; ignoreTouch?: boolean; respectReducedMotion?: boolean; }

export interface PointerSignal {
    readonly x: number;
    readonly y: number;
    readonly vx: number;
    readonly vy: number;
    readonly velocity: number;
    readonly pressed: boolean;
    readonly xSignal: ReadableSignal;
    readonly ySignal: ReadableSignal;
    readonly pressedSignal: ReadableSignal;
    subscribe(fn: PointerSubscriber): () => void;
    isIdle(): boolean;
    pause(): void;
    resume(): void;
    refresh(): void;
    destroy(): void;
}

type PJob = [() => void, (k: number, e?: PointerEvent) => void, (dt: number) => boolean];

const jobs = new Set<PJob>();
let bound = false, rDirty = false;
let ro: ResizeObserver | null = null, offRead: (() => void) | null = null, offWrite: (() => void) | null = null;

const onRead = () => { offRead?.(); offRead = null; if (rDirty && jobs.size) { rDirty = false; jobs.forEach((j) => j[0]()); } };
const onWrite = (_t: number, dt: number) => {
    let active = false;
    jobs.forEach((j) => (active = j[2](dt) || active));
    if (!active) { offWrite?.(); offWrite = null; }
};
const wakeWrite = () => { if (!offWrite && jobs.size) offWrite = Ticker.addWrite(onWrite); };
const onRectDirty = () => { rDirty = true; if (!offRead && jobs.size) offRead = Ticker.addRead(onRead); };
const fire = (k: number): EventListener => (ev) => { jobs.forEach((j) => j[1](k, ev as PointerEvent)); if (k < 2) wakeWrite(); };
const PTR_EVS: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointermove', fire(0)], ['pointerdown', fire(1)], ['pointerup', fire(2)], ['pointercancel', fire(2)], ['resize', onRectDirty], ['scroll', onRectDirty],
];

function syncShared(on: boolean): void {
    if (!isWin() || on === bound || (!on && jobs.size)) return;
    bound = on;
    if (on) ro = makeRO(onRectDirty);
    else { offRead?.(); offWrite?.(); offRead = offWrite = null; ro?.disconnect(); ro = null; }
    toggleEvents(window, PTR_EVS, on);
}

export function createPointerDriver(target?: PointerTargetInput, options: PointerDriverOptions = {}): PointerSignal {
    const el = resolveTargetEl(target), noTouch = Boolean(options.ignoreTouch), rm = options.respectReducedMotion !== false;
    const smOpts = resolveSmoothConfig(options.smooth, 200, 28);
    let l = 0, t = 0, w = 1, h = 1, cx = 0, cy = 0, rx = 0, ry = 0, vx = 0, vy = 0, pressed = false, dirty = false, paused = false, dead = false;
    let sx: SpringSignal | null = null, sy: SpringSignal | null = null;
    const subs = new Set<PointerSubscriber>();
    const st: PointerState = { x: 0, y: 0, vx: 0, vy: 0, velocity: 0, pressed: false };

    const idle = () => dead || paused || (!dirty && !vx && !vy && (!sx || sx.isIdle()) && (!sy || sy.isIdle()));
    const xSig = createSignal(0, idle), ySig = createSignal(0, idle), pSig = createSignal(0, () => true);

    const emit = () => {
        if (!subs.size) return;
        st.x = xSig.get(); st.y = ySig.get(); st.vx = xSig.velocity; st.vy = ySig.velocity;
        st.velocity = Math.hypot(st.vx, st.vy); st.pressed = pressed;
        subs.forEach((fn) => fn(st));
    };

    const measure = () => {
        if (!isWin()) return;
        if (!el) { l = t = 0; w = Math.max(1, window.innerWidth || 1); h = Math.max(1, window.innerHeight || 1); }
        else { const r = el.getBoundingClientRect(); l = r.left; t = r.top; w = Math.max(1, r.width); h = Math.max(1, r.height); }
    };

    if (smOpts) {
        sx = createSpring(0, smOpts); sy = createSpring(0, smOpts);
        sx.subscribe((v, vel) => (xSig.setWithVelocity(v, vel), emit()));
        sy.subscribe((v, vel) => (ySig.setWithVelocity(v, vel), emit()));
    }

    const job: PJob = [
        measure,
        (k, e) => {
            if (dead) return;
            if (k === 2) { if (pressed) { pressed = false; pSig.setWithVelocity(0, 0); emit(); } return; }
            if (paused || !e || (noTouch && e.pointerType === 'touch') || (k === 1 && el && e.target instanceof Node && !el.contains(e.target))) return;
            cx = e.clientX; cy = e.clientY; dirty = true;
            if (k === 1) { pressed = true; pSig.setWithVelocity(1, 0); emit(); }
        },
        (dt) => {
            if (dead || paused) return false;
            if (dirty) {
                dirty = false;
                const nx = clamp(((cx - l) / w) * 2 - 1, -1, 1), ny = clamp(((cy - t) / h) * 2 - 1, -1, 1), d = Math.max(dt, 0.004);
                vx += ((nx - rx) / d - vx) * 0.35; vy += ((ny - ry) / d - vy) * 0.35; rx = nx; ry = ny;
                if (sx && sy && !(rm && isReducedMotionPreferred())) { sx.set(nx); sy.set(ny); }
                else { xSig.setWithVelocity(nx, vx); ySig.setWithVelocity(ny, vy); emit(); }
                return true;
            }
            if (vx || vy) {
                vx = Math.abs((vx *= 0.65)) <= 0.002 ? 0 : vx;
                vy = Math.abs((vy *= 0.65)) <= 0.002 ? 0 : vy;
                if (!sx) { xSig.setWithVelocity(rx, vx); ySig.setWithVelocity(ry, vy); emit(); }
                return Boolean(vx || vy);
            }
            return false;
        },
    ];

    if (isWin()) { syncShared(true); measure(); el && ro?.observe(el); jobs.add(job); }

    return {
        get x() { return xSig.get(); },
        get y() { return ySig.get(); },
        get vx() { return xSig.velocity; },
        get vy() { return ySig.velocity; },
        get velocity() { return Math.hypot(xSig.velocity, ySig.velocity); },
        get pressed() { return pressed; },
        xSignal: xSig,
        ySignal: ySig,
        pressedSignal: pSig,
        subscribe: subSet(subs, () => dead),
        isIdle: idle,
        pause() { paused = true; },
        resume() { if (!dead) paused = false; },
        refresh() { if (!dead) measure(); },
        destroy() {
            if (dead) return;
            dead = true;
            jobs.delete(job);
            el && ro?.unobserve(el);
            sx?.destroy(); sy?.destroy(); xSig.destroy(); ySig.destroy(); pSig.destroy(); subs.clear();
            syncShared(false);
        },
    };
}

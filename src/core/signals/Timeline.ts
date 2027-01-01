import { Ticker } from '../Ticker';
import {
    createDomTarget,
    resolveDomElements,
    type DomPropKey,
    type DomPropSpec,
    type DomPropsMap,
    type FXTargetBinding,
    type TargetElementsInput,
} from '../targets/domTarget';
import { clamp, createSignal, isReducedMotionPreferred, type ReadableSignal } from './Signal';

export type EaseName =
    | 'linear'
    | 'power1.out'
    | 'power2.in'
    | 'power2.out'
    | 'power2.inOut'
    | 'power3.in'
    | 'power3.out'
    | 'power3.inOut'
    | 'expo.out'
    | 'expo.inOut'
    | 'back.out'
    | `cubic-bezier(${string})`;

export type EaseFn = (t: number) => number;
export type EaseInput = EaseName | EaseFn;
export interface StaggerConfig { each?: number; from?: 'start' | 'end' | 'center'; }
export type TweenPropValue = number | string | DomPropSpec;

export interface TweenVars extends Partial<Record<DomPropKey, TweenPropValue>> {
    duration?: number;
    delay?: number;
    stagger?: number | StaggerConfig;
    ease?: EaseInput;
    paused?: boolean;
    respectReducedMotion?: boolean;
    onUpdate?: (progress: number) => void;
    onComplete?: () => void;
}

export interface TimelineOptions {
    paused?: boolean;
    delay?: number;
    respectReducedMotion?: boolean;
    onUpdate?: (progress: number) => void;
    onComplete?: () => void;
}

export interface TimelineControl {
    readonly duration: number;
    readonly currentTime: number;
    readonly progress: ReadableSignal;
    to(targets: TargetElementsInput, vars: TweenVars, position?: number | string): this;
    addLabel(name: string, timeSec?: number): this;
    play(): this;
    pause(): this;
    seek(timeSec: number): this;
    reverse(): this;
    restart(): this;
    isIdle(): boolean;
    destroy(restore?: boolean): void;
}

type TwRow = [number, number, EaseFn, FXTargetBinding, ((p: number) => void) | undefined, (() => void) | undefined, number, number];

const CTRL_RE = /^(?:duration|delay|stagger|ease|paused|respectReducedMotion|onUpdate|onComplete)$/;
const pIn = (p: number): EaseFn => (t) => t ** p;
const pOut = (p: number): EaseFn => (t) => 1 - (1 - t) ** p;
const pIO = (p: number): EaseFn => (t) => (t < 0.5 ? 2 ** (p - 1) * t ** p : 1 - (-2 * t + 2) ** p * 0.5);
const qOut = pOut(2);
const EASES: Record<string, EaseFn> = {
    linear: (t) => t,
    'power1.out': qOut,
    'power2.in': pIn(2),
    'power2.out': qOut,
    'power2.inOut': pIO(2),
    'power3.in': pIn(3),
    'power3.out': pOut(3),
    'power3.inOut': pIO(3),
    'expo.out': (t) => (t >= 1 ? 1 : 1 - 2 ** (-10 * t)),
    'expo.inOut': (t) => (t <= 0 || t >= 1 ? t : t < 0.5 ? 2 ** (20 * t - 10) * 0.5 : 1 - 2 ** (-20 * t + 10) * 0.5),
    'back.out': (t) => { const u = t - 1; return 1 + u * u * (2.70158 * u + 1.70158); },
};

const bez = (a: number, b: number, t: number): number => (((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t + 3 * a) * t;

function resolveEase(ease?: EaseInput): EaseFn {
    if (typeof ease === 'function') return ease;
    if (!ease) return qOut;
    if (EASES[ease]) return EASES[ease];
    const m = /cubic-bezier\(/i.test(ease) ? ease.match(/-?\d*\.?\d+/g) : null;
    if (!m || m.length < 4) return qOut;
    const [x1, y1, x2, y2] = [+m[0], +m[1], +m[2], +m[3]];
    return (x) => {
        if (x <= 0 || x >= 1) return x <= 0 ? 0 : 1;
        let lo = 0, hi = 1, t = x;
        for (let i = 0; i < 12; i++) {
            const v = bez(x1, x2, t);
            if (Math.abs(v - x) < 1e-4) break;
            v < x ? (lo = t) : (hi = t);
            t = (lo + hi) * 0.5;
        }
        return bez(y1, y2, t);
    };
}

const toSpec = (el: HTMLElement, k: string, raw: TweenPropValue): DomPropSpec =>
    typeof raw === 'function' || Array.isArray(raw) || (typeof raw === 'object' && raw !== null)
        ? (raw as DomPropSpec)
        : k.startsWith('scale')
          ? [1, +raw]
          : k === 'opacity'
            ? [el.style.opacity ? +el.style.opacity : +raw >= 0.99 ? 0 : 1, +raw]
            : typeof raw === 'number'
              ? [0, raw]
              : ['0', String(raw)];

export function createTimeline(options: TimelineOptions = {}): TimelineControl {
    const rows: TwRow[] = [];
    const labels = new Map<string, number>();
    const rm = options.respectReducedMotion !== false;
    let dur = Math.max(0, options.delay ?? 0), cur = 0, dir: 1 | -1 = 1, playing = false, dead = false;
    let off: (() => void) | null = null;
    const prog = createSignal(0, () => dead || !playing);

    const stop = (): void => { playing = false; off?.(); off = null; };

    const renderAt = (t: number, fire: boolean): void => {
        cur = clamp(t, 0, dur);
        const gp = dur > 0 ? cur / dur : 1;
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            const rt = r[1] <= 0 ? (cur >= r[0] ? 1 : 0) : clamp((cur - r[0]) / r[1], 0, 1);
            if (rt !== r[7]) {
                const e = r[2]((r[7] = rt));
                r[3].apply(e, 0);
                if (fire) r[4]?.(e);
            }
            if (fire && dir === 1 && rt >= 1 && !r[6]) { r[6] = 1; r[5]?.(); }
            else if (rt < 1) r[6] = 0;
        }
        prog.setWithVelocity(gp, playing ? dir / Math.max(0.001, dur) : 0);
        if (fire) options.onUpdate?.(gp);
    };

    const tick = (_t: number, dt: number): void => {
        if (dead || !playing) return stop();
        const next = cur + dt * dir;
        if ((dir === 1 && next >= dur) || (dir === -1 && next <= 0)) {
            renderAt(dir === 1 ? dur : 0, true);
            stop();
            prog.setWithVelocity(dir === 1 ? 1 : 0, 0);
            return options.onComplete?.();
        }
        renderAt(next, true);
    };

    const start = (): void => {
        if (dead || !rows.length) return;
        if (rm && isReducedMotionPreferred()) { renderAt(dir === 1 ? dur : 0, true); stop(); return options.onComplete?.(); }
        if (!playing) { playing = true; off = Ticker.addWrite(tick); }
    };

    const posOf = (pos?: number | string): number => {
        if (pos === undefined) return dur;
        if (typeof pos === 'number') return Math.max(0, pos);
        const s = pos.trim();
        return /^[+-]=/.test(s)
            ? Math.max(0, dur + (s[0] === '-' ? -1 : 1) * (parseFloat(s.slice(2)) || 0))
            : (labels.get(s) ?? Math.max(0, parseFloat(s) || dur));
    };

    const api: TimelineControl = {
        get duration() { return dur; },
        get currentTime() { return cur; },
        progress: prog,
        to(targets, vars, position) {
            if (dead) return api;
            const els = resolveDomElements(targets);
            const d = Math.max(0, vars.duration ?? 0.6);
            const base = posOf(position) + Math.max(0, vars.delay ?? 0);
            const ease = resolveEase(vars.ease);
            const st = vars.stagger;
            const each = Math.max(0, (typeof st === 'number' ? st : st?.each) ?? 0);
            const from = typeof st === 'object' ? st.from : 'start';
            const props = Object.entries(vars).filter(([k, v]) => !CTRL_RE.test(k) && v !== undefined);

            els.forEach((el, i) => {
                const map: DomPropsMap = {};
                props.forEach(([k, v]) => (map[k as DomPropKey] = toSpec(el, k, v as TweenPropValue)));
                const sOff = !each || els.length <= 1 ? 0 : (from === 'end' ? els.length - 1 - i : from === 'center' ? Math.abs(i - (els.length - 1) * 0.5) : i) * each;
                const s = base + sOff;
                const last = i === els.length - 1;
                rows.push([s, d, ease, createDomTarget(el, map), last ? vars.onUpdate : undefined, last ? vars.onComplete : undefined, 0, -1]);
                if (s + d > dur) dur = s + d;
            });
            if (!options.paused && !vars.paused && els.length && !playing) start();
            return api;
        },
        addLabel(n, t) { labels.set(n, t !== undefined ? Math.max(0, t) : dur); return api; },
        play() { dir = 1; if (cur >= dur) cur = 0; start(); return api; },
        pause() { stop(); return api; },
        seek(t) { if (!dead) renderAt(t, false); return api; },
        reverse() { dir = -1; if (cur <= 0) cur = dur; start(); return api; },
        restart() { dir = 1; cur = 0; rows.forEach((r) => (r[6] = 0, r[7] = -1)); start(); return api; },
        isIdle: () => dead || !playing,
        destroy(restore = false) {
            if (dead) return;
            dead = true;
            stop();
            rows.forEach((r) => r[3].destroy(restore));
            rows.length = 0;
            labels.clear();
            prog.destroy();
        },
    };
    return api;
}

export const fxTo = (targets: TargetElementsInput, vars: TweenVars): TimelineControl =>
    createTimeline({ paused: vars.paused, respectReducedMotion: vars.respectReducedMotion }).to(targets, vars, 0);

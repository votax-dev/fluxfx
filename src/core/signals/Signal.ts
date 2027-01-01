export type SignalSubscriber = (value: number, velocity: number) => void;

export interface ReadableSignal {
    get(): number;
    readonly velocity: number;
    subscribe(fn: SignalSubscriber): () => void;
    isIdle(): boolean;
    destroy(): void;
}

export interface FluxSignal extends ReadableSignal {
    set(next: number, dtSec?: number): void;
    setWithVelocity(next: number, velocity: number): void;
}

export interface SpringOptionsLike {
    stiffness?: number;
    damping?: number;
    mass?: number;
    precision?: number;
    velocityPrecision?: number;
    initial?: number;
}

export const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v);
export const isWin = (): boolean => typeof window !== 'undefined';
export const makeRO = (cb: () => void): ResizeObserver | null => (typeof ResizeObserver !== 'undefined' ? new ResizeObserver(cb) : null);
export const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
export const subSet = <T>(subs: Set<T>, isDead: () => boolean) => (fn: T): (() => void) =>
    isDead() ? () => {} : (subs.add(fn), () => subs.delete(fn));

export const isReducedMotionPreferred = (): boolean =>
    isWin() && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

export const resolveSmoothConfig = (
    sm: boolean | number | SpringOptionsLike | undefined,
    k: number,
    c: number
): SpringOptionsLike | null =>
    !sm ? null : sm === true ? { stiffness: k, damping: c } : typeof sm === 'number' ? { stiffness: Math.max(20, sm), damping: Math.round(2 * Math.sqrt(Math.max(20, sm))) } : sm;

export const resolveTargetEl = (t: Element | Window | string | null | undefined): Element | null =>
    !t || !isWin() || t === window || t === document.documentElement || t === document.body
        ? null
        : typeof t === 'string'
          ? document.querySelector(t)
          : t instanceof Element
            ? t
            : null;

export const toggleEvents = (
    target: EventTarget | null | undefined,
    pairs: ReadonlyArray<readonly [string, EventListener]>,
    add: boolean
): void => {
    if (!target) return;
    for (const [ev, fn] of pairs) add ? target.addEventListener(ev, fn, { passive: true }) : target.removeEventListener(ev, fn);
};

export function createSignal(initial = 0, idleCheck?: () => boolean): FluxSignal {
    let val = Number.isFinite(initial) ? initial : 0, vel = 0, lastAt = 0, dead = false;
    const subs = new Set<SignalSubscriber>();

    const commit = (next: number, nv: number): void => {
        if (dead || !Number.isFinite(next)) return;
        const sv = Number.isFinite(nv) ? nv : 0;
        if (next === val && sv === vel) return;
        val = next;
        vel = sv;
        lastAt = nowMs();
        subs.forEach((fn) => fn(val, vel));
    };

    return {
        get: () => val,
        get velocity() { return vel; },
        set(next: number, dtSec?: number) {
            const dt = typeof dtSec === 'number' && dtSec > 0 ? dtSec : lastAt > 0 ? clamp((nowMs() - lastAt) * 0.001, 0.004, 0.25) : 0;
            commit(next, dt > 0 ? (next - val) / dt : 0);
        },
        setWithVelocity: commit,
        subscribe: subSet(subs, () => dead),
        isIdle: () => dead || (idleCheck ? idleCheck() : true),
        destroy() { dead = true; subs.clear(); vel = 0; },
    };
}

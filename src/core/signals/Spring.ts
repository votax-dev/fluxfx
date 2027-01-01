import { BufferPool } from '../BufferPool';
import { Ticker } from '../Ticker';
import { clamp, subSet, type ReadableSignal, type SignalSubscriber, type SpringOptionsLike } from './Signal';

export type SpringOptions = SpringOptionsLike;

export interface SpringSignal extends ReadableSignal {
    readonly target: number;
    set(target: number): void;
    jump(value: number): void;
}

export function createSpring(
    initialOrSource: number | ReadableSignal = 0,
    options: SpringOptions = {}
): SpringSignal {
    const src =
        typeof initialOrSource === 'object' && initialOrSource !== null
            ? (initialOrSource as ReadableSignal)
            : null;
    const init = src
        ? src.get()
        : typeof initialOrSource === 'number' && Number.isFinite(initialOrSource)
          ? initialOrSource
          : options.initial ?? 0;

    const k = Math.max(1, options.stiffness ?? 180);
    const c = Math.max(0.1, options.damping ?? 26);
    const invM = 1 / Math.max(0.05, options.mass ?? 1);
    const pEps = Math.max(1e-6, options.precision ?? 0.0005);
    const vEps = Math.max(1e-6, options.velocityPrecision ?? 0.001);

    // Pooled Float32Array(4): [value, target, velocity, active]
    const st = BufferPool.acquireVec4(init, init, 0, 0);
    const subs = new Set<SignalSubscriber>();
    let offTick: (() => void) | null = null;
    let offSrc: (() => void) | null = null;
    let dead = false;

    const emit = (): void => subs.forEach((fn) => fn(st[0], st[2]));
    const sleep = (): void => {
        st[3] = 0;
        offTick?.();
        offTick = null;
    };

    const step = (_t: number, dt: number): void => {
        if (dead) return sleep();
        let rem = clamp(dt, 0.001, 0.05);
        while (rem > 0) {
            const h = rem > 1 / 120 ? 1 / 120 : rem;
            st[2] += (-k * (st[0] - st[1]) - c * st[2]) * invM * h;
            st[0] += st[2] * h;
            rem -= h;
        }
        if (Math.abs(st[1] - st[0]) <= pEps && Math.abs(st[2]) <= vEps) {
            st[0] = st[1];
            st[2] = 0;
            sleep();
        }
        emit();
    };

    const snap = (v: number): void => {
        const ch = st[0] !== v || st[2] !== 0;
        st[0] = st[1] = v;
        st[2] = 0;
        sleep();
        if (ch) emit();
    };

    const setTarget = (next: number): void => {
        if (dead || !Number.isFinite(next)) return;
        st[1] = next;
        if (Math.abs(next - st[0]) <= pEps && Math.abs(st[2]) <= vEps) return snap(next);
        if (!offTick) {
            st[3] = 1;
            offTick = Ticker.addWrite(step);
        }
    };

    if (src) offSrc = src.subscribe(setTarget);

    return {
        get: () => st[0],
        get target() { return st[1]; },
        get velocity() { return st[2]; },
        set: setTarget,
        jump(v: number) { if (!dead && Number.isFinite(v)) snap(v); },
        subscribe: subSet(subs, () => dead),
        isIdle: () => dead || st[3] === 0,
        destroy(): void {
            if (dead) return;
            dead = true;
            sleep();
            offSrc?.();
            offSrc = null;
            subs.clear();
            BufferPool.releaseVec4(st);
        },
    };
}

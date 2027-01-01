export type ProtectionTier = 0 | 1 | 2 | 3;
export type ProtectionLabel = 'normal' | 'reduced-res' | 'low-fps' | 'survival';

export interface PerformanceGuardSnapshot {
    tier: ProtectionTier;
    label: ProtectionLabel;
    avgFrameMs: number;
    slowFrameRatio: number;
}

export type ProtectionTierListener = (tier: ProtectionTier, prevTier: ProtectionTier) => void;

const LABELS: readonly ProtectionLabel[] = ['normal', 'reduced-res', 'low-fps', 'survival'];

interface Chan {
    push(ms: number, now: number): void;
    reset(): void;
    ready(now: number, stale: number): boolean;
    calc(): [number, number];
}

function makeChan(size: number): Chan {
    const buf = new Float32Array(size);
    let idx = 0, cnt = 0, at = 0;
    return {
        push(ms, now) {
            buf[idx] = ms;
            idx = (idx + 1) % size;
            if (cnt < size) cnt++;
            at = now;
        },
        reset() { idx = cnt = at = 0; },
        ready: (now, stale) => cnt >= size && now - at <= stale,
        calc() {
            if (!cnt) return [0, 0];
            let s = 0, sl = 0;
            for (let i = 0; i < cnt; i++) {
                const v = buf[i];
                s += v;
                if (v > 26) sl++;
            }
            return [s / cnt, sl / cnt];
        },
    };
}

export class PerformanceGuard {
    public recordMainThread!: (rawDeltaMs: number, now: number) => void;
    public recordGpuFrame!: (frameTimeMs: number, targetFps: number, now: number) => void;
    public resetMainThread!: () => void;
    public resetAll!: (resetTier?: boolean) => void;
    public onTierChange!: (listener: ProtectionTierListener) => () => void;
    public getSnapshot!: () => PerformanceGuardSnapshot;
    private _t!: () => ProtectionTier;

    constructor() {
        const mainC = makeChan(30);
        const gpuC = makeChan(12);
        const subs = new Set<ProtectionTierListener>();
        let tier: ProtectionTier = 0, lastEval = 0, lastTr = 0, bad = 0, good = 0, lastAvg = 0, lastSlow = 0;
        let probe: ReturnType<typeof setTimeout> | null = null;

        const clearProbe = () => { if (probe !== null) { clearTimeout(probe); probe = null; } };
        const setTier = (next: ProtectionTier, now: number) => {
            if (next === tier) return;
            const prev = tier;
            tier = next;
            lastTr = now;
            next === 3 ? schedProbe() : clearProbe();
            subs.forEach((cb) => cb(next, prev));
        };
        const schedProbe = () => {
            clearProbe();
            if (typeof setTimeout !== 'function') return;
            probe = setTimeout(() => {
                probe = null;
                if (tier !== 3) return;
                if (typeof document !== 'undefined' && document.hidden) return schedProbe();
                mainC.reset(); gpuC.reset(); bad = good = 0; setTier(2, performance.now());
            }, 6000);
        };
        const evalNow = (now: number) => {
            if (now - lastEval < 400) return;
            lastEval = now;
            const mr = mainC.ready(now, 1500), gr = gpuC.ready(now, 2500);
            if (!mr && !gr) return;
            let avg = 0, slow = 0;
            if (mr) {
                const [a, sl] = mainC.calc();
                avg = Math.max(avg, a >= 30.5 && a <= 36.5 && sl >= 0.85 ? a * 0.5 : (slow = Math.max(slow, sl), a));
            }
            if (gr) { const [a, sl] = gpuC.calc(); avg = Math.max(avg, a); slow = Math.max(slow, sl); }
            lastAvg = avg; lastSlow = slow;
            if (avg > 22.5 || slow >= 0.35) {
                good = 0;
                if (++bad >= 2 && tier < 3 && now - lastTr >= 2000) { setTier((tier + 1) as ProtectionTier, now); bad = 0; }
            } else if (avg < 18.2 && slow < 0.1) {
                bad = 0;
                if (tier > 0 && ++good >= 3 && now - lastTr >= 5000) { setTier((tier - 1) as ProtectionTier, now); good = 0; }
            } else bad = good = 0;
        };

        Object.assign(this, {
            _t: () => tier,
            recordMainThread: (ms: number, now: number) => { if (ms > 0 && ms <= 250) { mainC.push(ms, now); evalNow(now); } },
            recordGpuFrame: (ms: number, fps: number, now: number) => { if (ms > 0 && ms <= 250 && fps > 0) { gpuC.push(ms * (fps / 60), now); evalNow(now); } },
            resetMainThread: () => mainC.reset(),
            resetAll: (resetTier = false) => {
                mainC.reset(); gpuC.reset();
                bad = good = lastAvg = lastSlow = lastEval = 0;
                if (resetTier) {
                    clearProbe();
                    if (tier !== 0) { const p = tier; tier = 0; lastTr = 0; subs.forEach((cb) => cb(0, p)); }
                }
            },
            onTierChange: (fn: ProtectionTierListener) => { subs.add(fn); return () => subs.delete(fn); },
            getSnapshot: () => ({
                tier,
                label: LABELS[tier],
                avgFrameMs: Math.round(lastAvg * 100) / 100,
                slowFrameRatio: Math.round(lastSlow * 1000) / 1000,
            }),
        });
    }

    public get tier(): ProtectionTier { return this._t(); }
    public get label(): ProtectionLabel { return LABELS[this._t()]; }
}

const gHost = globalThis as unknown as { __FLUXFX_PERF_GUARD__?: PerformanceGuard };
export const performanceGuard: PerformanceGuard =
    gHost.__FLUXFX_PERF_GUARD__ ?? (gHost.__FLUXFX_PERF_GUARD__ = new PerformanceGuard());

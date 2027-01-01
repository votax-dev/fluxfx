import { performanceGuard } from './PerformanceGuard';
import type { TickCallback, TickPhase } from './types';

export type VisibilityChangeCallback = (hidden: boolean) => void;

export class CentralizedTicker {
    public onVisibilityChange!: (callback: VisibilityChangeCallback) => () => void;
    public add!: (callback: TickCallback, phase?: TickPhase) => () => void;
    public addRead!: (callback: TickCallback) => () => void;
    public addWrite!: (callback: TickCallback) => () => void;
    public remove!: (callback: TickCallback, phase?: TickPhase) => void;
    private _s!: () => [boolean, number, boolean, number];

    constructor() {
        const reads = new Set<TickCallback>();
        const writes = new Set<TickCallback>();
        const visSubs = new Set<VisibilityChangeCallback>();
        let raf: number | null = null, startT = 0, lastT = 0, hidAt = 0, avgMs = 0;
        let hidden = typeof document !== 'undefined' ? document.hidden : false;

        const count = () => reads.size + writes.size;
        const stop = () => {
            if (raf !== null && typeof window !== 'undefined') { window.cancelAnimationFrame(raf); raf = null; }
            lastT = avgMs = 0;
            performanceGuard.resetMainThread();
        };
        const tick = (now: number) => {
            if (!count() || hidden) return stop();
            if (!startT) startT = now;
            const raw = lastT ? now - lastT : 16.67;
            lastT = now;
            if (raw > 0 && raw < 500) avgMs = avgMs ? avgMs * 0.9 + raw * 0.1 : raw;
            performanceGuard.recordMainThread(raw, now);
            const tSec = (now - startT) * 0.001;
            const dSec = Math.min(raw, 100) * 0.001;
            reads.forEach((cb) => { try { cb(tSec, dSec, now); } catch (e) { console.error('[FluxFX:Ticker]', e); } });
            writes.forEach((cb) => { try { cb(tSec, dSec, now); } catch (e) { console.error('[FluxFX:Ticker]', e); } });
            if (count() && !hidden) raf = window.requestAnimationFrame(tick);
            else { raf = null; stop(); }
        };
        const start = () => {
            if (raf === null && typeof window !== 'undefined' && !hidden) { lastT = 0; raf = window.requestAnimationFrame(tick); }
        };

        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', () => {
                hidden = document.hidden;
                const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
                if (hidden) { hidAt = now; stop(); performanceGuard.resetAll(); }
                else if (count()) {
                    if (hidAt && startT) startT += Math.max(0, now - hidAt);
                    hidAt = lastT = 0;
                    start();
                }
                visSubs.forEach((cb) => { try { cb(hidden); } catch {} });
            });
        }

        const remove = (cb: TickCallback, phase?: TickPhase) => {
            if (phase === 'read') reads.delete(cb);
            else if (phase === 'write') writes.delete(cb);
            else { reads.delete(cb); writes.delete(cb); }
            if (!count()) stop();
        };
        const add = (cb: TickCallback, phase: TickPhase = 'write') => {
            const wasEmpty = !count();
            (phase === 'read' ? reads : writes).add(cb);
            if (wasEmpty && count()) start();
            return () => remove(cb, phase);
        };

        Object.assign(this, {
            onVisibilityChange: (cb: VisibilityChangeCallback) => { visSubs.add(cb); return () => visSubs.delete(cb); },
            add,
            addRead: (cb: TickCallback) => add(cb, 'read'),
            addWrite: (cb: TickCallback) => add(cb, 'write'),
            remove,
            _s: () => [hidden, count(), raf !== null, avgMs],
        });
    }

    public get isHidden(): boolean { return this._s()[0]; }
    public get activeCount(): number { return this._s()[1]; }
    public get isRunning(): boolean { return this._s()[2]; }
    public get frameTimeMs(): number { const s = this._s(); return s[2] && s[3] > 0 ? Math.round(s[3] * 100) / 100 : 0; }
    public get fps(): number { const s = this._s(); return s[2] && s[3] > 0 ? Math.round(1000 / s[3]) : 0; }
}

const gHost = globalThis as unknown as { __FLUXFX_TICKER__?: CentralizedTicker };
export const Ticker: CentralizedTicker = gHost.__FLUXFX_TICKER__ ?? (gHost.__FLUXFX_TICKER__ = new CentralizedTicker());
export const ticker = Ticker;

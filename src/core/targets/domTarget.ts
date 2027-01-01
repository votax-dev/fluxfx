import { Ticker } from '../Ticker';
import { clamp, type ReadableSignal, type SignalSubscriber } from '../signals/Signal';

export type TargetElementsInput = Element | HTMLElement | NodeListOf<Element> | ArrayLike<Element> | string | null | undefined;
export type TransformPropKey = 'x' | 'y' | 'z' | 'scale' | 'scaleX' | 'scaleY' | 'rotate' | 'rotateX' | 'rotateY' | 'skewX' | 'skewY';
export type DomPropKey = TransformPropKey | 'opacity' | 'clipPath' | `--${string}`;
export interface DomKeyframe { at: number; value: number | string; }
export interface DomPropRangeObj { from: number | string; to: number | string; unit?: string; }
export type DomPropSpec = [number, number] | [string, string] | DomPropRangeObj | DomKeyframe[] | ((progress: number, velocity: number) => number | string);
export type DomPropsMap = Partial<Record<DomPropKey, DomPropSpec>>;

export interface FXTargetBinding {
    apply(progress: number, velocity?: number): void;
    pause(): void;
    resume(): void;
    refresh(): void;
    destroy(restore?: boolean): void;
}
export interface FXBindingHandle {
    destroy(restore?: boolean): void;
    pause(): void;
    resume(): void;
    refresh(): void;
}

type EvalFn = (t: number, vel: number) => string;
type ElRec = [HTMLElement, string, string, string[], string, string, string[], TfRec | null];
interface TfRec { o: string; c: string; l: Set<string[]>; }

const TF_KEYS = 'x,y,z,scale,scaleX,scaleY,rotate,rotateX,rotateY,skewX,skewY'.split(',');
const elTf = new WeakMap<HTMLElement, TfRec>();
const mergeBuf: string[] = new Array(11).fill('');
const NUM_RE = /-?\d*\.?\d+/g;
const r3 = (n: number): number => Math.round(n * 1e3) / 1e3 || 0;

const composeTf = (b: string[]): string => {
    let s = b[0] || b[1] || b[2] ? `translate3d(${b[0] || '0px'},${b[1] || '0px'},${b[2] || '0px'})` : '';
    for (let i = 3; i < 11; i++) if (b[i]) s += `${s ? ' ' : ''}${TF_KEYS[i]}(${b[i]})`;
    return s;
};

const mergeLayers = (layers: Set<string[]>): string => {
    mergeBuf.fill('');
    layers.forEach((ch) => { for (let i = 0; i < 11; i++) if (ch[i]) mergeBuf[i] = ch[i]; });
    return composeTf(mergeBuf);
};

function interpStr(a: string, b: string): EvalFn {
    const pa = a.split(NUM_RE), pb = b.split(NUM_RE), na = a.match(NUM_RE), nb = b.match(NUM_RE);
    if (na && nb && na.length === nb.length && pa.every((x, i) => x === pb[i])) {
        const fa = na.map(Number), fb = nb.map(Number);
        return (t) => pa.reduce((o, s, i) => o + (i ? r3(fa[i - 1] + (fb[i - 1] - fa[i - 1]) * t) : '') + s, '');
    }
    return (t) => (t < 0.5 ? a : b);
}

function compileSpec(spec: DomPropSpec, defUnit: string, clampOp = false): EvalFn {
    const fmt = (n: number, u: string) => `${r3(clampOp ? clamp(n, 0, 1) : n)}${u}`;
    if (typeof spec === 'function') return (t, v) => { const o = spec(t, v); return typeof o === 'number' ? fmt(o, defUnit) : String(o); };
    if (Array.isArray(spec) && spec.length && typeof spec[0] === 'object') {
        const fs = (spec as DomKeyframe[]).slice().sort((a, b) => a.at - b.at), last = fs.length - 1;
        if (!last) return () => String(fs[0].value);
        const segs = fs.slice(0, -1).map((f, i) => compileSpec([f.value, fs[i + 1].value] as [string, string], defUnit, clampOp));
        return (t, v) => {
            let i = 0;
            while (i < last - 1 && t > fs[i + 1].at) i++;
            return segs[i](clamp((t - fs[i].at) / Math.max(1e-6, fs[i + 1].at - fs[i].at), 0, 1), v);
        };
    }
    const arr = Array.isArray(spec);
    const fRaw = (arr ? spec[0] : (spec as DomPropRangeObj).from) as number | string;
    const tRaw = (arr ? spec[1] : (spec as DomPropRangeObj).to) as number | string;
    const u = (!arr ? (spec as DomPropRangeObj).unit : undefined) ?? defUnit;
    if (typeof fRaw === 'number' && typeof tRaw === 'number') return (t) => fmt(fRaw + (tRaw - fRaw) * t, u);
    return interpStr(typeof fRaw === 'number' ? `${fRaw}${u}` : fRaw, typeof tRaw === 'number' ? `${tRaw}${u}` : tRaw);
}

export const resolveDomElements = (input: TargetElementsInput): HTMLElement[] =>
    !input
        ? []
        : typeof input === 'string'
          ? typeof document !== 'undefined'
              ? [...document.querySelectorAll<HTMLElement>(input)]
              : []
          : (input as Element).nodeType === 1
            ? [input as HTMLElement]
            : typeof (input as ArrayLike<Element>).length === 'number'
              ? Array.from(input as ArrayLike<HTMLElement>).filter((e) => Boolean(e?.style))
              : [];

export function createDomTarget(targets: TargetElementsInput, props: DomPropsMap): FXTargetBinding {
    const els = resolveDomElements(targets);
    const tfFns: Array<[number, EvalFn]> = [];
    TF_KEYS.forEach((k, i) => {
        const sp = props[k as DomPropKey];
        if (sp !== undefined) tfFns.push([i, compileSpec(sp, i < 3 ? 'px' : i >= 6 ? 'deg' : '')]);
    });
    const hasTf = tfFns.length > 0;
    const ch: string[] = hasTf ? new Array(11).fill('') : [];
    const fOp = props.opacity !== undefined ? compileSpec(props.opacity, '', true) : null;
    const fCl = props.clipPath !== undefined ? compileSpec(props.clipPath, '') : null;
    const vars: Array<[string, EvalFn]> = [];
    Object.entries(props).forEach(([k, sp]) => k.startsWith('--') && sp !== undefined && vars.push([k, compileSpec(sp, '')]));
    const varBuf: string[] = vars.map(() => '');

    const recs: ElRec[] = els.map((e) => {
        const s = e.style;
        let tr: TfRec | null = null;
        if (hasTf) {
            tr = elTf.get(e) ?? { o: s.transform, c: '', l: new Set() };
            elTf.set(e, tr);
            tr.l.add(ch);
        }
        return [e, s.opacity, s.clipPath, vars.map(([k]) => s.getPropertyValue(k)), '', '', vars.map(() => ''), tr];
    });

    let paused = false, dead = false, lp = 0, lv = 0, ran = false;

    const apply = (t: number, vel = 0): void => {
        if (dead || paused) return;
        lp = t; lv = vel; ran = true;
        let singleTf = '';
        if (hasTf) {
            tfFns.forEach(([i, fn]) => (ch[i] = fn(t, vel)));
            singleTf = composeTf(ch);
        }
        const op = fOp ? fOp(t, vel) : '';
        const cl = fCl ? fCl(t, vel) : '';
        vars.forEach(([, fn], j) => (varBuf[j] = fn(t, vel)));

        recs.forEach((r) => {
            const s = r[0].style, tr = r[7];
            if (tr) {
                const out = tr.l.size > 1 ? mergeLayers(tr.l) : singleTf;
                if (tr.c !== out) s.transform = tr.c = out;
            }
            if (fOp && r[4] !== op) s.opacity = r[4] = op;
            if (fCl && r[5] !== cl) s.clipPath = r[5] = cl;
            vars.forEach(([k], j) => { if (r[6][j] !== varBuf[j]) s.setProperty(k, (r[6][j] = varBuf[j])); });
        });
    };

    return {
        apply,
        pause() { paused = true; },
        resume() { paused = false; ran && apply(lp, lv); },
        refresh() {
            if (!dead && !paused && ran) {
                recs.forEach((r) => { if (r[7]) r[7].c = ''; r[4] = r[5] = ''; r[6].fill(''); });
                apply(lp, lv);
            }
        },
        destroy(restore = true) {
            if (dead) return;
            dead = true;
            recs.forEach((r) => {
                const s = r[0].style, tr = r[7];
                if (tr) {
                    tr.l.delete(ch);
                    if (!tr.l.size) { elTf.delete(r[0]); if (restore) s.transform = tr.o; }
                    else if (restore) s.transform = tr.c = mergeLayers(tr.l);
                }
                if (restore) {
                    fOp && (s.opacity = r[1]);
                    fCl && (s.clipPath = r[2]);
                    vars.forEach(([k], j) => (r[3][j] ? s.setProperty(k, r[3][j]) : s.removeProperty(k)));
                }
            });
            recs.length = 0;
        },
    };
}

export type SignalBindingItem = FXTargetBinding | SignalSubscriber;

export function bindSignal(signal: ReadableSignal, bindings: SignalBindingItem | SignalBindingItem[]): FXBindingHandle {
    const list = Array.isArray(bindings) ? bindings : [bindings];
    let paused = false, dead = false, dirty = false, pv = signal.get(), pvel = signal.velocity;
    let off: (() => void) | null = null;

    const flush = () => {
        off?.(); off = null;
        if (dead || paused || !dirty) return;
        dirty = false;
        list.forEach((it) => (typeof it === 'function' ? it(pv, pvel) : it.apply(pv, pvel)));
    };
    const sched = (v: number, vel: number) => {
        if (dead || paused) return;
        pv = v; pvel = vel; dirty = true;
        if (!off) off = Ticker.addWrite(flush);
    };
    const unsub = signal.subscribe(sched);
    sched(signal.get(), signal.velocity);
    const all = (m: 'pause' | 'resume' | 'refresh') => list.forEach((it) => typeof it !== 'function' && it[m]());

    return {
        pause() { paused = true; all('pause'); },
        resume() { if (!dead && paused) { paused = false; all('resume'); sched(signal.get(), signal.velocity); } },
        refresh() { if (!dead) { all('refresh'); sched(signal.get(), signal.velocity); } },
        destroy(restore = true) {
            if (dead) return;
            dead = true; unsub(); off?.(); off = null;
            list.forEach((it) => typeof it !== 'function' && it.destroy(restore));
        },
    };
}

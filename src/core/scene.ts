import type { FluxEngine } from './Engine';
import type { FXOptions } from './types';

export type SceneEffectName =
    | 'aurora' | 'liquid-metal' | 'fluid' | 'ink' | 'aetheria' | 'prism-3d'
    | 'brush-reveal' | 'fracture-surface-reveal' | 'face-react' | 'starfield-warp'
    | 'tilt-3d' | 'pendulum' | 'magnetic' | 'depth-carousel' | 'motion-scrub'
    | 'card-stack' | 'card-reveal' | 'typewriter' | 'count-up' | 'flip-card' | 'frosted-hand';

const SUPPORTED = new Set(
    'aurora,liquid-metal,fluid,ink,aetheria,prism-3d,brush-reveal,fracture-surface-reveal,face-react,starfield-warp,tilt-3d,pendulum,magnetic,depth-carousel,motion-scrub,card-stack,card-reveal,typewriter,count-up,flip-card,frosted-hand'.split(',')
);

export interface SceneEffect {
    id: string;
    effect: SceneEffectName;
    target: string;
    when?: 'load' | 'visible';
    options?: FXOptions;
}

export interface FluxScene {
    version: 1;
    effects: SceneEffect[];
}

export interface SceneOperation extends SceneEffect {}

const fail = (msg: string): never => {
    throw new TypeError(`[FluxFX] Invalid ${msg}`);
};

export function compileScene(scene: FluxScene): SceneOperation[] {
    if (!scene || scene.version !== 1 || !Array.isArray(scene.effects)) fail('scene');
    const ids = new Set<string>();
    return scene.effects.map((e, i) => {
        if (!e || typeof e !== 'object' || !e.id?.trim() || ids.has(e.id)) fail(`id at ${i}`);
        if (!SUPPORTED.has(e.effect)) fail(`effect "${String(e.effect)}"`);
        if (typeof e.target !== 'string' || !e.target.trim()) fail(`target "${e.id}"`);
        if (e.when !== undefined && e.when !== 'load' && e.when !== 'visible') fail(`when "${e.id}"`);
        if (typeof document !== 'undefined') {
            try { document.createDocumentFragment().querySelector(e.target); }
            catch { fail(`selector "${e.target}"`); }
        }
        ids.add(e.id);
        return { ...e, when: e.when ?? 'load' };
    });
}

export function mountScene(root: ParentNode, plan: SceneOperation[], engine: Pick<FluxEngine, 'apply'>): () => void {
    const cleanups: Array<() => void> = [];
    const obs: IntersectionObserver[] = [];
    let dead = false;
    const dispose = (): void => {
        if (dead) return;
        dead = true;
        obs.forEach((o) => o.disconnect());
        cleanups.splice(0).forEach((fn) => fn());
    };

    for (const op of plan) {
        let targets: HTMLElement[] = [];
        try { targets = Array.from(root.querySelectorAll<HTMLElement>(op.target)); }
        catch { dispose(); fail(`selector "${op.target}"`); }
        if (typeof HTMLElement !== 'undefined' && root instanceof HTMLElement && root.matches(op.target)) targets.unshift(root);

        for (const el of targets) {
            const mount = () => { if (!dead) cleanups.push(engine.apply(el, op.effect, op.options ?? {})); };
            if (op.when !== 'visible' || typeof IntersectionObserver === 'undefined') { mount(); continue; }
            const io = new IntersectionObserver((recs) => {
                if (!recs.some((r) => r.isIntersecting)) return;
                io.disconnect();
                mount();
            }, { rootMargin: '50px' });
            io.observe(el);
            obs.push(io);
        }
    }
    return dispose;
}

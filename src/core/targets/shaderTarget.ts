import { getWebGLBridge } from '../webglRegistry';
import { resolveTargetEl } from '../signals/Signal';
import type { UniformValue } from '../types';
import type { FXTargetBinding } from './domTarget';

export interface UniformSetterLike {
    setUniform(name: string, value: UniformValue): void;
}

export type ShaderTargetInput = Element | string | UniformSetterLike | null | undefined;
export type ShaderUniformSpec = [number, number] | ((progress: number, velocity: number) => UniformValue);
export type ShaderUniformMap = Record<string, ShaderUniformSpec>;

export interface ShaderTargetOptions {
    warn?: boolean;
}

export function createShaderTarget(
    target: ShaderTargetInput,
    uniformMap: ShaderUniformMap,
    options: ShaderTargetOptions = {}
): FXTargetBinding {
    const entries = Object.entries(uniformMap);
    const cache = new Map<string, number>();
    let setter: UniformSetterLike | null =
        target && typeof target === 'object' && 'setUniform' in target ? (target as UniformSetterLike) : null;
    let el = setter ? null : (resolveTargetEl(target as Element | string | null | undefined) as HTMLElement | null);

    let paused = false;
    let dead = false;
    let warned = false;
    let lp = 0;
    let lv = 0;
    let ran = false;

    const push = (k: string, v: UniformValue): boolean =>
        setter ? (setter.setUniform(k, v), true) : Boolean(el && getWebGLBridge()?.setUniformForElement?.(el, k, v));

    const apply = (t: number, vel = 0): void => {
        if (dead || paused) return;
        lp = t;
        lv = vel;
        ran = true;
        let ok = false;
        for (let i = 0; i < entries.length; i++) {
            const [k, sp] = entries[i];
            const v: UniformValue = typeof sp === 'function' ? sp(t, vel) : sp[0] + (sp[1] - sp[0]) * t;
            if (typeof v === 'number') {
                const r = Math.round(v * 1e4) / 1e4;
                if (cache.get(k) === r) {
                    ok = true;
                } else if (push(k, r)) {
                    cache.set(k, r);
                    ok = true;
                }
            } else if (push(k, v)) {
                ok = true;
            }
        }
        if (!ok && entries.length && options.warn !== false && !warned) {
            warned = true;
            console.warn('[FluxFX:shader] No active WebGL2 instance.');
        }
    };

    return {
        apply,
        pause() {
            paused = true;
        },
        resume() {
            paused = false;
            if (ran) apply(lp, lv);
        },
        refresh() {
            cache.clear();
            if (ran && !paused && !dead) apply(lp, lv);
        },
        destroy() {
            dead = true;
            setter = el = null;
            cache.clear();
        },
    };
}

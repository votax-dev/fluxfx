import type { FluxEngine } from './core/Engine';
import type { FXPlugin } from './core/types';
import { auroraEffect } from './effects/webgl/aurora';
import { liquidMetalEffect } from './effects/webgl/liquidMetal';
import { fluidEffect } from './effects/webgl/fluid';
import { inkEffect } from './effects/webgl/ink';
import { aetheriaEffect } from './effects/webgl/aetheria';
import { prism3dEffect } from './effects/webgl/prism3d';
import { brushRevealEffect } from './effects/webgl/brushReveal';
import { fractureSurfaceRevealEffect } from './effects/webgl/fractureSurfaceReveal';
import { faceReactEffect } from './effects/webgl/faceReact';
import { starfieldWarpEffect } from './effects/webgl/patterns';
import { WebGLQuad } from './core/webGLQuad';
import {
    createSharedShader,
    mountShader,
    SharedWebGLStage,
    sharedWebGLStage,
    type SharedShaderSlot,
    type SharedSlotOptions,
    type SharedStageOptions,
    type SharedStageStats,
} from './core/SharedWebGLStage';
import { createWebGLEffect } from './effects/webgl/factory';
import type { WebGLEffectConfig } from './effects/webgl/factory';

export {
    auroraEffect,
    liquidMetalEffect,
    fluidEffect,
    inkEffect,
    aetheriaEffect,
    prism3dEffect,
    brushRevealEffect,
    fractureSurfaceRevealEffect,
    faceReactEffect,
    starfieldWarpEffect,
    WebGLQuad,
    SharedWebGLStage,
    sharedWebGLStage,
    mountShader,
    createSharedShader,
    createWebGLEffect,
};
export type {
    WebGLEffectConfig,
    SharedStageOptions,
    SharedSlotOptions,
    SharedShaderSlot,
    SharedStageStats,
};

export const webglEffects: readonly FXPlugin[] = [
    auroraEffect,
    liquidMetalEffect,
    fluidEffect,
    inkEffect,
    aetheriaEffect,
    prism3dEffect,
    brushRevealEffect,
    fractureSurfaceRevealEffect,
    faceReactEffect,
    starfieldWarpEffect,
];

/** Registers all 10 WebGL2 shader effects onto a FluxEngine instance. */
export function registerWebGLEffects(target: Pick<FluxEngine, 'register'>): void {
    for (let i = 0; i < webglEffects.length; i++) {
        target.register(webglEffects[i]);
    }
}

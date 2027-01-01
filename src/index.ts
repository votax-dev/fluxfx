import { engine, FluxEngine } from './core/Engine';
import { auroraEffect } from './effects/webgl/aurora';
import { liquidMetalEffect } from './effects/webgl/liquidMetal';
import { fluidEffect } from './effects/webgl/fluid';
import { inkEffect } from './effects/webgl/ink';
import { aetheriaEffect } from './effects/webgl/aetheria';
import { prism3dEffect } from './effects/webgl/prism3d';
import { brushRevealEffect } from './effects/webgl/brushReveal';
import { patternEffects } from './effects/webgl/patterns';
import { tilt3dEffect } from './effects/dom/tilt3d';
import { pendulumEffect } from './effects/dom/pendulum';
import { magneticEffect } from './effects/dom/magnetic';
import { depthCarouselEffect } from './effects/dom/depthCarousel';
import { motionScrubEffect } from './effects/dom/motionScrub';
import { cardStackEffect } from './effects/dom/cardStack';
import { cardRevealEffect } from './effects/dom/cardReveal';
import { typewriterEffect, countUpEffect } from './effects/dom/text';
import { flipCardEffect } from './effects/dom/ui';
import { frostedHandEffect } from './effects/dom/frostedHand';
import { fractureSurfaceRevealEffect } from './effects/webgl/fractureSurfaceReveal';
import { faceReactEffect } from './effects/webgl/faceReact';
import { compileScene, mountScene } from './core/scene';
import { fx as coreFx } from './core/fx';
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
import { createVideoTarget, videoTarget } from './video/videoTarget';
import {
    extractTexturePreloads,
    injectPreloadLinks,
    renderPreloadLinkTags,
    scheduleAfterHydration,
} from './core/lcp';

engine
    .register(auroraEffect)
    .register(liquidMetalEffect)
    .register(fluidEffect)
    .register(inkEffect)
    .register(aetheriaEffect)
    .register(prism3dEffect)
    .register(brushRevealEffect)
    .register(tilt3dEffect)
    .register(pendulumEffect)
    .register(magneticEffect)
    .register(depthCarouselEffect)
    .register(motionScrubEffect)
    .register(cardStackEffect)
    .register(cardRevealEffect)
    .register(typewriterEffect)
    .register(countUpEffect)
    .register(flipCardEffect)
    .register(frostedHandEffect);

patternEffects.forEach((fx) => engine.register(fx));
engine.register(fractureSurfaceRevealEffect);
engine.register(faceReactEffect);

const stageApi = {
    mount: mountShader,
    configure: (options: SharedStageOptions) => sharedWebGLStage.configure(options),
    getStats: (): SharedStageStats => sharedWebGLStage.getStats(),
    pause: () => sharedWebGLStage.pause(),
    resume: () => sharedWebGLStage.resume(),
    destroy: () => sharedWebGLStage.destroy(),
} as const;

export const fx = {
    ...coreFx,
    video: createVideoTarget,
    stage: stageApi,
} as const;

export type FluxFxApi = typeof fx;

export const FluxFX: FluxEngine = engine;
export {
    FluxEngine,
    createVideoTarget,
    videoTarget,
    SharedWebGLStage,
    sharedWebGLStage,
    mountShader,
    createSharedShader,
};
export type {
    SharedShaderSlot,
    SharedSlotOptions,
    SharedStageOptions,
    SharedStageStats,
};
export { compileScene, mountScene };
export {
    extractTexturePreloads,
    injectPreloadLinks,
    renderPreloadLinkTags,
    scheduleAfterHydration,
};
export type { FluxPreloadAsset } from './core/lcp';
export type { FluxScene, SceneEffect, SceneEffectName, SceneOperation } from './core/scene';
export type { AutoObserveOptions, FluxStats, InitOptions } from './core/Engine';
export type {
    DomKeyframe,
    DomPropKey,
    DomPropRangeObj,
    DomPropSpec,
    DomPropsMap,
    EaseFn,
    EaseInput,
    EaseName,
    FluxSignal,
    FXBindingHandle,
    FXTargetBinding,
    PointerDriverOptions,
    PointerSignal,
    PointerState,
    PointerSubscriber,
    PointerTargetInput,
    ReadableSignal,
    ScrollDriverOptions,
    ScrollSignal,
    ScrollTargetInput,
    ShaderTargetInput,
    ShaderTargetOptions,
    ShaderUniformMap,
    ShaderUniformSpec,
    SignalBindingItem,
    SignalSubscriber,
    SpringOptions,
    SpringSignal,
    StaggerConfig,
    TargetElementsInput,
    TimelineControl,
    TimelineOptions,
    TransformPropKey,
    TweenPropValue,
    TweenVars,
    UniformSetterLike,
} from './core/fx';
export type {
    VideoRenderMode,
    VideoScrubTier,
    VideoSourceLadder,
    VideoTargetBinding,
    VideoTargetInput,
    VideoTargetOptions,
    VideoTargetStats,
} from './video/videoTarget';
export { WebGLQuad } from './core/webGLQuad';
export { createWebGLEffect } from './effects/webgl/factory';
export type { WebGLEffectConfig } from './effects/webgl/factory';
export type {
    BrushRevealOptions,
    CardRevealOptions,
    CardStackOptions,
    DeferMode,
    DeviceOptions,
    DevicePreset,
    DeviceTarget,
    DeviceTargetList,
    FaceReactCustomZone,
    FaceReactDeformMode,
    FaceReactEmotionDetail,
    FaceReactEmotionState,
    FaceReactGestureDetail,
    FaceReactZoneInput,
    FaceReactZonesConfig,
    FrostedHandBlendMode,
    FrostedHandOptions,
    FrostedHandTone,
    FXPlugin,
    FXInstance,
    FXOptions,
    FXVideoStats,
    ImageFitMode,
    ImagePosition,
    ImageTextureDescriptor,
    LayerMode,
    MediaTextureSource,
    PendulumAnchor,
    PendulumBadgeConfig,
    PendulumOptions,
    PendulumSlide,
    MotionScrubAxis,
    MotionScrubMode,
    MotionScrubPreset,
    MotionScrubProgressDetail,
    MotionScrubTouchFallback,
    MotionScrubTrackTarget,
    MotionScrubTrigger,
    PrismShape,
    QualityLevel,
    ThemeMode,
    VideoLayoutMode,
    VideoTextureDescriptor,
} from './core/types';

(engine as unknown as Record<string, unknown>).fx = fx;

if (typeof window !== 'undefined') {
    (window as unknown as Record<string, unknown>).FluxFX = engine;
}

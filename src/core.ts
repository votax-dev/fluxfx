import { engine, FluxEngine } from './core/Engine';
import { compileScene, mountScene } from './core/scene';
import { fx } from './core/fx';
import {
    extractTexturePreloads,
    injectPreloadLinks,
    renderPreloadLinkTags,
    scheduleAfterHydration,
} from './core/lcp';

/**
 * Minimal FluxFX core engine with zero built-in effects eagerly registered.
 * Pair with `@votax572002/fluxfx/effects/*`, `@votax572002/fluxfx/dom`, or
 * `@votax572002/fluxfx/webgl` for minimal tree-shaken bundles.
 */
export const FluxFX: FluxEngine = engine;
export { engine, FluxEngine, fx };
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
    FluxFxApi,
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

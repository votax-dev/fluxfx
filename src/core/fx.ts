import { createSignal } from './signals/Signal';
import { createSpring } from './signals/Spring';
import { createScrollDriver } from './signals/ScrollDriver';
import { createPointerDriver } from './signals/PointerDriver';
import { createTimeline, fxTo } from './signals/Timeline';
import { bindSignal, createDomTarget } from './targets/domTarget';
import { createShaderTarget } from './targets/shaderTarget';

export const fx = {
    signal: createSignal,
    spring: createSpring,
    scroll: createScrollDriver,
    pointer: createPointerDriver,
    timeline: createTimeline,
    to: fxTo,
    dom: createDomTarget,
    shader: createShaderTarget,
    bind: bindSignal,
} as const;

export type FluxFxApi = typeof fx;

export {
    createSignal,
    createSpring,
    createScrollDriver,
    createPointerDriver,
    createTimeline,
    fxTo,
    createDomTarget,
    createShaderTarget,
    bindSignal,
};

export type { FluxSignal, ReadableSignal, SignalSubscriber } from './signals/Signal';
export type { SpringOptions, SpringSignal } from './signals/Spring';
export type { ScrollDriverOptions, ScrollSignal, ScrollTargetInput } from './signals/ScrollDriver';
export type {
    PointerDriverOptions,
    PointerSignal,
    PointerState,
    PointerSubscriber,
    PointerTargetInput,
} from './signals/PointerDriver';
export type {
    EaseFn,
    EaseInput,
    EaseName,
    StaggerConfig,
    TimelineControl,
    TimelineOptions,
    TweenPropValue,
    TweenVars,
} from './signals/Timeline';
export type {
    DomKeyframe,
    DomPropKey,
    DomPropRangeObj,
    DomPropSpec,
    DomPropsMap,
    FXBindingHandle,
    FXTargetBinding,
    SignalBindingItem,
    TargetElementsInput,
    TransformPropKey,
} from './targets/domTarget';
export type {
    ShaderTargetInput,
    ShaderTargetOptions,
    ShaderUniformMap,
    ShaderUniformSpec,
    UniformSetterLike,
} from './targets/shaderTarget';

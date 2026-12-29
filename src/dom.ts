import type { FluxEngine } from './core/Engine';
import type { FXPlugin } from './core/types';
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

export {
    tilt3dEffect,
    pendulumEffect,
    magneticEffect,
    depthCarouselEffect,
    motionScrubEffect,
    cardStackEffect,
    cardRevealEffect,
    typewriterEffect,
    countUpEffect,
    flipCardEffect,
    frostedHandEffect,
};

export const domEffects: readonly FXPlugin[] = [
    tilt3dEffect,
    pendulumEffect,
    magneticEffect,
    depthCarouselEffect,
    motionScrubEffect,
    cardStackEffect,
    cardRevealEffect,
    typewriterEffect,
    countUpEffect,
    flipCardEffect,
    frostedHandEffect,
];

/** Registers all 11 zero-WebGL DOM motion primitives onto a FluxEngine instance. */
export function registerDomEffects(target: Pick<FluxEngine, 'register'>): void {
    for (let i = 0; i < domEffects.length; i++) {
        target.register(domEffects[i]);
    }
}

import { engine, type FluxEngine } from '../core/Engine';
import { tilt3dEffect } from '../effects/dom/tilt3d';
import { magneticEffect } from '../effects/dom/magnetic';
import { depthCarouselEffect } from '../effects/dom/depthCarousel';
import { cardStackEffect } from '../effects/dom/cardStack';
import { cardRevealEffect } from '../effects/dom/cardReveal';
import { typewriterEffect, countUpEffect } from '../effects/dom/text';
import { flipCardEffect } from '../effects/dom/ui';

const domPlugins = [
    tilt3dEffect,
    magneticEffect,
    depthCarouselEffect,
    cardStackEffect,
    cardRevealEffect,
    typewriterEffect,
    countUpEffect,
    flipCardEffect,
];

for (let i = 0; i < domPlugins.length; i++) {
    const plugin = domPlugins[i];
    if (!engine.has(plugin.name)) engine.register(plugin);
}

export { engine };
export type { FluxEngine };
export default engine;

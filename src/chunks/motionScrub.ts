import { engine } from '../core/Engine';
import { motionScrubEffect } from '../effects/dom/motionScrub';

if (!engine.has(motionScrubEffect.name)) {
    engine.register(motionScrubEffect);
}

export { engine };
export default engine;

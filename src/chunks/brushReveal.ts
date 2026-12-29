import { engine } from '../core/Engine';
import { brushRevealEffect } from '../effects/webgl/brushReveal';

if (!engine.has(brushRevealEffect.name)) {
    engine.register(brushRevealEffect);
}

export { engine };
export default engine;

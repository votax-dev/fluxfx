import { engine } from '../core/Engine';
import { fractureSurfaceRevealEffect } from '../effects/webgl/fractureSurfaceReveal';

if (!engine.has(fractureSurfaceRevealEffect.name)) {
    engine.register(fractureSurfaceRevealEffect);
}

export { engine };
export default engine;

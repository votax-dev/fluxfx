import { engine } from '../core/Engine';
import { pendulumEffect } from '../effects/dom/pendulum';

if (!engine.has(pendulumEffect.name)) {
    engine.register(pendulumEffect);
}

export { engine };
export default engine;

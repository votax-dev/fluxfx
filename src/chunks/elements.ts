import { engine } from '../core/Engine';
import { pendulumEffect } from '../effects/dom/pendulum';
import { defineFluxElements } from '../elements/pendulumElement';

if (!engine.has(pendulumEffect.name)) {
    engine.register(pendulumEffect);
}
defineFluxElements();

export { engine, defineFluxElements };
export default engine;

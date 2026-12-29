import { engine } from '../core/Engine';
import { frostedHandEffect } from '../effects/dom/frostedHand';

if (!engine.has(frostedHandEffect.name)) {
    engine.register(frostedHandEffect);
}

export { engine };
export default engine;

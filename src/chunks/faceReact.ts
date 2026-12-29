import { engine } from '../core/Engine';
import { faceReactEffect } from '../effects/webgl/faceReact';

if (!engine.has(faceReactEffect.name)) {
    engine.register(faceReactEffect);
}

export { engine };
export default engine;

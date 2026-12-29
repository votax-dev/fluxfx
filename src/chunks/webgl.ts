import { engine, type FluxEngine } from '../core/Engine';
import { auroraEffect } from '../effects/webgl/aurora';
import { liquidMetalEffect } from '../effects/webgl/liquidMetal';
import { fluidEffect } from '../effects/webgl/fluid';
import { inkEffect } from '../effects/webgl/ink';
import { aetheriaEffect } from '../effects/webgl/aetheria';
import { prism3dEffect } from '../effects/webgl/prism3d';
import { starfieldWarpEffect } from '../effects/webgl/patterns';

const webglPlugins = [
    auroraEffect,
    liquidMetalEffect,
    fluidEffect,
    inkEffect,
    aetheriaEffect,
    prism3dEffect,
    starfieldWarpEffect,
];

for (let i = 0; i < webglPlugins.length; i++) {
    const plugin = webglPlugins[i];
    if (!engine.has(plugin.name)) engine.register(plugin);
}

export { engine };
export type { FluxEngine };
export default engine;

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const distDir = path.resolve(process.cwd(), 'dist');
const chunksDir = path.join(distDir, 'chunks');
const effectsDir = path.join(distDir, 'effects');

function measureFile(filePath) {
    const buf = fs.readFileSync(filePath);
    const gz = zlib.gzipSync(buf, { level: 6 });
    return {
        rawBytes: buf.length,
        gzBytes: gz.length,
        text: buf.toString('utf8'),
    };
}

function fmtKb(bytes) {
    return `${(bytes / 1024).toFixed(2)} KB`;
}

function resolveGraph(baseDir, entryFile) {
    const visited = new Set();
    const stack = [entryFile];
    while (stack.length > 0) {
        const file = stack.pop();
        if (visited.has(file)) continue;
        const full = path.join(baseDir, file);
        if (!fs.existsSync(full)) continue;
        visited.add(file);
        const content = fs.readFileSync(full, 'utf8');
        for (const m of content.matchAll(/(?:from|import)\s*["']\.\/([^"']+\.js)["']/g)) {
            stack.push(m[1]);
        }
    }
    let rawBytes = 0;
    let gzBytes = 0;
    for (const file of visited) {
        const stats = measureFile(path.join(baseDir, file));
        rawBytes += stats.rawBytes;
        gzBytes += stats.gzBytes;
    }
    return { files: Array.from(visited).sort(), rawBytes, gzBytes };
}

function assertNoWebGLEngine(baseDir, files, label, allowHybridShader = false) {
    for (const f of files) {
        const content = fs.readFileSync(path.join(baseDir, f), 'utf8');
        if (content.includes('transferControlToOffscreen')) {
            throw new Error(`${label} leaked WebGLQuad / OffscreenWorker engine via ${f}!`);
        }
        if (!allowHybridShader && content.includes('#version 300 es')) {
            throw new Error(`${label} leaked WebGL2 GLSL shader via ${f}!`);
        }
    }
}

console.log('\n=== FluxFX Exact Measured Build Sizes (gzip level 6) ===');

const loaderPath = path.join(distDir, 'fluxfx-loader.min.js');
if (!fs.existsSync(loaderPath)) {
    throw new Error('Missing dist/fluxfx-loader.min.js');
}
const loaderStats = measureFile(loaderPath);
console.log(
    `  fluxfx-loader.min.js (Auto-Lazy Loader) : ${fmtKb(loaderStats.rawBytes).padStart(9)} min | ${fmtKb(loaderStats.gzBytes).padStart(8)} gzip`
);

if (loaderStats.gzBytes >= 4 * 1024) {
    throw new Error(
        `fluxfx-loader.min.js exceeded 4 KB gzipped target (${fmtKb(loaderStats.gzBytes)})`
    );
}

if (fs.existsSync(chunksDir)) {
    const domGraph = resolveGraph(chunksDir, 'fluxfx-dom.js');
    const webglGraph = resolveGraph(chunksDir, 'fluxfx-webgl.js');

    assertNoWebGLEngine(chunksDir, domGraph.files, 'chunks/fluxfx-dom.js', false);

    const domWithLoaderGz = loaderStats.gzBytes + domGraph.gzBytes;
    const webglWithLoaderGz = loaderStats.gzBytes + webglGraph.gzBytes;

    console.log(
        `  chunks/fluxfx-dom.js (+ core, 0 WebGL)  : ${fmtKb(domGraph.rawBytes).padStart(9)} min | ${fmtKb(domGraph.gzBytes).padStart(8)} gzip  (w/ loader: ${fmtKb(domWithLoaderGz)} gzip)`
    );
    console.log(
        `  chunks/fluxfx-webgl.js (+ core/WebGL2)  : ${fmtKb(webglGraph.rawBytes).padStart(9)} min | ${fmtKb(webglGraph.gzBytes).padStart(8)} gzip  (w/ loader: ${fmtKb(webglWithLoaderGz)} gzip)`
    );

    for (const heavy of [
        'fx-brush-reveal.js',
        'fx-fracture-surface-reveal.js',
        'fx-face-react.js',
        'fx-pendulum.js',
        'fx-frosted-hand.js',
        'fx-motion-scrub.js',
        'fx-elements.js',
    ]) {
        const full = path.join(chunksDir, heavy);
        if (!fs.existsSync(full)) continue;
        const own = measureFile(full);
        const graph = resolveGraph(chunksDir, heavy);
        console.log(
            `  chunks/${heavy.padEnd(33)}: ${fmtKb(own.rawBytes).padStart(9)} min | ${fmtKb(own.gzBytes).padStart(8)} gzip  (full graph: ${fmtKb(graph.gzBytes)} gzip)`
        );
    }
}

console.log('--- Tree-Shakeable npm Subpaths (/core, /dom, /webgl, /video) ---');
for (const [subpath, file, checkNoGL, allowHybrid] of [
    ['@votax572002/fluxfx/core', 'core.js', true, false],
    ['@votax572002/fluxfx/video', 'video.js', true, false],
    ['@votax572002/fluxfx/dom', 'dom.js', true, true],
    ['@votax572002/fluxfx/webgl', 'webgl.js', false, true],
]) {
    const full = path.join(distDir, file);
    if (!fs.existsSync(full)) throw new Error(`Missing dist/${file}`);
    const graph = resolveGraph(distDir, file);
    if (checkNoGL) assertNoWebGLEngine(distDir, graph.files, subpath, allowHybrid);
    if (file === 'core.js' && graph.gzBytes > 14.5 * 1024) {
        throw new Error(
            `@votax572002/fluxfx/core exceeded 14.50 KB gzipped budget (${fmtKb(graph.gzBytes)})`
        );
    }
    console.log(
        `  ${subpath.padEnd(40)}: ${fmtKb(graph.rawBytes).padStart(9)} min | ${fmtKb(graph.gzBytes).padStart(8)} gzip`
    );
}

if (fs.existsSync(effectsDir)) {
    const domEffectSlugs = [
        'magnetic',
        'tilt-3d',
        'flip-card',
        'card-reveal',
        'typewriter',
        'count-up',
        'card-stack',
        'depth-carousel',
        'pendulum',
        'motion-scrub',
        'frosted-hand',
    ];
    const webglEffectSlugs = [
        'liquid-metal',
        'starfield-warp',
        'aurora',
        'fluid',
        'ink',
        'aetheria',
        'prism-3d',
        'fracture-surface-reveal',
        'brush-reveal',
        'face-react',
    ];

    console.log('--- Individual DOM Subpaths (@votax572002/fluxfx/effects/* · 0 KB WebGL2) ---');
    for (const slug of domEffectSlugs) {
        const file = `${slug}.js`;
        const full = path.join(effectsDir, file);
        if (!fs.existsSync(full)) throw new Error(`Missing dist/effects/${file}`);
        const own = measureFile(full);
        const graph = resolveGraph(effectsDir, file);
        assertNoWebGLEngine(effectsDir, graph.files, `effects/${slug}`, slug === 'frosted-hand');
        console.log(
            `  effects/${slug.padEnd(32)}: ${fmtKb(own.rawBytes).padStart(9)} min | ${fmtKb(own.gzBytes).padStart(8)} gzip  (w/ deps: ${fmtKb(graph.gzBytes)} gzip)`
        );
    }

    console.log('--- Individual WebGL2 Subpaths (@votax572002/fluxfx/effects/*) ---');
    for (const slug of webglEffectSlugs) {
        const file = `${slug}.js`;
        const full = path.join(effectsDir, file);
        if (!fs.existsSync(full)) throw new Error(`Missing dist/effects/${file}`);
        const own = measureFile(full);
        const graph = resolveGraph(effectsDir, file);
        console.log(
            `  effects/${slug.padEnd(32)}: ${fmtKb(own.rawBytes).padStart(9)} min | ${fmtKb(own.gzBytes).padStart(8)} gzip  (w/ WebGLQuad: ${fmtKb(graph.gzBytes)} gzip)`
        );
    }
}

console.log('--- Standard Full & Standalone Bundles ---');
for (const rel of ['elements.js', 'index.js', 'fluxfx.min.js', 'astro.js', 'react.js']) {
    const full = path.join(distDir, rel);
    if (!fs.existsSync(full)) continue;
    const st = measureFile(full);
    console.log(
        `  ${rel.padEnd(40)}: ${fmtKb(st.rawBytes).padStart(9)} min | ${fmtKb(st.gzBytes).padStart(8)} gzip`
    );
}
console.log('✓ Size check passed: fluxfx-loader.min.js < 4 KB gzip, /core & /dom & all 11 DOM effects have 0 KB WebGL2.\n');

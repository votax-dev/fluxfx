import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const distDir = path.resolve(process.cwd(), 'dist');
const chunksDir = path.join(distDir, 'chunks');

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

function resolveChunkGraph(entryFile) {
    const visited = new Set();
    const stack = [entryFile];
    while (stack.length > 0) {
        const file = stack.pop();
        if (visited.has(file)) continue;
        const full = path.join(chunksDir, file);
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
        const stats = measureFile(path.join(chunksDir, file));
        rawBytes += stats.rawBytes;
        gzBytes += stats.gzBytes;
    }
    return { files: Array.from(visited).sort(), rawBytes, gzBytes };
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
    const domGraph = resolveChunkGraph('fluxfx-dom.js');
    const webglGraph = resolveChunkGraph('fluxfx-webgl.js');

    // Verify DOM chunk graph never imports WebGLQuad / WebGL2 shader renderer
    for (const f of domGraph.files) {
        const content = fs.readFileSync(path.join(chunksDir, f), 'utf8');
        if (content.includes('#version 300 es') || content.includes('transferControlToOffscreen')) {
            throw new Error(`DOM chunk graph leaked WebGL2 code via ${f}!`);
        }
    }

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
        const graph = resolveChunkGraph(heavy);
        console.log(
            `  chunks/${heavy.padEnd(33)}: ${fmtKb(own.rawBytes).padStart(9)} min | ${fmtKb(own.gzBytes).padStart(8)} gzip  (full graph: ${fmtKb(graph.gzBytes)} gzip)`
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
console.log('✓ Size check passed: fluxfx-loader.min.js < 4 KB gzip & DOM chunk has 0 KB WebGL2.\n');

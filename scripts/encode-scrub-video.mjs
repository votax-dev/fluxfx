#!/usr/bin/env node
/**
 * FluxFX H.264 Scrub-Optimized Video Ladder Preset
 *
 * Generates mobile-first scrub-ready H.264 MP4 renditions with short fixed GOPs,
 * zero B-frames, disabled scene-cut drift, bt709 color tags, yuv420p, and +faststart:
 *   - 720p (-g 8)  -> High tier (< 50ms seek latency)
 *   - 540p (-g 8)  -> Mid tier  (50-120ms seek latency)
 *   - 360p (-g 4)  -> Low tier  (mobile / constrained decoders)
 *
 * Optional: `--top-bottom-atlas <layerA> <layerB> <out.mp4>` stacks two videos
 * vertically with a crisp 16px black gutter matching `data-fx-atlas-gutter="16"`.
 *
 * Usage:
 *   node scripts/encode-scrub-video.mjs input.mp4 [outDir] [--fps 30] [--crf 22] [--dry-run]
 *   node scripts/encode-scrub-video.mjs --top-bottom-atlas top.mp4 bottom.mp4 out-tb.mp4 [--height 720] [--dry-run]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getOpt = (f, fallback) => {
    const idx = args.indexOf(f);
    return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : fallback;
};

const dryRun = hasFlag('--dry-run');
const fps = Number(getOpt('--fps', '30')) || 30;
const crf = String(Number(getOpt('--crf', '22')) || 22);
const preset = getOpt('--preset', 'medium');

const COMMON_H264_FLAGS = [
    '-c:v', 'libx264',
    '-preset', preset,
    '-profile:v', 'main',
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-bf', '0',
    '-sc_threshold', '0',
    '-movflags', '+faststart',
    '-an',
];

function checkFfmpeg() {
    const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
    if (probe.error || probe.status !== 0) {
        console.error(
            '[FluxFX] ffmpeg not found on PATH.\n' +
            'Install via Homebrew (`brew install ffmpeg`) or pass `--dry-run` to print commands.'
        );
        process.exit(1);
    }
}

function runFfmpeg(ffmpegArgs, label) {
    const cmdStr = `ffmpeg ${ffmpegArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`;
    console.log(`\n[${label}]\n  ${cmdStr}`);
    if (dryRun) return;
    const res = spawnSync('ffmpeg', ffmpegArgs, { stdio: 'inherit' });
    if (res.status !== 0) {
        throw new Error(`ffmpeg failed on "${label}" with exit code ${res.status}`);
    }
}

const tbIdx = args.indexOf('--top-bottom-atlas');
if (tbIdx >= 0) {
    const topSrc = args[tbIdx + 1];
    const botSrc = args[tbIdx + 2];
    const outFile = args[tbIdx + 3];
    const layerH = Number(getOpt('--height', '720')) || 720;
    const gutter = Number(getOpt('--gutter', '16')) || 16;

    if (!topSrc || !botSrc || !outFile) {
        console.error('Usage: node scripts/encode-scrub-video.mjs --top-bottom-atlas <top.mp4> <bottom.mp4> <out.mp4> [--height 720] [--gutter 16] [--dry-run]');
        process.exit(1);
    }
    if (!dryRun) {
        checkFfmpeg();
        fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    }

    const filterComplex =
        `[0:v]scale=-2:${layerH}:flags=lanczos,fps=${fps},setsar=1,pad=iw:ih+${gutter}:0:0:black[top];` +
        `[1:v]scale=-2:${layerH}:flags=lanczos,fps=${fps},setsar=1[bot];` +
        `[top][bot]vstack=inputs=2[v]`;

    runFfmpeg(
        [
            '-y',
            '-i', topSrc,
            '-i', botSrc,
            '-filter_complex', filterComplex,
            '-map', '[v]',
            '-r', String(fps),
            '-crf', crf,
            '-g', '8',
            '-keyint_min', '8',
            ...COMMON_H264_FLAGS,
            outFile,
        ],
        `Top-Bottom Split-Atlas (${layerH}p × 2 + ${gutter}px gutter)`
    );
    console.log(`\n✓ Top-bottom split-atlas ready (use data-fx-video-layout="top-bottom" data-fx-atlas-gutter="${gutter}")`);
    process.exit(0);
}

const positional = [];
for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
        if (['--fps', '--crf', '--preset', '--height', '--gutter'].includes(args[i])) i++;
        continue;
    }
    positional.push(args[i]);
}

const input = positional[0];
if (!input) {
    console.error(
        'Usage:\n' +
        '  node scripts/encode-scrub-video.mjs <input.mp4> [outDir] [--fps 30] [--crf 22] [--dry-run]\n' +
        '  node scripts/encode-scrub-video.mjs --top-bottom-atlas <top.mp4> <bottom.mp4> <out.mp4> [--height 720] [--dry-run]'
    );
    process.exit(1);
}

const outDir = positional[1] || path.join(path.dirname(input), 'fluxfx-scrub-ladder');
const baseName = path.basename(input, path.extname(input));

if (!dryRun) {
    checkFfmpeg();
    fs.mkdirSync(outDir, { recursive: true });
}

const RUNG_LADDER = [
    { name: 'high', height: 720, gop: 8, crfOffset: 0 },
    { name: 'mid', height: 540, gop: 8, crfOffset: 1 },
    { name: 'low', height: 360, gop: 4, crfOffset: 2 },
];

for (const rung of RUNG_LADDER) {
    const outPath = path.join(outDir, `${baseName}-${rung.height}p-g${rung.gop}.mp4`);
    const rungCrf = String(Math.min(32, Number(crf) + rung.crfOffset));
    runFfmpeg(
        [
            '-y',
            '-i', input,
            '-vf', `scale=-2:${rung.height}:flags=lanczos,fps=${fps}`,
            '-r', String(fps),
            '-crf', rungCrf,
            '-g', String(rung.gop),
            '-keyint_min', String(rung.gop),
            ...COMMON_H264_FLAGS,
            outPath,
        ],
        `${rung.name.toUpperCase()} (${rung.height}p, GOP=${rung.gop}, CRF=${rungCrf})`
    );
}

console.log(
    `\n✓ FluxFX scrub ladder ${dryRun ? 'dry-run' : 'encoded'}:\n` +
    `  sources: {\n` +
    `    high: '${path.join(outDir, `${baseName}-720p-g8.mp4`)}',\n` +
    `    mid:  '${path.join(outDir, `${baseName}-540p-g8.mp4`)}',\n` +
    `    low:  '${path.join(outDir, `${baseName}-360p-g4.mp4`)}',\n` +
    `  }`
);

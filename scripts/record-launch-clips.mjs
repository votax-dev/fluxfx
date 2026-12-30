#!/usr/bin/env node
/**
 * FluxFX Automated 60fps Launch Clip & README GIF Recorder
 *
 * Captures 4 broadcast-grade 1920x1080 @ 60fps H.264 .mp4 clips from the built
 * fluxfx-docs site using Headless Chrome CDP + easeInOutCubic studio cursor
 * choreography, plus a lightweight highlight preview GIF for README.md.
 *
 * Encoder backend:
 *   - Uses `ffmpeg` (-crf 16 -pix_fmt yuv420p) when installed on PATH
 *   - Automatically falls back to native macOS Swift AVFoundation (VideoToolbox
 *     H.264 High Profile @ 20 Mbps, constant 60fps) + CoreGraphics ImageIO GIF
 *     when ffmpeg is unavailable.
 *
 * Usage:
 *   node scripts/record-launch-clips.mjs [--docs-dir ../fluxfx-docs/dist] [--out-dir ../fluxfx-launch-clips] [--gif-out docs/assets/fluxfx-preview.gif]
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? path.resolve(process.argv[idx + 1]) : fallback;
}

const DOCS_DIST = parseArg('--docs-dir', path.resolve(REPO_ROOT, '../fluxfx-docs/dist'));
const OUT_DIR = parseArg('--out-dir', path.resolve(REPO_ROOT, '../fluxfx-launch-clips'));
const GIF_OUT = parseArg('--gif-out', path.resolve(REPO_ROOT, 'docs/assets/fluxfx-preview.gif'));
const ONLY_CLIP = (() => {
  const idx = process.argv.indexOf('--only');
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1].trim().toLowerCase() : null;
})();
const shouldRun = (id) => !ONLY_CLIP || ONLY_CLIP === id;
const WIDTH = 1920;
const HEIGHT = 1080;
const TARGET_FPS = 60;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
].filter(Boolean);

const CHROME_BIN = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME_BIN) {
  console.error('Error: Google Chrome / Chromium binary not found. Set CHROME_PATH env var.');
  process.exit(1);
}
if (!fs.existsSync(DOCS_DIST)) {
  console.error(`Error: Built docs dist directory not found at ${DOCS_DIST}. Run "npm run build" in fluxfx-docs first.`);
  process.exit(1);
}

const HAS_FFMPEG = spawnSync('which', ['ffmpeg'], { stdio: 'ignore' }).status === 0;
const HAS_SWIFT = process.platform === 'darwin' && spawnSync('which', ['swiftc'], { stdio: 'ignore' }).status === 0;

if (!HAS_FFMPEG && !HAS_SWIFT) {
  console.error('Error: Neither ffmpeg nor macOS swiftc is available for video encoding.');
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

// ---------------------------------------------------------------------------
// Native macOS Swift AVFoundation H.264 60fps + ImageIO GIF + Inspector tool
// ---------------------------------------------------------------------------
const SWIFT_ENCODER_SRC = `
import Foundation
import AVFoundation
import CoreGraphics
import CoreImage
import ImageIO
import UniformTypeIdentifiers

struct FrameEntry: Decodable {
  let path: String
  let t: Double
}

struct EncodeJob: Decodable {
  let mode: String // "mp4" | "gif" | "probe"
  let output: String
  let width: Int?
  let height: Int?
  let fps: Int?
  let duration: Double?
  let bitrate: Int?
  let frames: [FrameEntry]?
}

func loadCGImage(_ filePath: String) -> CGImage? {
  let url = URL(fileURLWithPath: filePath)
  guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
  return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func resizeImage(_ img: CGImage, width: Int, height: Int) -> CGImage? {
  let cs = CGColorSpaceCreateDeviceRGB()
  let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  guard let ctx = CGContext(
    data: nil,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: width * 4,
    space: cs,
    bitmapInfo: bitmapInfo
  ) else { return nil }
  ctx.interpolationQuality = .high
  ctx.draw(img, in: CGRect(x: 0, y: 0, width: width, height: height))
  return ctx.makeImage()
}

func encodeMP4(_ job: EncodeJob) throws {
  guard let entries = job.frames, !entries.isEmpty else {
    throw NSError(domain: "FluxEnc", code: 1, userInfo: [NSLocalizedDescriptionKey: "No frames provided"])
  }
  let width = job.width ?? 1920
  let height = job.height ?? 1080
  let fps = job.fps ?? 60
  let bitrate = job.bitrate ?? 20_000_000
  let outUrl = URL(fileURLWithPath: job.output)
  try? FileManager.default.removeItem(at: outUrl)

  let writer = try AVAssetWriter(outputURL: outUrl, fileType: .mp4)
  let videoSettings: [String: Any] = [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: width,
    AVVideoHeightKey: height,
    AVVideoCompressionPropertiesKey: [
      AVVideoAverageBitRateKey: bitrate,
      AVVideoMaxKeyFrameIntervalKey: fps,
      AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
      AVVideoAllowFrameReorderingKey: false,
      AVVideoExpectedSourceFrameRateKey: fps
    ]
  ]
  let input = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
  input.expectsMediaDataInRealTime = false

  let attrs: [String: Any] = [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: width,
    kCVPixelBufferHeightKey as String: height,
    kCVPixelBufferCGImageCompatibilityKey as String: true,
    kCVPixelBufferCGBitmapContextCompatibilityKey as String: true
  ]
  let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: attrs)
  writer.add(input)
  guard writer.startWriting() else {
    throw writer.error ?? NSError(domain: "FluxEnc", code: 2, userInfo: [NSLocalizedDescriptionKey: "startWriting failed"])
  }
  writer.startSession(atSourceTime: .zero)

  let t0 = entries.first!.t
  let lastT = entries.last!.t
  let totalDur = max(job.duration ?? (lastT - t0), 0.5)
  let totalFrames = max(1, Int(round(totalDur * Double(fps))))
  let colorSpace = CGColorSpaceCreateDeviceRGB()
  let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue

  var srcIdx = 0
  var cachedPath = ""
  var cachedBuffer: CVPixelBuffer? = nil

  func makePixelBuffer(for filePath: String) -> CVPixelBuffer? {
    if filePath == cachedPath, let buf = cachedBuffer {
      return buf
    }
    guard let cg = loadCGImage(filePath) else { return nil }
    guard let pool = adaptor.pixelBufferPool else { return nil }
    var pbOut: CVPixelBuffer?
    let status = CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pbOut)
    guard status == kCVReturnSuccess, let pb = pbOut else { return nil }
    CVPixelBufferLockBaseAddress(pb, [])
    defer { CVPixelBufferUnlockBaseAddress(pb, []) }
    if let base = CVPixelBufferGetBaseAddress(pb) {
      let bytesPerRow = CVPixelBufferGetBytesPerRow(pb)
      if let ctx = CGContext(
        data: base,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: bytesPerRow,
        space: colorSpace,
        bitmapInfo: bitmapInfo
      ) {
        ctx.interpolationQuality = .high
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))
      }
    }
    cachedPath = filePath
    cachedBuffer = pb
    return pb
  }

  for f in 0..<totalFrames {
    let targetT = t0 + Double(f) / Double(fps)
    while srcIdx + 1 < entries.count && entries[srcIdx + 1].t <= targetT {
      srcIdx += 1
    }
    while !input.isReadyForMoreMediaData {
      Thread.sleep(forTimeInterval: 0.002)
    }
    autoreleasepool {
      if let pb = makePixelBuffer(for: entries[srcIdx].path) {
        let pts = CMTime(value: CMTimeValue(f), timescale: CMTimeScale(fps))
        adaptor.append(pb, withPresentationTime: pts)
      }
    }
  }

  input.markAsFinished()
  let sem = DispatchSemaphore(value: 0)
  writer.finishWriting { sem.signal() }
  sem.wait()
  if writer.status != .completed {
    throw writer.error ?? NSError(domain: "FluxEnc", code: 3, userInfo: [NSLocalizedDescriptionKey: "finishWriting failed"])
  }
}

func encodeGIF(_ job: EncodeJob) throws {
  guard let entries = job.frames, !entries.isEmpty else {
    throw NSError(domain: "FluxEnc", code: 4, userInfo: [NSLocalizedDescriptionKey: "No GIF frames"])
  }
  let width = job.width ?? 760
  let height = job.height ?? 428
  let fps = job.fps ?? 15
  let delay = 1.0 / Double(fps)
  let outUrl = URL(fileURLWithPath: job.output)
  try? FileManager.default.removeItem(at: outUrl)

  guard let dest = CGImageDestinationCreateWithURL(outUrl as CFURL, UTType.gif.identifier as CFString, entries.count, nil) else {
    throw NSError(domain: "FluxEnc", code: 5, userInfo: [NSLocalizedDescriptionKey: "CGImageDestination failed"])
  }
  let gifProps: [String: Any] = [
    kCGImagePropertyGIFDictionary as String: [
      kCGImagePropertyGIFLoopCount as String: 0
    ]
  ]
  CGImageDestinationSetProperties(dest, gifProps as CFDictionary)

  let frameProps: [String: Any] = [
    kCGImagePropertyGIFDictionary as String: [
      kCGImagePropertyGIFDelayTime as String: delay,
      kCGImagePropertyGIFUnclampedDelayTime as String: delay
    ]
  ]

  for entry in entries {
    autoreleasepool {
      if let cg = loadCGImage(entry.path), let scaled = resizeImage(cg, width: width, height: height) {
        CGImageDestinationAddImage(dest, scaled, frameProps as CFDictionary)
      }
    }
  }
  if !CGImageDestinationFinalize(dest) {
    throw NSError(domain: "FluxEnc", code: 6, userInfo: [NSLocalizedDescriptionKey: "GIF finalize failed"])
  }
}

func probeVideo(_ job: EncodeJob) throws {
  let url = URL(fileURLWithPath: job.output)
  let asset = AVURLAsset(url: url)
  let tracks = asset.tracks(withMediaType: .video)
  let dur = CMTimeGetSeconds(asset.duration)
  let attrs = try FileManager.default.attributesOfItem(atPath: job.output)
  let bytes = (attrs[.size] as? NSNumber)?.int64Value ?? 0
  if let track = tracks.first {
    let sz = track.naturalSize
    let fps = track.nominalFrameRate
    let bps = track.estimatedDataRate
    let json = "{\\"width\\":\\(Int(sz.width)),\\"height\\":\\(Int(sz.height)),\\"fps\\":\\(String(format: "%.2f", fps)),\\"durationSec\\":\\(String(format: "%.2f", dur)),\\"bitrateKbps\\":\\(Int(bps / 1000.0)),\\"bytes\\":\\(bytes)}"
    print(json)
  } else {
    print("{\\"error\\":\\"no video track\\"}")
  }
}

let args = CommandLine.arguments
guard args.count >= 2 else {
  fputs("Usage: flux_enc <job.json>\\n", stderr)
  exit(1)
}
let jobData = try Data(contentsOf: URL(fileURLWithPath: args[1]))
let job = try JSONDecoder().decode(EncodeJob.self, from: jobData)
switch job.mode {
case "mp4": try encodeMP4(job)
case "gif": try encodeGIF(job)
case "probe": try probeVideo(job)
default:
  fputs("Unknown mode\\n", stderr)
  exit(1)
}
`;

function compileSwiftEncoder(workDir) {
  const swiftSrc = path.join(workDir, 'flux_enc.swift');
  const swiftBin = path.join(workDir, 'flux_enc');
  fs.writeFileSync(swiftSrc, SWIFT_ENCODER_SRC);
  execFileSync('swiftc', [
    '-O',
    '-framework', 'AVFoundation',
    '-framework', 'CoreGraphics',
    '-framework', 'CoreImage',
    '-framework', 'ImageIO',
    '-framework', 'UniformTypeIdentifiers',
    swiftSrc,
    '-o', swiftBin,
  ], { stdio: 'inherit' });
  return swiftBin;
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.errors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result);
      } else if (m.method) {
        if (m.method === 'Runtime.exceptionThrown') {
          this.errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || 'exception');
        }
        const set = this.handlers.get(m.method);
        if (set) set.forEach((fn) => fn(m.params));
      }
    };
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method).add(fn);
    return () => this.handlers.get(method)?.delete(fn);
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const res = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }
}

async function installStudioOverlay(cdp, badgeLabel) {
  await cdp.eval(`(() => {
    document.getElementById('__fx-studio-cursor')?.remove();
    document.getElementById('__fx-studio-badge')?.remove();
    document.getElementById('__fx-studio-style')?.remove();

    const st = document.createElement('style');
    st.id = '__fx-studio-style';
    st.textContent = \`
      * { cursor: none !important; }
      #__fx-studio-cursor {
        position: fixed;
        top: 0; left: 0;
        width: 26px; height: 26px;
        margin: -13px 0 0 -13px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.92);
        border: 2px solid rgba(16, 185, 129, 0.95);
        box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45), 0 0 0 6px rgba(16, 185, 129, 0.16);
        pointer-events: none;
        z-index: 2147483647;
        transform: translate3d(-100px, -100px, 0) scale(1);
        transition: transform 0.08s cubic-bezier(0.22, 1, 0.36, 1), background-color 0.12s ease, box-shadow 0.12s ease;
        will-change: transform;
      }
      #__fx-studio-cursor.is-down {
        background: rgba(16, 185, 129, 0.95);
        box-shadow: 0 2px 12px rgba(0, 0, 0, 0.5), 0 0 0 12px rgba(16, 185, 129, 0.28);
      }
      #__fx-studio-badge {
        position: fixed;
        left: 28px;
        bottom: 24px;
        z-index: 2147483646;
        display: inline-flex;
        align-items: center;
        gap: 10px;
        padding: 9px 16px;
        border-radius: 999px;
        background: rgba(10, 14, 22, 0.84);
        border: 1px solid rgba(255, 255, 255, 0.14);
        color: #f8fafc;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 14px;
        font-weight: 600;
        letter-spacing: 0.01em;
        backdrop-filter: blur(10px);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
        pointer-events: none;
      }
      #__fx-studio-badge i {
        width: 9px; height: 9px; border-radius: 999px;
        background: #10b981;
        box-shadow: 0 0 10px #10b981;
        display: inline-block;
      }
    \`;
    document.head.appendChild(st);

    const cur = document.createElement('div');
    cur.id = '__fx-studio-cursor';
    document.body.appendChild(cur);

    const badge = document.createElement('div');
    badge.id = '__fx-studio-badge';
    badge.innerHTML = '<i></i><span>' + ${JSON.stringify(badgeLabel)} + '</span>';
    document.body.appendChild(badge);

    let isDown = false;
    window.addEventListener('pointermove', (e) => {
      cur.style.transform = 'translate3d(' + e.clientX.toFixed(1) + 'px,' + e.clientY.toFixed(1) + 'px,0) scale(' + (isDown ? 0.84 : 1) + ')';
    }, { passive: true, capture: true });
    window.addEventListener('pointerdown', (e) => {
      isDown = true;
      cur.classList.add('is-down');
      cur.style.transform = 'translate3d(' + e.clientX.toFixed(1) + 'px,' + e.clientY.toFixed(1) + 'px,0) scale(0.84)';
    }, { passive: true, capture: true });
    window.addEventListener('pointerup', (e) => {
      isDown = false;
      cur.classList.remove('is-down');
      cur.style.transform = 'translate3d(' + e.clientX.toFixed(1) + 'px,' + e.clientY.toFixed(1) + 'px,0) scale(1)';
    }, { passive: true, capture: true });
  })()`);
}

async function moveCursorSmooth(cdp, from, to, durationMs, { button = 'none', pressed = false } = {}) {
  const steps = Math.max(12, Math.round(durationMs / 16.666));
  const tStart = performance.now();
  for (let i = 0; i <= steps; i++) {
    const raw = i / steps;
    const e = easeInOutCubic(raw);
    const x = from.x + (to.x - from.x) * e;
    const y = from.y + (to.y - from.y) * e;
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: pressed ? 'left' : button,
      buttons: pressed ? 1 : 0,
    });
    const targetElapsed = ((i + 1) / steps) * durationMs;
    const wait = targetElapsed - (performance.now() - tStart);
    if (wait > 2) await sleep(wait);
  }
}

async function pressCursor(cdp, pos) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: pos.x,
    y: pos.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
}

async function releaseCursor(cdp, pos) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: pos.x,
    y: pos.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
}

async function startScreencastCapture(cdp, framesDir) {
  fs.mkdirSync(framesDir, { recursive: true });
  const frames = [];
  let idx = 0;
  let active = true;

  const off = cdp.on('Page.screencastFrame', async (params) => {
    const sid = params.sessionId;
    try {
      await cdp.send('Page.screencastFrameAck', { sessionId: sid });
    } catch {}
    if (!active) return;
    const ts = typeof params.metadata?.timestamp === 'number'
      ? params.metadata.timestamp
      : performance.now() / 1000;
    const filePath = path.join(framesDir, `f_${String(idx++).padStart(5, '0')}.jpg`);
    fs.writeFileSync(filePath, Buffer.from(params.data, 'base64'));
    frames.push({ path: filePath, t: ts });
  });

  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 96,
    maxWidth: WIDTH,
    maxHeight: HEIGHT,
    everyNthFrame: 1,
  });

  return {
    frames,
    async stop() {
      active = false;
      try {
        await cdp.send('Page.stopScreencast');
      } catch {}
      off();
      await sleep(120);
      return frames;
    },
  };
}

function encodeFramesToMp4({ frames, durationSec, outputMp4, workDir, swiftBin }) {
  if (HAS_FFMPEG) {
    // Resample timestamped frames into constant 60fps concat list for ffmpeg CRF 16
    const t0 = frames[0].t;
    const totalFrames = Math.max(1, Math.round(durationSec * TARGET_FPS));
    const listPath = path.join(workDir, `${path.basename(outputMp4)}.concat.txt`);
    const lines = [];
    let srcIdx = 0;
    const frameDur = (1 / TARGET_FPS).toFixed(6);
    for (let f = 0; f < totalFrames; f++) {
      const targetT = t0 + f / TARGET_FPS;
      while (srcIdx + 1 < frames.length && frames[srcIdx + 1].t <= targetT) srcIdx++;
      lines.push(`file '${frames[srcIdx].path.replace(/'/g, "'\\''")}'`);
      lines.push(`duration ${frameDur}`);
    }
    lines.push(`file '${frames[Math.min(srcIdx, frames.length - 1)].path.replace(/'/g, "'\\''")}'`);
    fs.writeFileSync(listPath, lines.join('\n'));
    execFileSync('ffmpeg', [
      '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
      '-vf', `scale=${WIDTH}:${HEIGHT}:flags=lanczos,fps=${TARGET_FPS}`,
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '16',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      outputMp4,
    ], { stdio: 'ignore' });
    return;
  }

  const jobFile = path.join(workDir, `${path.basename(outputMp4)}.job.json`);
  fs.writeFileSync(jobFile, JSON.stringify({
    mode: 'mp4',
    output: outputMp4,
    width: WIDTH,
    height: HEIGHT,
    fps: TARGET_FPS,
    duration: durationSec,
    bitrate: 20_000_000,
    frames,
  }));
  execFileSync(swiftBin, [jobFile], { stdio: 'inherit' });
}

function encodePreviewGif({ sampleFrames, outputGif, workDir, swiftBin }) {
  fs.mkdirSync(path.dirname(outputGif), { recursive: true });
  if (HAS_FFMPEG) {
    const listPath = path.join(workDir, 'gif.concat.txt');
    const lines = [];
    for (const f of sampleFrames) {
      lines.push(`file '${f.path.replace(/'/g, "'\\''")}'`);
      lines.push('duration 0.066667');
    }
    fs.writeFileSync(listPath, lines.join('\n'));
    execFileSync('ffmpeg', [
      '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
      '-vf', 'fps=15,scale=760:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer',
      outputGif,
    ], { stdio: 'ignore' });
    return;
  }
  const jobFile = path.join(workDir, 'gif.job.json');
  fs.writeFileSync(jobFile, JSON.stringify({
    mode: 'gif',
    output: outputGif,
    width: 760,
    height: 428,
    fps: 15,
    frames: sampleFrames,
  }));
  execFileSync(swiftBin, [jobFile], { stdio: 'inherit' });
}

function probeMp4(mp4Path, workDir, swiftBin) {
  if (HAS_FFMPEG) {
    const out = execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,r_frame_rate,bit_rate:format=duration,size',
      '-of', 'json', mp4Path,
    ], { encoding: 'utf8' });
    return JSON.parse(out);
  }
  const jobFile = path.join(workDir, `${path.basename(mp4Path)}.probe.json`);
  fs.writeFileSync(jobFile, JSON.stringify({ mode: 'probe', output: mp4Path }));
  const out = execFileSync(swiftBin, [jobFile], { encoding: 'utf8' }).trim();
  return JSON.parse(out);
}

function sampleSubsequence(frames, startOffsetSec, spanSec, fps) {
  if (!frames.length) return [];
  const t0 = frames[0].t + startOffsetSec;
  const count = Math.max(1, Math.round(spanSec * fps));
  const out = [];
  let idx = 0;
  for (let i = 0; i < count; i++) {
    const target = t0 + i / fps;
    while (idx + 1 < frames.length && frames[idx + 1].t <= target) idx++;
    out.push(frames[idx]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Start Local Static Server for fluxfx-docs/dist
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  let filePath = path.join(DOCS_DIST, urlPath);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  } else if (!fs.existsSync(filePath) && fs.existsSync(path.join(filePath, 'index.html'))) {
    filePath = path.join(filePath, 'index.html');
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

fs.mkdirSync(OUT_DIR, { recursive: true });
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxfx-rec-'));
const profileDir = path.join(workDir, 'chrome-prof');
const debugPort = 9560 + Math.floor(Math.random() * 200);

console.log(`Encoder backend: ${HAS_FFMPEG ? 'ffmpeg (libx264 CRF 16)' : 'Apple VideoToolbox H.264 (Swift AVFoundation @ 20 Mbps)'}`);
const swiftBin = HAS_FFMPEG ? null : compileSwiftEncoder(workDir);

const chrome = spawn(CHROME_BIN, [
  '--headless=new',
  `--remote-debugging-port=${debugPort}`,
  `--user-data-dir=${profileDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--autoplay-policy=no-user-gesture-required',
  '--enable-webgl',
  '--ignore-gpu-blocklist',
  `--window-size=${WIDTH},${HEIGHT}`,
  'about:blank',
], { stdio: 'ignore' });

async function waitForWs() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(150);
  }
  throw new Error('Headless Chrome CDP failed to start');
}

async function openPage(cdp, routePath, waitSelector, focusStageSelector, cinemaStageHeight = '760px') {
  await cdp.send('Page.navigate', { url: `${baseUrl}${routePath}` });
  for (let i = 0; i < 80; i++) {
    const ok = await cdp.eval(`Boolean(window.FluxFX && document.querySelector(${JSON.stringify(waitSelector)}))`).catch(() => false);
    if (ok) break;
    await sleep(100);
  }
  // Cinema studio framing: hide sidebar/topbar clutter and center the interactive stage cleanly in 1920x1080
  await cdp.eval(`(() => {
    document.documentElement.classList.add('dark');
    const st = document.createElement('style');
    st.id = '__fx-cinema-frame';
    st.textContent = \`
      html, body { background: #070a0f !important; overflow-x: hidden !important; }
      .topbar, .docs-sidebar, .toc-sidebar, .site-footer, .doc-pager { display: none !important; }
      .docs-shell, .docs-layout { display: block !important; max-width: 1520px !important; margin: 0 auto !important; padding: 28px 40px !important; }
      .docs-main, .doc-content { max-width: 1440px !important; width: 100% !important; margin: 0 auto !important; padding: 0 !important; }
      #stage-brush, #stage-fracture, #stage-frosted-hand { height: ${cinemaStageHeight} !important; min-height: ${cinemaStageHeight} !important; }
      .ha-demo-card { padding: 28px !important; }
      .ha-demo-slot { min-height: 360px !important; }
    \`;
    document.head.appendChild(st);
    window.dispatchEvent(new Event('resize'));
    const stage = document.querySelector(${JSON.stringify(focusStageSelector)});
    if (stage) {
      stage.scrollIntoView({ behavior: 'instant', block: 'center' });
    }
  })()`);
  await sleep(1000);
}

const results = [];
const gifMontageFrames = [];

try {
  const wsUrl = await waitForWs();
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // =========================================================================
  // CLIP 1: brush-reveal Hero (Slow sweep across portrait, 1s pause, smooth return)
  // =========================================================================
  if (shouldRun('clip1')) {
  console.log('\n[1/4] Recording clip-01-brush-reveal.mp4 ...');
  await openPage(cdp, '/docs/effects/brush-reveal/', '#stage-brush canvas', '#stage-brush', '740px');
  await installStudioOverlay(cdp, 'FluxFX v0.5.0 · data-fx="brush-reveal" · WebGL2 FBO · 0 lines of custom JS');
  const bRect = await cdp.eval(`document.querySelector('#stage-brush').getBoundingClientRect().toJSON()`);
  const bEnter = { x: bRect.left + bRect.width * 0.34, y: bRect.top + bRect.height * 0.42 };
  const bLeftEye = { x: bRect.left + bRect.width * 0.44, y: bRect.top + bRect.height * 0.36 };
  const bRightEye = { x: bRect.left + bRect.width * 0.56, y: bRect.top + bRect.height * 0.40 };
  const bJaw = { x: bRect.left + bRect.width * 0.50, y: bRect.top + bRect.height * 0.58 };
  const bCenter = { x: bRect.left + bRect.width * 0.50, y: bRect.top + bRect.height * 0.44 };

  const rec1 = await startScreencastCapture(cdp, path.join(workDir, 'clip1'));
  await sleep(300);
  await moveCursorSmooth(cdp, bEnter, bLeftEye, 650);
  await moveCursorSmooth(cdp, bLeftEye, bRightEye, 1300);
  await moveCursorSmooth(cdp, bRightEye, bJaw, 1150);
  await sleep(1000); // 1s pause showing dual-layer cybernetic reveal
  await moveCursorSmooth(cdp, bJaw, bCenter, 1000);
  await sleep(500);
  const frames1 = await rec1.stop();
  const out1 = path.join(OUT_DIR, 'clip-01-brush-reveal.mp4');
  const dur1 = Math.min(6.2, Math.max(5.2, frames1.length > 1 ? frames1[frames1.length - 1].t - frames1[0].t : 5.8));
  encodeFramesToMp4({ frames: frames1, durationSec: dur1, outputMp4: out1, workDir, swiftBin });
  results.push({ clip: 'clip-01-brush-reveal.mp4', path: out1, rawFrames: frames1.length, meta: probeMp4(out1, workDir, swiftBin) });
  gifMontageFrames.push(...sampleSubsequence(frames1, 1.0, 2.0, 15));
  }

  // =========================================================================
  // CLIP 2: fracture-surface-reveal (NOIR 01 Paper Tear — center -> bottom-right)
  // =========================================================================
  if (shouldRun('clip2')) {
  console.log('\n[2/4] Recording clip-02-fracture-paper-tear.mp4 ...');
  await openPage(cdp, '/docs/effects/fracture-surface-reveal/', '#stage-fracture canvas', '#stage-fracture', '740px');
  await installStudioOverlay(cdp, 'FluxFX v0.5.0 · data-fx="fracture-surface-reveal" · RGBA16F Cellulose Tear');
  const fRect = await cdp.eval(`document.querySelector('#stage-fracture').getBoundingClientRect().toJSON()`);
  const fStart = { x: fRect.left + fRect.width * 0.44, y: fRect.top + fRect.height * 0.34 };
  const fMid = { x: fRect.left + fRect.width * 0.55, y: fRect.top + fRect.height * 0.50 };
  const fEnd = { x: fRect.left + fRect.width * 0.64, y: fRect.top + fRect.height * 0.68 };
  const fBack = { x: fRect.left + fRect.width * 0.46, y: fRect.top + fRect.height * 0.54 };

  const rec2 = await startScreencastCapture(cdp, path.join(workDir, 'clip2'));
  await sleep(300);
  await moveCursorSmooth(cdp, { x: fRect.left + fRect.width * 0.34, y: fStart.y }, fStart, 450);
  await pressCursor(cdp, fStart);
  await moveCursorSmooth(cdp, fStart, fMid, 1100, { pressed: true });
  await moveCursorSmooth(cdp, fMid, fEnd, 1150, { pressed: true });
  await moveCursorSmooth(cdp, fEnd, fBack, 950, { pressed: true });
  await releaseCursor(cdp, fBack);
  await sleep(1600); // Show fibrous cellulose ledges & Eikonal self-healing
  const frames2 = await rec2.stop();
  const out2 = path.join(OUT_DIR, 'clip-02-fracture-paper-tear.mp4');
  const dur2 = Math.min(6.2, Math.max(5.2, frames2.length > 1 ? frames2[frames2.length - 1].t - frames2[0].t : 5.8));
  encodeFramesToMp4({ frames: frames2, durationSec: dur2, outputMp4: out2, workDir, swiftBin });
  results.push({ clip: 'clip-02-fracture-paper-tear.mp4', path: out2, rawFrames: frames2.length, meta: probeMp4(out2, workDir, swiftBin) });
  gifMontageFrames.push(...sampleSubsequence(frames2, 1.3, 2.0, 15));
  }

  // =========================================================================
  // CLIP 3: frosted-hand (Hover inversion -> 1.5s press-and-hold -> wheel scroll)
  // =========================================================================
  if (shouldRun('clip3')) {
  console.log('\n[3/4] Recording clip-03-frosted-hand.mp4 ...');
  await openPage(cdp, '/docs/effects/frosted-hand/', '#stage-frosted-hand canvas', '#stage-frosted-hand', '760px');
  await installStudioOverlay(cdp, 'FluxFX v0.5.0 · data-fx="frosted-hand" · 3D Optical Press & Scroll-Push');
  const hRect = await cdp.eval(`document.querySelector('#stage-frosted-hand').getBoundingClientRect().toJSON()`);
  const hLeft = { x: hRect.left + hRect.width * 0.34, y: hRect.top + hRect.height * 0.44 };
  const hCenter = { x: hRect.left + hRect.width * 0.54, y: hRect.top + hRect.height * 0.46 };

  const rec3 = await startScreencastCapture(cdp, path.join(workDir, 'clip3'));
  await sleep(250);
  await moveCursorSmooth(cdp, { x: hRect.left + hRect.width * 0.22, y: hLeft.y }, hLeft, 550);
  await moveCursorSmooth(cdp, hLeft, hCenter, 1200);
  // 1.5s firm press-and-hold (Hertzian pad flattening + fingertip condensation)
  await pressCursor(cdp, hCenter);
  await sleep(1500);
  await releaseCursor(cdp, hCenter);
  await sleep(450);
  // Smooth wheel scroll inside frosted-hand stage (1:1 scroll-push grip!)
  for (let i = 0; i < 24; i++) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: hCenter.x,
      y: hCenter.y,
      deltaX: 0,
      deltaY: 44,
    });
    await sleep(45);
  }
  await sleep(800);
  const frames3 = await rec3.stop();
  const out3 = path.join(OUT_DIR, 'clip-03-frosted-hand.mp4');
  const dur3 = Math.min(6.4, Math.max(5.4, frames3.length > 1 ? frames3[frames3.length - 1].t - frames3[0].t : 6.0));
  encodeFramesToMp4({ frames: frames3, durationSec: dur3, outputMp4: out3, workDir, swiftBin });
  results.push({ clip: 'clip-03-frosted-hand.mp4', path: out3, rawFrames: frames3.length, meta: probeMp4(out3, workDir, swiftBin) });
  gifMontageFrames.push(...sampleSubsequence(frames3, 1.8, 2.0, 15));
  }

  // =========================================================================
  // CLIP 4: /docs/guides/htmx-alpine/ Live HTMX Swap (Auto-mount + Zero-leak cleanup)
  // =========================================================================
  if (shouldRun('clip4')) {
  console.log('\n[4/4] Recording clip-04-htmx-auto-hydrate.mp4 ...');
  await openPage(cdp, '/docs/guides/htmx-alpine/', '#ha-btn-swap', '#ha-demo-slot', '640px');
  await installStudioOverlay(cdp, 'FluxFX v0.5.0 · 2.38 KB Loader · HTMX Auto-Hydrate & Zero-Leak Prune');
  const swapRect = await cdp.eval(`document.getElementById('ha-btn-swap').getBoundingClientRect().toJSON()`);
  const clearRect = await cdp.eval(`document.getElementById('ha-btn-clear').getBoundingClientRect().toJSON()`);
  const swapPt = { x: swapRect.left + swapRect.width / 2, y: swapRect.top + swapRect.height / 2 };
  const clearPt = { x: clearRect.left + clearRect.width / 2, y: clearRect.top + clearRect.height / 2 };

  const rec4 = await startScreencastCapture(cdp, path.join(workDir, 'clip4'));
  await sleep(300);
  // Click Simulate HTMX Swap (+2 nodes)
  await moveCursorSmooth(cdp, { x: swapPt.x - 140, y: swapPt.y + 70 }, swapPt, 550);
  await pressCursor(cdp, swapPt);
  await sleep(90);
  await releaseCursor(cdp, swapPt);
  await sleep(500);
  // Tilt & pull across both auto-hydrated cards
  const slotRect = await cdp.eval(`document.getElementById('ha-demo-slot').getBoundingClientRect().toJSON()`);
  const card1Pt = { x: slotRect.left + slotRect.width * 0.25, y: slotRect.top + slotRect.height * 0.48 };
  const card2Pt = { x: slotRect.left + slotRect.width * 0.72, y: slotRect.top + slotRect.height * 0.48 };
  await moveCursorSmooth(cdp, swapPt, card1Pt, 600);
  await moveCursorSmooth(cdp, card1Pt, { x: card1Pt.x + 110, y: card1Pt.y - 30 }, 550);
  await moveCursorSmooth(cdp, { x: card1Pt.x + 110, y: card1Pt.y - 30 }, card2Pt, 700);
  await sleep(350);
  // Click Clear Swapped Nodes -> Mounted drops cleanly back to 0!
  await moveCursorSmooth(cdp, card2Pt, clearPt, 600);
  await pressCursor(cdp, clearPt);
  await sleep(90);
  await releaseCursor(cdp, clearPt);
  await sleep(1100);
  const frames4 = await rec4.stop();
  const out4 = path.join(OUT_DIR, 'clip-04-htmx-auto-hydrate.mp4');
  const dur4 = Math.min(6.2, Math.max(5.2, frames4.length > 1 ? frames4[frames4.length - 1].t - frames4[0].t : 5.8));
  encodeFramesToMp4({ frames: frames4, durationSec: dur4, outputMp4: out4, workDir, swiftBin });
  results.push({ clip: 'clip-04-htmx-auto-hydrate.mp4', path: out4, rawFrames: frames4.length, meta: probeMp4(out4, workDir, swiftBin) });
  }

  // =========================================================================
  // README Highlight Preview GIF (760x428 @ 15fps montage of Clips 1, 2, 3)
  // =========================================================================
  if (gifMontageFrames.length > 0) {
    console.log(`\n[GIF] Encoding README preview (${gifMontageFrames.length} frames -> ${GIF_OUT}) ...`);
    encodePreviewGif({ sampleFrames: gifMontageFrames, outputGif: GIF_OUT, workDir, swiftBin });
    const gifBytes = fs.statSync(GIF_OUT).size;
    console.log(`README Preview GIF: ${GIF_OUT} (${(gifBytes / 1024 / 1024).toFixed(2)} MB)`);
  }

  console.log('\n=== Launch Clip Recording Summary ===');
  for (const r of results) {
    console.log(`${r.clip} | captured=${r.rawFrames} frames | ${JSON.stringify(r.meta)} | ${r.path}`);
  }
  if (cdp.errors.length) {
    console.warn('Page exceptions during capture:', cdp.errors);
  }

  ws.close();
} finally {
  chrome.kill('SIGTERM');
  server.close();
  try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
}

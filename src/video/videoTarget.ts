import { Ticker } from '../core/Ticker';
import { clamp, isReducedMotionPreferred, isWin, nowMs } from '../core/signals/Signal';
import type { FXTargetBinding } from '../core/targets/domTarget';

export type VideoScrubTier = 'high' | 'mid' | 'low' | 'bitmap' | 'poster';
export type VideoRenderMode = 'auto' | 'canvas' | 'video';

export interface VideoSourceLadder {
    high?: string;
    mid?: string;
    low?: string;
}

export interface VideoTargetOptions {
    /** Source frames per second for midpoint snapping (default: 30) */
    fps?: number;
    /** GOP keyframe interval used by Fast-Flick Turbo (default: 8) */
    gop?: number;
    /** Optional start trim timestamp in seconds (default: 0) */
    start?: number;
    /** Optional end trim timestamp in seconds (default: video.duration) */
    end?: number;
    /** Video-seconds/sec velocity threshold to enter keyframe turbo (default: 4.0) */
    fastThreshold?: number;
    /** Hysteresis exit velocity threshold to leave keyframe turbo (default: 2.5) */
    fastExitThreshold?: number;
    /** Single-flight seek watchdog timeout in ms (default: 500) */
    watchdogMs?: number;
    /** Optional multi-rung source ladder for seek-latency adaptive tiering */
    sources?: VideoSourceLadder;
    /** Enable seek-latency probes & live EWMA tiering even without a multi-rung ladder (default: auto if sources provided) */
    adaptiveTier?: boolean;
    /** Maximum uncompressed RGBA byte budget for >120ms sparse ImageBitmap fallback (default: 35 MB) */
    maxBitmapBytes?: number;
    /** Opt-in forward-only playbackRate scrub assist (default: false; NEVER uses negative playbackRate) */
    playMode?: boolean;
    /** Presentation mode: 'auto' (CORS-safe mirror canvas + opacity:0.001 video), 'canvas', or 'video' */
    renderMode?: VideoRenderMode;
    /** Optional poster image URL shown on reduced-motion / Save-Data / bitmap fallback */
    poster?: string;
    /** Respect prefers-reduced-motion: reduce (default: true) */
    respectReducedMotion?: boolean;
    /** Respect navigator.connection.saveData (default: true) */
    respectSaveData?: boolean;
    /** Force src release (pause + removeAttribute('src') + load) on destroy even for user-supplied <video> */
    releaseOnDestroy?: boolean;
    /** Optional callback fired whenever adaptive tier changes */
    onTierChange?: (tier: VideoScrubTier, ewmaSeekMs: number) => void;
}

export interface VideoTargetStats {
    tier: VideoScrubTier;
    renderMode: 'canvas' | 'video';
    ewmaSeekMs: number;
    velocity: number;
    turboActive: boolean;
    inFlight: boolean;
    pending: boolean;
    dispatchedSeeks: number;
    completedSeeks: number;
    coalescedUpdates: number;
    discardedSnapBacks: number;
    watchdogRetries: number;
    watchdogTierDrops: number;
    turboSeeks: number;
    exactSettleSeeks: number;
    playModeActive: boolean;
    playModeBlocked: boolean;
    bitmapCount: number;
    bitmapBytes: number;
    shownTime: number | null;
    targetTime: number;
    probeState: 'idle' | 'running' | 'done' | 'aborted' | 'skipped';
}

export interface VideoTargetBinding extends FXTargetBinding {
    getStats(): VideoTargetStats;
    getTier(): VideoScrubTier;
    seekToTime(sec: number): void;
}

export type VideoTargetInput = HTMLVideoElement | HTMLElement | string | null | undefined;

interface NetworkInfoLike {
    saveData?: boolean;
}

interface BitmapKeyEntry {
    time: number;
    bitmap: ImageBitmap;
    bytes: number;
}

const DEFAULT_MAX_BITMAP_BYTES = 35 * 1024 * 1024;
const BITMAP_MAX_HEIGHT = 360;
const PLAY_RATE_MIN = 0.25;
const PLAY_RATE_MAX = 3.0;
const PLAY_RATE_STEP = 0.05;
const PLAY_RATE_THROTTLE_MS = 100; // <= 10 Hz
const SETTLE_IDLE_MS = 95;
const MAX_LEAD_SEC = 0.12;

let sessionPlayModeBlocked = false;

function isSaveDataEnabled(): boolean {
    if (typeof navigator === 'undefined') return false;
    const conn = (navigator as Navigator & { connection?: NetworkInfoLike }).connection;
    return Boolean(conn?.saveData);
}

function parseObjectPosToken(token: string | undefined, axis: 'x' | 'y'): number {
    if (!token) return 0.5;
    const t = token.trim().toLowerCase();
    if (axis === 'x') {
        if (t === 'left') return 0;
        if (t === 'right') return 1;
        if (t === 'center') return 0.5;
    } else {
        if (t === 'top') return 0;
        if (t === 'bottom') return 1;
        if (t === 'center') return 0.5;
    }
    if (t.endsWith('%')) {
        const p = parseFloat(t);
        return Number.isFinite(p) ? clamp(p * 0.01, 0, 1) : 0.5;
    }
    return 0.5;
}

function computeMirrorDrawRect(
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
    fit: string,
    posX: number,
    posY: number
): [number, number, number, number] {
    if (fit === 'fill') return [0, 0, dstW, dstH];
    const scale =
        fit === 'contain'
            ? Math.min(dstW / srcW, dstH / srcH)
            : fit === 'none'
              ? 1
              : Math.max(dstW / srcW, dstH / srcH); // 'cover' default
    const dw = srcW * scale;
    const dh = srcH * scale;
    return [(dstW - dw) * posX, (dstH - dh) * posY, dw, dh];
}

function resolveVideoHost(
    input: VideoTargetInput,
    sources?: VideoSourceLadder
): { video: HTMLVideoElement | null; host: HTMLElement | null; owned: boolean } {
    if (!input || !isWin() || typeof document === 'undefined') {
        return { video: null, host: null, owned: false };
    }
    const node =
        typeof input === 'string'
            ? document.querySelector<HTMLElement>(input)
            : (input as HTMLElement);
    if (!node) return { video: null, host: null, owned: false };

    if (typeof HTMLVideoElement !== 'undefined' && node instanceof HTMLVideoElement) {
        return { video: node, host: node.parentElement, owned: false };
    }

    const existing = node.querySelector<HTMLVideoElement>('video');
    if (existing) {
        return { video: existing, host: node, owned: false };
    }

    if (sources && (sources.high || sources.mid || sources.low)) {
        const v = document.createElement('video');
        v.muted = true;
        v.defaultMuted = true;
        v.playsInline = true;
        v.preload = 'auto';
        v.setAttribute('playsinline', '');
        v.setAttribute('webkit-playsinline', '');
        Object.assign(v.style, {
            position: 'absolute',
            inset: '0',
            width: '100%',
            height: '100%',
            objectFit: 'cover',
        });
        node.appendChild(v);
        return { video: v, host: node, owned: true };
    }

    return { video: null, host: node, owned: false };
}

export function createVideoTarget(
    target: VideoTargetInput,
    options: VideoTargetOptions = {}
): VideoTargetBinding {
    const fps = clamp(options.fps ?? 30, 1, 120);
    const gop = Math.max(1, Math.round(options.gop ?? 8));
    const baseFastThreshold = Math.max(0.5, options.fastThreshold ?? 4.0);
    const baseFastExitThreshold = clamp(
        options.fastExitThreshold ?? Math.min(2.5, baseFastThreshold * 0.65),
        0.2,
        baseFastThreshold * 0.95
    );
    const watchdogMs = Math.max(100, options.watchdogMs ?? 500);
    const maxBitmapBytes = Math.max(
        1024 * 1024,
        options.maxBitmapBytes ?? DEFAULT_MAX_BITMAP_BYTES
    );
    const sources = options.sources;
    const hasLadder = Boolean(sources && (sources.high || sources.mid || sources.low));
    const adaptiveEnabled = options.adaptiveTier ?? hasLadder;
    const respectRM = options.respectReducedMotion !== false;
    const respectSD = options.respectSaveData !== false;
    const wantPlayMode = Boolean(options.playMode);
    const requestedRenderMode: VideoRenderMode = options.renderMode ?? 'auto';

    const resolved = resolveVideoHost(target, sources);
    const video = resolved.video;
    const host = resolved.host;
    const ownedVideo = resolved.owned;
    let managedSrc = ownedVideo;

    const saveData = respectSD && isSaveDataEnabled();
    const reducedMotion = respectRM && isReducedMotionPreferred();

    // Save original inline styles for clean restoration on destroy
    const origVideoOpacity = video ? video.style.opacity : '';
    const origVideoPointerEvents = video ? video.style.pointerEvents : '';
    const origVideoPlaybackRate = video ? video.playbackRate : 1;
    const origHostPosition = host ? host.style.position : '';

    let tier: VideoScrubTier = saveData ? (sources?.low ? 'low' : sources?.mid ? 'mid' : 'poster') : 'high';
    let activeRenderMode: 'canvas' | 'video' =
        requestedRenderMode === 'video' ? 'video' : 'canvas';
    let mirrorCanvas: HTMLCanvasElement | null = null;
    let mirrorCtx: CanvasRenderingContext2D | null = null;
    let mirrorFit = 'cover';
    let mirrorPosX = 0.5;
    let mirrorPosY = 0.5;
    let mirrorW = 0;
    let mirrorH = 0;
    let mirrorTainted = false;
    let resizeObs: ResizeObserver | null = null;

    // Poster fallback image
    let posterImg: HTMLImageElement | null = null;

    // Single-flight seek + direction + velocity + turbo + watchdog state
    let duration = 0;
    let lastProgress = 0;
    let hasReceivedApply = false;
    let targetTime = 0;
    let shownTime: number | null = null;
    let inFlight = false;
    let inFlightTarget = 0;
    let inFlightStartedAt = 0;
    let pendingTarget: number | null = null;
    let watchdogTimer: number | null = null;
    let consecutiveStalls = 0;

    let ewmaSeekMs = 24;
    let hasLiveSeekSample = false;
    let smoothedVel = 0; // video-seconds / sec (signed)
    let lastDir: -1 | 0 | 1 = 0;
    let lastRawTime: number | null = null;
    let lastApplyAt = 0;
    let turboActive = false;
    let needsExactSettle = false;

    // Startup probe state (zero visual flash: frozen mirror canvas until done/aborted)
    let probeState: 'idle' | 'running' | 'done' | 'aborted' | 'skipped' = 'idle';
    let probeFrozen = false;
    let probeIndex = 0;
    let probeTargets: number[] = [];
    let probeSamples: number[] = [];
    let probeRestoring = false;
    let probeStartMs = 0;

    // Opt-in forward-only playMode state
    let playModeActive = false;
    let localPlayModeBlocked = sessionPlayModeBlocked;
    let lastRateUpdateAt = 0;
    let currentAppliedRate = 1;

    // Sparse ImageBitmap fallback cache (>120ms tier, <= 35 MB at <= 360p)
    let bitmapCache: BitmapKeyEntry[] = [];
    let bitmapBytes = 0;
    let bitmapExtracting = false;
    let bitmapExtractAbort = false;

    // Metrics
    let dispatchedSeeks = 0;
    let completedSeeks = 0;
    let coalescedUpdates = 0;
    let discardedSnapBacks = 0;
    let watchdogRetries = 0;
    let watchdogTierDrops = 0;
    let turboSeeks = 0;
    let exactSettleSeeks = 0;

    // Lifecycle & Ticker settle loop
    let paused = false;
    let dead = false;
    let offTicker: (() => void) | null = null;

    const getWindowBounds = (): [number, number] => {
        const dur =
            duration > 0
                ? duration
                : video && Number.isFinite(video.duration) && video.duration > 0
                  ? video.duration
                  : 0;
        if (dur <= 0) return [0, 0];
        const s = clamp(options.start ?? 0, 0, Math.max(0, dur - 0.01));
        const e = clamp(options.end ?? dur, s + 0.01, dur);
        return [s, e];
    };

    const snapFrameMidpoint = (tSec: number, useGop: boolean): number => {
        const [s, e] = getWindowBounds();
        if (e <= s) return 0;
        const clamped = clamp(tSec, s, e);
        const maxFrame = Math.max(0, Math.floor((e - 0.001) * fps));
        let frame = clamp(Math.round(clamped * fps - 0.5), 0, maxFrame);
        if (useGop && gop > 1) {
            frame = clamp(Math.round(frame / gop) * gop, 0, maxFrame);
        }
        return clamp((frame + 0.5) / fps, s, Math.max(s, e - 0.001));
    };

    const getEffectiveThresholds = (): [number, number] => {
        if (tier === 'mid' || tier === 'low') {
            return [Math.min(baseFastThreshold, 2.5), Math.min(baseFastExitThreshold, 1.6)];
        }
        return [baseFastThreshold, baseFastExitThreshold];
    };

    const clearWatchdog = () => {
        if (watchdogTimer !== null) {
            window.clearTimeout(watchdogTimer);
            watchdogTimer = null;
        }
    };

    const stopPlayAssist = () => {
        if (!playModeActive) return;
        playModeActive = false;
        if (video) {
            try {
                if (!video.paused) video.pause();
                if (video.playbackRate !== 1) video.playbackRate = 1;
            } catch {
                // ignore
            }
        }
        currentAppliedRate = 1;
    };

    const stopTicker = () => {
        offTicker?.();
        offTicker = null;
    };

    const syncMirrorGeometry = () => {
        if (!mirrorCanvas || !video) return;
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(video) : null;
        if (cs) {
            mirrorFit = cs.objectFit || 'cover';
            const posParts = (cs.objectPosition || '50% 50%').trim().split(/\s+/);
            mirrorPosX = parseObjectPosToken(posParts[0], 'x');
            mirrorPosY = parseObjectPosToken(posParts[1] ?? posParts[0], 'y');
            mirrorCanvas.style.borderRadius = cs.borderRadius || '';
        }
        const rect = video.getBoundingClientRect();
        const cssW = Math.max(1, Math.round(rect.width || video.clientWidth || 1));
        const cssH = Math.max(1, Math.round(rect.height || video.clientHeight || 1));
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.round(cssW * dpr));
        const h = Math.max(1, Math.round(cssH * dpr));
        if (w !== mirrorW || h !== mirrorH) {
            mirrorW = w;
            mirrorH = h;
            mirrorCanvas.width = w;
            mirrorCanvas.height = h;
        }
        // Align canvas to video box inside host
        if (host) {
            const hRect = host.getBoundingClientRect();
            mirrorCanvas.style.left = `${Math.round(rect.left - hRect.left)}px`;
            mirrorCanvas.style.top = `${Math.round(rect.top - hRect.top)}px`;
            mirrorCanvas.style.width = `${cssW}px`;
            mirrorCanvas.style.height = `${cssH}px`;
        }
    };

    const fallbackToRawVideo = () => {
        activeRenderMode = 'video';
        if (mirrorCanvas) {
            mirrorCanvas.remove();
            mirrorCanvas = null;
            mirrorCtx = null;
        }
        if (video) {
            video.style.opacity = origVideoOpacity;
            video.style.pointerEvents = origVideoPointerEvents;
        }
    };

    const drawSourceToMirror = (src: CanvasImageSource, sw: number, sh: number): boolean => {
        if (!mirrorCanvas || !mirrorCtx || sw <= 0 || sh <= 0) return false;
        if (mirrorW <= 0 || mirrorH <= 0) syncMirrorGeometry();
        if (mirrorW <= 0 || mirrorH <= 0) return false;
        try {
            const [dx, dy, dw, dh] = computeMirrorDrawRect(
                sw,
                sh,
                mirrorW,
                mirrorH,
                mirrorFit,
                mirrorPosX,
                mirrorPosY
            );
            mirrorCtx.clearRect(0, 0, mirrorW, mirrorH);
            mirrorCtx.drawImage(src, 0, 0, sw, sh, dx, dy, dw, dh);
            return true;
        } catch {
            mirrorTainted = true;
            fallbackToRawVideo();
            return false;
        }
    };

    const paintVideoFrame = () => {
        if (!video || video.readyState < 2 || video.videoWidth <= 0) return;
        if (activeRenderMode === 'canvas' && mirrorCanvas) {
            drawSourceToMirror(video, video.videoWidth, video.videoHeight);
        }
    };

    const paintNearestBitmap = (tSec: number): boolean => {
        if (!bitmapCache.length) return false;
        let best = bitmapCache[0];
        let bestDiff = Math.abs(best.time - tSec);
        for (let i = 1; i < bitmapCache.length; i++) {
            const d = Math.abs(bitmapCache[i].time - tSec);
            if (d < bestDiff) {
                bestDiff = d;
                best = bitmapCache[i];
            }
        }
        if (activeRenderMode === 'canvas' && mirrorCanvas) {
            const ok = drawSourceToMirror(best.bitmap, best.bitmap.width, best.bitmap.height);
            if (ok) shownTime = best.time;
            return ok;
        }
        return false;
    };

    const setupMirrorCanvas = () => {
        if (!video || !host || activeRenderMode !== 'canvas' || mirrorCanvas || mirrorTainted) return;
        const hcs = typeof getComputedStyle === 'function' ? getComputedStyle(host) : null;
        if (hcs && hcs.position === 'static') {
            host.style.position = 'relative';
        }
        const c = document.createElement('canvas');
        c.setAttribute('data-fluxfx-video-mirror', 'true');
        Object.assign(c.style, {
            position: 'absolute',
            pointerEvents: 'none',
            display: 'block',
            zIndex: '1',
        });
        // Keep backing <video> alive in DOM with opacity: 0.001 (NEVER display:none / visibility:hidden for iOS Safari)
        video.style.opacity = '0.001';
        video.style.pointerEvents = 'none';
        if (video.nextSibling) host.insertBefore(c, video.nextSibling);
        else host.appendChild(c);

        mirrorCanvas = c;
        mirrorCtx = c.getContext('2d', { alpha: true });
        syncMirrorGeometry();

        if (typeof ResizeObserver !== 'undefined') {
            resizeObs = new ResizeObserver(() => {
                if (dead) return;
                syncMirrorGeometry();
                if (tier === 'bitmap' && bitmapCache.length) {
                    paintNearestBitmap(targetTime);
                } else if (!probeFrozen) {
                    paintVideoFrame();
                }
            });
            resizeObs.observe(video);
        }
    };

    const clearBitmaps = () => {
        bitmapExtractAbort = true;
        for (let i = 0; i < bitmapCache.length; i++) {
            try {
                bitmapCache[i].bitmap.close();
            } catch {
                // ignore
            }
        }
        bitmapCache = [];
        bitmapBytes = 0;
    };

    const startBitmapFallbackExtraction = async () => {
        if (
            dead ||
            !video ||
            bitmapExtracting ||
            mirrorTainted ||
            typeof createImageBitmap !== 'function' ||
            video.readyState < 2 ||
            video.videoWidth <= 0 ||
            duration <= 0
        ) {
            return;
        }
        bitmapExtracting = true;
        bitmapExtractAbort = false;
        const [s, e] = getWindowBounds();
        const span = Math.max(0.05, e - s);
        const scale = Math.min(1, BITMAP_MAX_HEIGHT / Math.max(1, video.videoHeight));
        const bw = Math.max(2, Math.round(video.videoWidth * scale));
        const bh = Math.max(2, Math.round(video.videoHeight * scale));
        const perFrameBytes = bw * bh * 4;
        const maxByBudget = Math.max(1, Math.floor(maxBitmapBytes / Math.max(1, perFrameBytes)));
        const gopStepSec = Math.max(gop / fps, span / Math.min(maxByBudget, 24));
        const count = Math.min(maxByBudget, Math.max(2, Math.floor(span / gopStepSec) + 1));

        const scratch = document.createElement('canvas');
        scratch.width = bw;
        scratch.height = bh;
        const sctx = scratch.getContext('2d');
        if (!sctx) {
            bitmapExtracting = false;
            return;
        }

        const savedTarget = targetTime;
        for (let i = 0; i < count; i++) {
            if (dead || bitmapExtractAbort || bitmapBytes + perFrameBytes > maxBitmapBytes) break;
            const t = clamp(s + (i / Math.max(1, count - 1)) * span, s, Math.max(s, e - 0.001));
            const ok = await new Promise<boolean>((resolve) => {
                if (!video) return resolve(false);
                if (Math.abs(video.currentTime - t) < 0.002) return resolve(true);
                let done = false;
                const finish = (v: boolean) => {
                    if (done) return;
                    done = true;
                    window.clearTimeout(timer);
                    video.removeEventListener('seeked', onOk);
                    video.removeEventListener('error', onErr);
                    resolve(v);
                };
                const onOk = () => finish(true);
                const onErr = () => finish(false);
                const timer = window.setTimeout(() => finish(false), watchdogMs);
                video.addEventListener('seeked', onOk, { once: true });
                video.addEventListener('error', onErr, { once: true });
                try {
                    video.currentTime = t;
                } catch {
                    finish(false);
                }
            });
            if (!ok || dead || bitmapExtractAbort) break;
            try {
                sctx.drawImage(video, 0, 0, bw, bh);
                const bmp = await createImageBitmap(scratch);
                if (dead || bitmapExtractAbort) {
                    bmp.close();
                    break;
                }
                bitmapCache.push({ time: video.currentTime, bitmap: bmp, bytes: perFrameBytes });
                bitmapBytes += perFrameBytes;
            } catch {
                mirrorTainted = true;
                fallbackToRawVideo();
                break;
            }
        }
        bitmapExtracting = false;
        if (!dead && bitmapCache.length) {
            paintNearestBitmap(savedTarget);
        }
    };

    const switchSourceForTier = (nextTier: VideoScrubTier) => {
        if (!video || !sources) return;
        const nextUrl =
            nextTier === 'high'
                ? sources.high
                : nextTier === 'mid'
                  ? (sources.mid ?? sources.low)
                  : nextTier === 'low'
                    ? (sources.low ?? sources.mid)
                    : undefined;
        if (!nextUrl) return;
        const currentAttr = video.getAttribute('src') || '';
        if (currentAttr === nextUrl || video.currentSrc === nextUrl) return;
        managedSrc = true;
        clearWatchdog();
        inFlight = false;
        pendingTarget = targetTime;
        try {
            video.pause();
            video.src = nextUrl;
            video.load();
        } catch {
            // ignore
        }
    };

    const setTier = (next: VideoScrubTier) => {
        if (next === tier) return;
        tier = next;
        options.onTierChange?.(tier, Math.round(ewmaSeekMs * 10) / 10);
        if (next === 'mid' || next === 'low') {
            switchSourceForTier(next);
        } else if (next === 'bitmap') {
            if (activeRenderMode === 'canvas' && !mirrorTainted && typeof createImageBitmap === 'function') {
                void startBitmapFallbackExtraction();
            } else if (posterImg && mirrorCanvas) {
                drawSourceToMirror(posterImg, posterImg.naturalWidth, posterImg.naturalHeight);
                tier = 'poster';
            }
        }
    };

    const evaluateAdaptiveTier = (latencyMs: number) => {
        if (!adaptiveEnabled || saveData || reducedMotion) return;
        if (latencyMs > 120) {
            setTier('bitmap');
        } else if (latencyMs >= 50) {
            if (tier === 'high') {
                setTier(sources?.mid ? 'mid' : sources?.low ? 'low' : 'mid');
            }
        } else if (tier === 'high') {
            // stay high
        }
    };

    const stepDownTier = () => {
        watchdogTierDrops++;
        if (tier === 'high') setTier(sources?.mid ? 'mid' : sources?.low ? 'low' : 'mid');
        else if (tier === 'mid') setTier(sources?.low ? 'low' : 'bitmap');
        else if (tier === 'low') setTier('bitmap');
    };

    const wakeTicker = () => {
        if (!offTicker && !dead && !paused) {
            offTicker = Ticker.addWrite(onSettleTick);
        }
    };

    const dispatchSeek = (desiredSec: number, isExactSettle = false) => {
        if (dead || paused || !video || video.readyState < 1 || duration <= 0) return;

        // If bitmap tier is populated, draw synchronously with zero decoder seeks!
        if (tier === 'bitmap' && bitmapCache.length >= 2) {
            paintNearestBitmap(desiredSec);
            return;
        }

        const snapped = snapFrameMidpoint(desiredSec, turboActive && !isExactSettle);

        // Single-flight gate: NEVER assign currentTime while seeking
        if (inFlight || video.seeking) {
            pendingTarget = desiredSec;
            coalescedUpdates++;
            if (watchdogTimer === null && video.seeking) {
                inFlight = true;
                inFlightTarget = desiredSec;
                inFlightStartedAt = nowMs();
                watchdogTimer = window.setTimeout(onSeekWatchdog, watchdogMs);
            }
            wakeTicker();
            return;
        }

        // Skip redundant micro-seek already at frame midpoint
        if (
            shownTime !== null &&
            Math.abs(video.currentTime - snapped) < 0.25 / fps &&
            Math.abs(shownTime - snapped) < 0.25 / fps
        ) {
            return;
        }

        stopPlayAssist();
        inFlight = true;
        inFlightTarget = snapped;
        inFlightStartedAt = nowMs();
        dispatchedSeeks++;
        if (turboActive && !isExactSettle) turboSeeks++;
        if (isExactSettle) exactSettleSeeks++;

        clearWatchdog();
        watchdogTimer = window.setTimeout(onSeekWatchdog, watchdogMs);
        wakeTicker();

        try {
            video.currentTime = snapped;
        } catch {
            clearWatchdog();
            inFlight = false;
        }
    };

    const onSeekWatchdog = () => {
        watchdogTimer = null;
        if (dead || !video || !inFlight) return;

        // Probe hang: abort probe cleanly and restore
        if (probeState === 'running') {
            abortStartupProbe();
            return;
        }

        consecutiveStalls++;
        watchdogRetries++;
        const retryTarget = pendingTarget ?? inFlightTarget;
        pendingTarget = null;
        inFlight = false;

        if (consecutiveStalls >= 2) {
            consecutiveStalls = 0;
            stepDownTier();
        }

        if (!dead && !paused && tier !== 'poster') {
            // Re-dispatch once cleanly with slight 1ms epsilon if identical so Safari triggers seeked
            const snapped = snapFrameMidpoint(retryTarget, turboActive);
            const nudged =
                Math.abs(video.currentTime - snapped) < 0.001
                    ? clamp(snapped + 0.002, 0, Math.max(0, duration - 0.001))
                    : snapped;
            inFlight = true;
            inFlightTarget = nudged;
            inFlightStartedAt = nowMs();
            dispatchedSeeks++;
            watchdogTimer = window.setTimeout(onSeekWatchdog, watchdogMs);
            try {
                video.currentTime = nudged;
            } catch {
                clearWatchdog();
                inFlight = false;
            }
        }
    };

    const abortStartupProbe = () => {
        if (probeState !== 'running') return;
        probeState = 'aborted';
        probeRestoring = false;
        probeFrozen = false;
        clearWatchdog();
        inFlight = false;
    };

    const stepStartupProbe = () => {
        if (dead || !video || probeState !== 'running') return;
        if (probeIndex < probeTargets.length) {
            const nextT = probeTargets[probeIndex++];
            probeStartMs = nowMs();
            inFlight = true;
            clearWatchdog();
            watchdogTimer = window.setTimeout(onSeekWatchdog, watchdogMs);
            try {
                video.currentTime = nextT;
            } catch {
                abortStartupProbe();
            }
            return;
        }
        // All 3 probes completed: compute median latency, evaluate tier, restore initial target before unfreezing!
        probeSamples.sort((a, b) => a - b);
        const median = probeSamples.length
            ? probeSamples[Math.floor(probeSamples.length / 2)]
            : 24;
        ewmaSeekMs = median;
        hasLiveSeekSample = true;
        probeRestoring = true;
        const restoreT = snapFrameMidpoint(targetTime, false);
        inFlight = true;
        clearWatchdog();
        watchdogTimer = window.setTimeout(() => {
            probeRestoring = false;
            probeFrozen = false;
            probeState = 'done';
            inFlight = false;
            evaluateAdaptiveTier(median);
        }, watchdogMs);
        try {
            if (Math.abs(video.currentTime - restoreT) < 0.002) {
                clearWatchdog();
                probeRestoring = false;
                probeFrozen = false;
                probeState = 'done';
                inFlight = false;
                paintVideoFrame();
                shownTime = video.currentTime;
                evaluateAdaptiveTier(median);
            } else {
                video.currentTime = restoreT;
            }
        } catch {
            abortStartupProbe();
        }
    };

    const beginStartupProbe = () => {
        if (
            dead ||
            !video ||
            !adaptiveEnabled ||
            probeState !== 'idle' ||
            reducedMotion ||
            saveData ||
            hasReceivedApply ||
            duration < 0.25
        ) {
            if (probeState === 'idle') probeState = 'skipped';
            return;
        }
        // Freeze initial frame/poster on mirror canvas so probes produce ZERO visual flash!
        paintVideoFrame();
        if (video.readyState >= 2) shownTime = video.currentTime;
        probeFrozen = true;
        probeState = 'running';
        probeSamples = [];
        probeIndex = 0;
        const [s, e] = getWindowBounds();
        const span = Math.max(0.05, e - s);
        probeTargets = [
            snapFrameMidpoint(s + span * 0.15, false),
            snapFrameMidpoint(s + span * 0.5, false),
            snapFrameMidpoint(s + span * 0.85, false),
        ];
        stepStartupProbe();
    };

    const onVideoSeeked = () => {
        if (dead || !video) return;
        clearWatchdog();
        const now = nowMs();

        // Handle startup probe phase (mirror canvas stays frozen -> zero visual flash)
        if (probeState === 'running') {
            inFlight = false;
            if (probeRestoring) {
                probeRestoring = false;
                probeFrozen = false;
                probeState = 'done';
                paintVideoFrame();
                shownTime = video.currentTime;
                const med = probeSamples.length
                    ? probeSamples[Math.floor(probeSamples.length / 2)]
                    : ewmaSeekMs;
                evaluateAdaptiveTier(med);
                if (pendingTarget !== null) {
                    const nxt = pendingTarget;
                    pendingTarget = null;
                    dispatchSeek(nxt, false);
                }
                return;
            }
            const sample = Math.max(0.5, now - probeStartMs);
            probeSamples.push(sample);
            stepStartupProbe();
            return;
        }

        if (!inFlight && !probeFrozen) {
            // External or post-abort seeked event: commit frame and flush any queued pendingTarget
            paintVideoFrame();
            shownTime = video.currentTime;
            if (pendingTarget !== null) {
                const nextT = pendingTarget;
                pendingTarget = null;
                dispatchSeek(nextT, false);
            }
            return;
        }

        const seekSampleMs = Math.max(0.5, now - inFlightStartedAt);
        ewmaSeekMs = hasLiveSeekSample ? ewmaSeekMs * 0.75 + seekSampleMs * 0.25 : seekSampleMs;
        hasLiveSeekSample = true;
        consecutiveStalls = 0;
        inFlight = false;
        completedSeeks++;

        if (adaptiveEnabled && completedSeeks >= 4) {
            evaluateAdaptiveTier(ewmaSeekMs);
        }

        const frameTime = video.currentTime;
        const latestTarget = pendingTarget ?? targetTime;

        // Zero Snap-Back Direction Filter:
        // Commit frame ONLY if sign(t_frame - t_shown) === sign(t* - t_shown) (or already close to t*)
        const frameTol = 0.5 / fps;
        let wrongDirection = false;
        if (shownTime !== null && Math.abs(latestTarget - shownTime) > frameTol) {
            const frameDir = Math.sign(frameTime - shownTime);
            const desiredDir = Math.sign(latestTarget - shownTime);
            if (frameDir !== 0 && desiredDir !== 0 && frameDir !== desiredDir) {
                wrongDirection = true;
            }
        }

        if (wrongDirection) {
            discardedSnapBacks++;
            // Do NOT overwrite mirror canvas with stale wrong-direction frame; re-seek immediately!
            pendingTarget = null;
            dispatchSeek(latestTarget, !turboActive && !needsExactSettle);
            return;
        }

        // Valid forward/reverse frame: commit to mirror canvas & update shownTime
        if (!probeFrozen) {
            paintVideoFrame();
            shownTime = frameTime;
        }

        if (pendingTarget !== null) {
            const nextT = pendingTarget;
            pendingTarget = null;
            dispatchSeek(nextT, false);
        } else if (needsExactSettle && !turboActive) {
            const exactT = snapFrameMidpoint(targetTime, false);
            needsExactSettle = false;
            if (Math.abs(frameTime - exactT) > 0.35 / fps) {
                dispatchSeek(exactT, true);
            }
        }
    };

    const tryForwardPlayMode = (desiredSec: number, vel: number, now: number): boolean => {
        if (
            !wantPlayMode ||
            localPlayModeBlocked ||
            sessionPlayModeBlocked ||
            !video ||
            video.readyState < 2 ||
            reducedMotion ||
            saveData ||
            tier === 'bitmap' ||
            tier === 'poster'
        ) {
            return false;
        }

        const delta = desiredSec - video.currentTime;
        // Strictly forward-only: NEVER assign negative playbackRate; pause on reverse or large jumps
        if (delta <= 0.25 / fps || delta > 1.2 || vel <= 0.05) {
            stopPlayAssist();
            return false;
        }

        const rawRate = clamp(Math.max(vel, delta * 3.0), PLAY_RATE_MIN, PLAY_RATE_MAX);
        const quantized = clamp(
            Math.round(rawRate / PLAY_RATE_STEP) * PLAY_RATE_STEP,
            PLAY_RATE_MIN,
            PLAY_RATE_MAX
        );

        if (
            !playModeActive ||
            (now - lastRateUpdateAt >= PLAY_RATE_THROTTLE_MS &&
                Math.abs(quantized - currentAppliedRate) >= PLAY_RATE_STEP * 0.5)
        ) {
            try {
                video.playbackRate = quantized;
                currentAppliedRate = quantized;
                lastRateUpdateAt = now;
            } catch {
                localPlayModeBlocked = true;
                sessionPlayModeBlocked = true;
                stopPlayAssist();
                return false;
            }
        }

        if (video.paused) {
            try {
                const p = video.play();
                playModeActive = true;
                if (p && typeof p.catch === 'function') {
                    p.catch(() => {
                        localPlayModeBlocked = true;
                        sessionPlayModeBlocked = true;
                        stopPlayAssist();
                        dispatchSeek(targetTime, false);
                    });
                }
            } catch {
                localPlayModeBlocked = true;
                sessionPlayModeBlocked = true;
                stopPlayAssist();
                return false;
            }
        } else {
            playModeActive = true;
        }

        wakeTicker();
        return true;
    };

    const onSettleTick = (_t: number, dt: number) => {
        if (dead || paused || !video) return stopTicker();

        const now = nowMs();
        const idleElapsed = now - lastApplyAt;

        // Exponentially decay velocity when input pauses
        if (idleElapsed > 32) {
            smoothedVel *= Math.exp(-Math.max(dt, 0.004) * 14);
            if (Math.abs(smoothedVel) < 0.05) smoothedVel = 0;
        }

        const [, exitThresh] = getEffectiveThresholds();
        if (turboActive && (Math.abs(smoothedVel) < exitThresh || idleElapsed >= SETTLE_IDLE_MS)) {
            turboActive = false;
            needsExactSettle = true;
        }
        if (!turboActive && needsExactSettle && !inFlight && pendingTarget === null) {
            const exactT = snapFrameMidpoint(targetTime, false);
            needsExactSettle = false;
            if (shownTime === null || Math.abs(shownTime - exactT) > 0.35 / fps) {
                dispatchSeek(exactT, true);
            }
        }

        if (playModeActive) {
            paintVideoFrame();
            shownTime = video.currentTime;
            if (
                video.currentTime >= targetTime - 0.35 / fps ||
                idleElapsed >= SETTLE_IDLE_MS ||
                targetTime < video.currentTime
            ) {
                stopPlayAssist();
                if (Math.abs(video.currentTime - snapFrameMidpoint(targetTime, false)) > 0.45 / fps) {
                    dispatchSeek(targetTime, true);
                }
            }
        }

        // Sleep ticker cleanly at 0% idle CPU once settled
        if (
            !inFlight &&
            pendingTarget === null &&
            !turboActive &&
            !needsExactSettle &&
            !playModeActive &&
            idleElapsed >= SETTLE_IDLE_MS
        ) {
            stopTicker();
        }
    };

    const applyTargetTime = (rawTime: number) => {
        if (dead || paused || !video) return;

        // Abort startup probe immediately on first real user scroll/input!
        if (probeState === 'running') {
            abortStartupProbe();
        }

        const now = nowMs();
        const [s, e] = getWindowBounds();
        if (e <= s) {
            targetTime = rawTime;
            return;
        }

        const clampedRaw = clamp(rawTime, s, e);
        const dt = lastApplyAt > 0 ? clamp((now - lastApplyAt) * 0.001, 0.004, 0.25) : 0;
        const delta = lastRawTime !== null ? clampedRaw - lastRawTime : 0;
        const newDir: -1 | 0 | 1 = delta > 1e-4 ? 1 : delta < -1e-4 ? -1 : 0;

        // Direction sign change: immediately reset velocity & predictive lead to 0 (Zero Snap-Back!)
        if (newDir !== 0 && lastDir !== 0 && newDir !== lastDir) {
            smoothedVel = 0;
            stopPlayAssist();
        } else if (dt > 0 && newDir !== 0) {
            const instVel = clamp(delta / dt, -60, 60);
            smoothedVel = smoothedVel === 0 ? instVel : smoothedVel * 0.55 + instVel * 0.45;
        }
        if (newDir !== 0) lastDir = newDir;
        lastRawTime = clampedRaw;
        lastApplyAt = now;

        // Keyframe-Only Fast-Flick Turbo hysteresis
        const [enterThresh, exitThresh] = getEffectiveThresholds();
        const absV = Math.abs(smoothedVel);
        if (!turboActive && absV > enterThresh) {
            turboActive = true;
            needsExactSettle = true;
        } else if (turboActive && absV < exitThresh) {
            turboActive = false;
            needsExactSettle = true;
        }

        // Predictive lead ONLY in consistent steady direction (zeroed on reversal!)
        const leadSec =
            !reducedMotion && absV > 0.15 && newDir === lastDir
                ? clamp(smoothedVel * Math.min(ewmaSeekMs * 0.001, MAX_LEAD_SEC) * 0.6, -0.25, 0.25)
                : 0;
        const desiredSec = clamp(clampedRaw + leadSec, s, e);
        targetTime = clampedRaw;

        if (reducedMotion) {
            if (shownTime === null) dispatchSeek(clampedRaw, true);
            return;
        }

        if (tryForwardPlayMode(clampedRaw, smoothedVel, now)) {
            return;
        }

        wakeTicker();
        dispatchSeek(desiredSec, false);
    };

    const onLoadedMetadata = () => {
        if (dead || !video) return;
        duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
        if (activeRenderMode === 'canvas') setupMirrorCanvas();
        if (duration > 0 && hasReceivedApply) {
            const [s, e] = getWindowBounds();
            targetTime = clamp(s + lastProgress * (e - s), s, e);
            dispatchSeek(targetTime, true);
        }
    };

    const onLoadedData = () => {
        if (dead || !video) return;
        duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration;
        if (activeRenderMode === 'canvas') setupMirrorCanvas();
        if (!probeFrozen && shownTime === null) {
            paintVideoFrame();
            shownTime = video.currentTime;
        }
        if (probeState === 'idle') {
            beginStartupProbe();
        }
    };

    // Initial setup
    if (video && isWin()) {
        video.muted = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');

        if (options.poster && typeof Image !== 'undefined') {
            const pImg = new Image();
            pImg.onload = () => {
                if (dead) return;
                posterImg = pImg;
                if (shownTime === null && mirrorCanvas) {
                    drawSourceToMirror(pImg, pImg.naturalWidth, pImg.naturalHeight);
                }
            };
            pImg.src = options.poster;
        }

        if (hasLadder) {
            const initialSrc = saveData
                ? (sources?.low ?? sources?.mid ?? sources?.high)
                : (sources?.high ?? sources?.mid ?? sources?.low);
            if (initialSrc && !video.getAttribute('src') && !video.currentSrc) {
                managedSrc = true;
                video.src = initialSrc;
            }
        }

        if (activeRenderMode === 'canvas') {
            setupMirrorCanvas();
        }

        video.addEventListener('loadedmetadata', onLoadedMetadata);
        video.addEventListener('loadeddata', onLoadedData);
        video.addEventListener('seeked', onVideoSeeked);

        if (video.readyState >= 1) onLoadedMetadata();
        if (video.readyState >= 2) onLoadedData();
    }

    const apply = (progress: number, _velocity = 0): void => {
        if (dead || paused) return;
        const p = clamp(progress, 0, 1);
        const prev = lastProgress;
        lastProgress = p;
        const isFirst = !hasReceivedApply;
        hasReceivedApply = true;
        // Do not abort startup probe on initial mount bind(0) before user actually moves progress
        if (isFirst && probeState === 'running' && Math.abs(p - prev) < 1e-4) return;
        const [s, e] = getWindowBounds();
        if (e <= s) return;
        applyTargetTime(s + p * (e - s));
    };

    return {
        apply,
        seekToTime(sec: number) {
            if (dead || paused) return;
            hasReceivedApply = true;
            const [s, e] = getWindowBounds();
            if (e > s) lastProgress = clamp((sec - s) / (e - s), 0, 1);
            applyTargetTime(sec);
        },
        getTier: () => tier,
        getStats(): VideoTargetStats {
            return {
                tier,
                renderMode: activeRenderMode,
                ewmaSeekMs: Math.round(ewmaSeekMs * 10) / 10,
                velocity: Math.round(smoothedVel * 100) / 100,
                turboActive,
                inFlight,
                pending: pendingTarget !== null,
                dispatchedSeeks,
                completedSeeks,
                coalescedUpdates,
                discardedSnapBacks,
                watchdogRetries,
                watchdogTierDrops,
                turboSeeks,
                exactSettleSeeks,
                playModeActive,
                playModeBlocked: localPlayModeBlocked || sessionPlayModeBlocked,
                bitmapCount: bitmapCache.length,
                bitmapBytes,
                shownTime,
                targetTime,
                probeState,
            };
        },
        pause() {
            paused = true;
            stopPlayAssist();
            clearWatchdog();
            stopTicker();
        },
        resume() {
            if (dead || !paused) return;
            paused = false;
            if (hasReceivedApply && duration > 0) {
                const [s, e] = getWindowBounds();
                applyTargetTime(s + lastProgress * (e - s));
            }
        },
        refresh() {
            if (dead) return;
            syncMirrorGeometry();
            if (tier === 'bitmap' && bitmapCache.length) paintNearestBitmap(targetTime);
            else if (!probeFrozen) paintVideoFrame();
        },
        destroy(restore = true) {
            if (dead) return;
            dead = true;
            clearWatchdog();
            stopPlayAssist();
            stopTicker();
            clearBitmaps();
            resizeObs?.disconnect();
            resizeObs = null;

            if (mirrorCanvas) {
                mirrorCanvas.remove();
                mirrorCanvas = null;
                mirrorCtx = null;
            }
            if (video) {
                video.removeEventListener('loadedmetadata', onLoadedMetadata);
                video.removeEventListener('loadeddata', onLoadedData);
                video.removeEventListener('seeked', onVideoSeeked);
                try {
                    video.pause();
                } catch {
                    // ignore
                }
                if (managedSrc || options.releaseOnDestroy) {
                    try {
                        video.removeAttribute('src');
                        video.load();
                    } catch {
                        // ignore
                    }
                    if (ownedVideo) video.remove();
                } else if (restore) {
                    video.style.opacity = origVideoOpacity;
                    video.style.pointerEvents = origVideoPointerEvents;
                    try {
                        video.playbackRate = origVideoPlaybackRate;
                    } catch {
                        // ignore
                    }
                }
            }
            if (restore && host && origHostPosition === '') {
                host.style.position = origHostPosition;
            }
        },
    };
}

export const videoTarget = createVideoTarget;
export const video = createVideoTarget;

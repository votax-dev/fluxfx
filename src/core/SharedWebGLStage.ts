import { BufferPool } from './BufferPool';
import {
    adaptPaletteForTheme,
    detectElementIsDark,
    toHexColor,
    type RgbTuple,
} from './color';
import { DynamicResolution } from './DynamicResolution';
import { performanceGuard, type ProtectionTier } from './PerformanceGuard';
import { DEFAULT_VERTEX_SHADER, ShaderCache } from './ShaderCache';
import { Ticker } from './Ticker';
import {
    notifyWebGLBudgetFreed,
    registerStageBudgetProvider,
    reserveSharedStageContext,
} from './webglBudget';
import type {
    LayerMode,
    QualityLevel,
    ThemeMode,
    UniformValue,
} from './types';

export interface SharedStageOptions {
    /** CSS z-index for the shared fixed overlay canvas (default: 0) */
    zIndex?: number;
    /** Minimum DPR for dynamic resolution scaling (default: 0.75) */
    minDpr?: number;
    /** Maximum DPR cap (default: 2.0) */
    maxDpr?: number;
    /** Enable adaptive DPR scaling via DynamicResolution (default: true) */
    dynamicResolution?: boolean;
}

export interface SharedSlotOptions {
    fragmentShader: string;
    vertexShader?: string;
    uniforms?: Record<string, UniformValue>;
    colors?: [string, string, string] | string[];
    lightColors?: string | [string, string, string] | string[];
    darkColors?: string | [string, string, string] | string[];
    theme?: ThemeMode;
    speed?: number;
    quality?: QualityLevel;
    layer?: LayerMode;
    preserveBg?: boolean;
    interactive?: boolean;
    trackScroll?: boolean;
    respectReducedMotion?: boolean;
    /**
     * Whether this slot animates continuously each frame.
     * Defaults to `true` when `fragmentShader` references `uTime`, else `false` (on-demand).
     */
    continuous?: boolean;
}

export interface SharedShaderSlot {
    readonly element: HTMLElement;
    setUniform(name: string, value: UniformValue): void;
    getUniform(name: string): UniformValue | undefined;
    updateOptions(next: Partial<SharedSlotOptions>): void;
    pause(): void;
    resume(): void;
    isIdle(): boolean;
    wake(): void;
    destroy(): void;
}

export interface SharedStageStats {
    active: boolean;
    contextLost: boolean;
    totalSlots: number;
    visibleSlots: number;
    culledSlots: number;
    drawnCallsLastFrame: number;
    totalDrawCalls: number;
    dpr: number;
    fps: number;
    frameTimeMs: number;
    canvas: HTMLCanvasElement | null;
}

interface ChildStyleBackup {
    el: HTMLElement;
    position: string;
    zIndex: string;
}

interface InternalSlot {
    id: number;
    el: HTMLElement;
    fragmentShader: string;
    vertexShader: string;
    programEntry: ReturnType<typeof ShaderCache.getOrCreateProgram> | null;
    programFailed: boolean;
    customUniforms: Map<string, UniformValue>;
    colors?: [string, string, string] | string[];
    lightColors?: string | [string, string, string] | string[];
    darkColors?: string | [string, string, string] | string[];
    theme: ThemeMode;
    resolvedDark: boolean;
    quality: QualityLevel;
    layer: LayerMode;
    preserveBg?: boolean;
    interactive: boolean;
    trackScroll: boolean;
    respectReducedMotion: boolean;
    continuous: boolean;
    targetSpeed: number;
    currentSpeed: number;
    elapsedSec: number;
    paused: boolean;
    destroyed: boolean;
    dirty: boolean;
    visible: boolean;
    cssLeft: number;
    cssTop: number;
    cssW: number;
    cssH: number;
    borderRadiusCss: number;
    // Unclipped viewport rect in GL backing-store pixels (bottom-left origin)
    vx: number;
    vy: number;
    vw: number;
    vh: number;
    // Clamped scissor rect intersected with [0, 0, canvasW, canvasH]
    cx: number;
    cy: number;
    cw: number;
    ch: number;
    // Per-slot smoothed pointer & scroll state
    mouse: [number, number];
    targetMouse: [number, number];
    mouseVel: [number, number];
    mouseActive: number;
    targetMouseActive: number;
    mouseDown: number;
    scroll: number;
    targetScroll: number;
    scrollVel: number;
    childBackups: ChildStyleBackup[];
}

const FULLSCREEN_TRIANGLE = new Float32Array([-1, -1, 3, -1, -1, 3]);
const UTIME_DECL_RE = /\buniform\s+float\s+uTime\b|\buTime\b/;

function damp(lambda: number, dt: number): number {
    return 1 - Math.exp(-lambda * dt);
}

function parseColorList(colors?: string | [string, string, string] | string[]): RgbTuple[] {
    if (!colors) return [];
    const list =
        typeof colors === 'string'
            ? colors
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
            : colors.filter(Boolean);
    const out: RgbTuple[] = [];
    for (let i = 0; i < list.length; i++) {
        const hex = toHexColor(list[i], '#6366f1');
        const v = BufferPool.hexToVec3Into(hex, BufferPool.scratchVec3);
        out.push([v[0], v[1], v[2]]);
    }
    return out;
}

function toTriplet(list: RgbTuple[]): [RgbTuple, RgbTuple, RgbTuple] {
    const c1: RgbTuple = list[0] ?? [0.39, 0.4, 0.95];
    const c2: RgbTuple = list[1] ?? c1;
    const c3: RgbTuple = list[2] ?? c2;
    return [c1, c2, c3];
}

function readCachedBorderRadiusPx(el: HTMLElement): number {
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return 0;
    try {
        const raw = window.getComputedStyle(el).borderTopLeftRadius;
        const parsed = parseFloat(raw);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } catch {
        return 0;
    }
}

function liftSlotChildren(el: HTMLElement): ChildStyleBackup[] {
    const backups: ChildStyleBackup[] = [];
    if (typeof window === 'undefined') return backups;
    const children = el.children;
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (!(child instanceof HTMLElement)) continue;
        if (child.hasAttribute('data-fluxfx-canvas') || child.classList.contains('fx-shared-webgl-stage')) {
            continue;
        }
        try {
            const cs = window.getComputedStyle(child);
            const hasExplicitZ = cs.zIndex !== 'auto' && cs.zIndex !== '' && Number(cs.zIndex) >= 1;
            if (cs.position === 'static' || !hasExplicitZ) {
                backups.push({
                    el: child,
                    position: child.style.position,
                    zIndex: child.style.zIndex,
                });
                if (cs.position === 'static') {
                    child.style.position = 'relative';
                }
                if (!hasExplicitZ) {
                    child.style.zIndex = '1';
                }
            }
        } catch {
            // Ignore detached or non-standard nodes
        }
    }
    return backups;
}

function restoreSlotChildren(backups: ChildStyleBackup[]): void {
    for (let i = 0; i < backups.length; i++) {
        const b = backups[i];
        b.el.style.position = b.position;
        b.el.style.zIndex = b.zIndex;
    }
    backups.length = 0;
}

export class SharedWebGLStage {
    private slots = new Map<number, InternalSlot>();
    private slotsByEl = new Map<HTMLElement, Set<InternalSlot>>();
    private nextSlotId = 1;

    private canvas: HTMLCanvasElement | null = null;
    private gl: WebGL2RenderingContext | null = null;
    private vao: WebGLVertexArrayObject | null = null;
    private vbo: WebGLBuffer | null = null;
    private dynamicRes: DynamicResolution | null = null;

    private zIndex = 0;
    private minDprOpt = 0.75;
    private maxDprOpt = 2.0;
    private dynamicResolutionOpt = true;

    private vw = 1;
    private vh = 1;
    private currentDpr = 1;
    private targetCanvasW = 1;
    private targetCanvasH = 1;

    private viewportDirty = true;
    private rectsDirty = true;
    private frameDirty = true;
    private canvasHasPixels = false;
    private isContextLost = false;
    private isStagePaused = false;
    private isReducedMotion = false;
    private protectionTier: ProtectionTier = performanceGuard.tier;

    private offRead: (() => void) | null = null;
    private offWrite: (() => void) | null = null;
    private offPerfGuard: (() => void) | null = null;
    private resizeObserver: ResizeObserver | null = null;
    private reducedMotionQuery: MediaQueryList | null = null;
    private dprMediaQuery: MediaQueryList | null = null;
    private hasWindowListeners = false;

    private lastDrawNow = 0;
    private avgDrawDeltaMs = 0;
    private reportedFps = 0;
    private reportedFrameTimeMs = 0;
    private lastVisibleSlots = 0;
    private lastCulledSlots = 0;
    private lastDrawCalls = 0;
    private totalDrawCalls = 0;

    constructor() {
        registerStageBudgetProvider({
            getActiveContexts: () => (this.gl !== null && !this.isContextLost ? 1 : 0),
            getRenderStats: () => ({
                activeRendering: this.reportedFps > 0 && this.lastVisibleSlots > 0 ? 1 : 0,
                fps: this.reportedFps,
                frameTimeMs: this.reportedFrameTimeMs,
            }),
            setUniformForElement: (el, name, value) => this.setUniformForElement(el, name, value),
        });
    }

    public configure(options: SharedStageOptions): void {
        if (typeof options.zIndex === 'number' && Number.isFinite(options.zIndex)) {
            this.zIndex = Math.round(options.zIndex);
            if (this.canvas) {
                this.canvas.style.zIndex = String(this.zIndex);
            }
        }
        if (typeof options.minDpr === 'number' && options.minDpr > 0) {
            this.minDprOpt = options.minDpr;
        }
        if (typeof options.maxDpr === 'number' && options.maxDpr > 0) {
            this.maxDprOpt = options.maxDpr;
        }
        if (typeof options.dynamicResolution === 'boolean') {
            this.dynamicResolutionOpt = options.dynamicResolution;
        }
        this.syncDprBounds();
    }

    public getStats(): SharedStageStats {
        return {
            active: this.gl !== null && !this.isContextLost,
            contextLost: this.isContextLost,
            totalSlots: this.slots.size,
            visibleSlots: this.lastVisibleSlots,
            culledSlots: this.lastCulledSlots,
            drawnCallsLastFrame: this.lastDrawCalls,
            totalDrawCalls: this.totalDrawCalls,
            dpr: this.currentDpr,
            fps: this.reportedFps,
            frameTimeMs: this.reportedFrameTimeMs,
            canvas: this.canvas,
        };
    }

    public setUniformForElement(el: HTMLElement, name: string, value: UniformValue): boolean {
        const set = this.slotsByEl.get(el);
        if (!set || set.size === 0) return false;
        let matched = false;
        set.forEach((slot) => {
            if (slot.destroyed) return;
            this.applySlotUniform(slot, name, value);
            matched = true;
        });
        return matched;
    }

    public mountSlot(el: HTMLElement, options: SharedSlotOptions): SharedShaderSlot {
        if (typeof window === 'undefined' || typeof document === 'undefined') {
            return {
                element: el,
                setUniform() {},
                getUniform: () => undefined,
                updateOptions() {},
                pause() {},
                resume() {},
                isIdle: () => true,
                wake() {},
                destroy() {},
            };
        }

        const continuous =
            typeof options.continuous === 'boolean'
                ? options.continuous
                : UTIME_DECL_RE.test(options.fragmentShader);

        const theme: ThemeMode = options.theme ?? 'auto';
        const resolvedDark = this.resolveDarkTheme(el, theme);
        const quality: QualityLevel = options.quality ?? 'medium';
        const layer: LayerMode = options.layer ?? 'background';
        const speed =
            typeof options.speed === 'number' && Number.isFinite(options.speed) ? options.speed : 1.0;

        const slot: InternalSlot = {
            id: this.nextSlotId++,
            el,
            fragmentShader: options.fragmentShader,
            vertexShader: options.vertexShader ?? DEFAULT_VERTEX_SHADER,
            programEntry: null,
            programFailed: false,
            customUniforms: new Map(),
            colors: options.colors,
            lightColors: options.lightColors,
            darkColors: options.darkColors,
            theme,
            resolvedDark,
            quality,
            layer,
            preserveBg: options.preserveBg,
            interactive: options.interactive !== false,
            trackScroll: options.trackScroll ?? false,
            respectReducedMotion: options.respectReducedMotion !== false,
            continuous,
            targetSpeed: speed,
            currentSpeed: speed,
            elapsedSec: 0,
            paused: false,
            destroyed: false,
            dirty: true,
            visible: false,
            cssLeft: 0,
            cssTop: 0,
            cssW: 0,
            cssH: 0,
            borderRadiusCss: readCachedBorderRadiusPx(el),
            vx: 0,
            vy: 0,
            vw: 0,
            vh: 0,
            cx: 0,
            cy: 0,
            cw: 0,
            ch: 0,
            mouse: [0.5, 0.5],
            targetMouse: [0.5, 0.5],
            mouseVel: [0, 0],
            mouseActive: 0,
            targetMouseActive: 0,
            mouseDown: 0,
            scroll: 0,
            targetScroll: 0,
            scrollVel: 0,
            // Do NOT set isolation: isolate on slot containers so fixed z-index: 0 canvas layers behind slot children cleanly
            childBackups: layer === 'overlay' ? [] : liftSlotChildren(el),
        };

        this.seedSlotUniforms(slot, options, true);

        this.slots.set(slot.id, slot);
        let elSet = this.slotsByEl.get(el);
        if (!elSet) {
            elSet = new Set();
            this.slotsByEl.set(el, elSet);
        }
        elSet.add(slot);

        this.ensureStageInitialized();
        this.resizeObserver?.observe(el);

        el.setAttribute('data-fx-ready', 'true');
        this.rectsDirty = true;
        this.frameDirty = true;
        this.wakeTicker();

        const handle: SharedShaderSlot = {
            element: el,
            setUniform: (name, value) => {
                if (slot.destroyed) return;
                this.applySlotUniform(slot, name, value);
            },
            getUniform: (name) => slot.customUniforms.get(name),
            updateOptions: (next) => {
                if (slot.destroyed) return;
                this.updateSlotOptions(slot, next);
            },
            pause: () => {
                if (slot.destroyed || slot.paused) return;
                slot.paused = true;
                slot.visible = false;
                slot.cw = 0;
                slot.ch = 0;
                this.rectsDirty = true;
                this.frameDirty = true;
                this.wakeTicker();
            },
            resume: () => {
                if (slot.destroyed || !slot.paused) return;
                slot.paused = false;
                slot.dirty = true;
                this.rectsDirty = true;
                this.frameDirty = true;
                this.wakeTicker();
            },
            isIdle: () => {
                if (slot.destroyed || slot.paused || !slot.visible) return true;
                if (this.isContextLost || !this.gl) return true;
                if (slot.continuous && !(slot.respectReducedMotion && this.isReducedMotion)) {
                    return false;
                }
                return !slot.dirty && !this.isSlotSettling(slot);
            },
            wake: () => {
                if (slot.destroyed) return;
                slot.dirty = true;
                this.frameDirty = true;
                this.wakeTicker();
            },
            destroy: () => {
                this.unmountSlot(slot);
            },
        };

        return handle;
    }

    public pause(): void {
        if (this.isStagePaused) return;
        this.isStagePaused = true;
        this.sleepTicker();
    }

    public resume(): void {
        if (!this.isStagePaused) return;
        this.isStagePaused = false;
        this.rectsDirty = true;
        this.frameDirty = true;
        if (this.slots.size > 0) {
            this.wakeTicker();
        }
    }

    public destroy(): void {
        const list = Array.from(this.slots.values());
        for (let i = 0; i < list.length; i++) {
            this.unmountSlot(list[i]);
        }
        this.teardownStage();
    }

    private unmountSlot(slot: InternalSlot): void {
        if (slot.destroyed) return;
        slot.destroyed = true;
        this.slots.delete(slot.id);
        const set = this.slotsByEl.get(slot.el);
        if (set) {
            set.delete(slot);
            if (set.size === 0) {
                this.slotsByEl.delete(slot.el);
                this.resizeObserver?.unobserve(slot.el);
                slot.el.removeAttribute('data-fx-ready');
            }
        }
        restoreSlotChildren(slot.childBackups);
        slot.customUniforms.clear();

        if (this.slots.size === 0) {
            this.teardownStage();
        } else {
            this.rectsDirty = true;
            this.frameDirty = true;
            this.wakeTicker();
        }
    }

    private ensureStageInitialized(): void {
        if (this.canvas && this.gl) return;
        if (typeof window === 'undefined' || typeof document === 'undefined') return;

        // Reserve 1 context slot inside the unified budget (may evict an idle quad or external lease if capped)
        reserveSharedStageContext();

        const canvas = document.createElement('canvas');
        canvas.className = 'fx-shared-webgl-stage';
        canvas.setAttribute('data-fluxfx-canvas', 'true');
        canvas.setAttribute('aria-hidden', 'true');
        canvas.style.cssText = [
            'position:fixed',
            'inset:0',
            'width:100vw',
            'height:100vh',
            'pointer-events:none',
            `z-index:${this.zIndex}`,
            'display:block',
        ].join(';');

        document.body.appendChild(canvas);

        const gl = canvas.getContext('webgl2', {
            alpha: true,
            premultipliedAlpha: true,
            antialias: false,
            depth: false,
            stencil: false,
            powerPreference: 'high-performance',
            preserveDrawingBuffer: false,
        });

        if (!gl) {
            console.warn('[FluxFX] SharedWebGLStage: WebGL2 context unavailable.');
            canvas.remove();
            return;
        }

        this.canvas = canvas;
        this.gl = gl;
        this.isContextLost = false;
        this.canvasHasPixels = false;
        this.viewportDirty = true;
        this.rectsDirty = true;
        this.frameDirty = true;

        if (typeof window.matchMedia === 'function') {
            this.reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
            this.isReducedMotion = this.reducedMotionQuery.matches;
            this.reducedMotionQuery.addEventListener?.('change', this.handleReducedMotionChange);
        } else {
            this.isReducedMotion = false;
        }

        const { minDpr, maxDpr } = this.resolveDprBounds();
        this.dynamicRes = new DynamicResolution({
            minScale: this.dynamicResolutionOpt ? minDpr : maxDpr,
            maxScale: maxDpr,
        });
        this.currentDpr = this.dynamicRes.scale;

        this.initGLResources(gl);

        canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
        canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false);

        this.bindGlobalListeners();
    }

    private initGLResources(gl: WebGL2RenderingContext): void {
        const vao = gl.createVertexArray();
        const vbo = gl.createBuffer();
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, FULLSCREEN_TRIANGLE, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        this.vao = vao;
        this.vbo = vbo;
    }

    private teardownStage(): void {
        this.sleepTicker();
        this.unbindGlobalListeners();

        if (this.canvas) {
            this.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
            this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored, false);
        }

        if (this.gl) {
            const gl = this.gl;
            const lost = gl.isContextLost();
            if (!lost) {
                if (this.vbo) gl.deleteBuffer(this.vbo);
                if (this.vao) gl.deleteVertexArray(this.vao);
                ShaderCache.disposeContext(gl);
                gl.bindVertexArray(null);
                gl.bindBuffer(gl.ARRAY_BUFFER, null);
                gl.useProgram(null);
                gl.getExtension('WEBGL_lose_context')?.loseContext();
            } else {
                ShaderCache.disposeContext(gl);
            }
            this.gl = null;
        }

        this.vao = null;
        this.vbo = null;
        this.dynamicRes = null;

        if (this.canvas) {
            this.canvas.remove();
            this.canvas = null;
        }

        this.isContextLost = false;
        this.canvasHasPixels = false;
        this.lastVisibleSlots = 0;
        this.lastCulledSlots = 0;
        this.lastDrawCalls = 0;
        this.reportedFps = 0;
        this.reportedFrameTimeMs = 0;
        this.avgDrawDeltaMs = 0;
        this.lastDrawNow = 0;

        notifyWebGLBudgetFreed();
    }

    private bindGlobalListeners(): void {
        if (this.hasWindowListeners || typeof window === 'undefined') return;
        this.hasWindowListeners = true;

        window.addEventListener('scroll', this.handleScroll, { passive: true, capture: true });
        window.addEventListener('resize', this.handleResize, { passive: true });
        window.addEventListener('pointermove', this.handlePointerMove, { passive: true });
        window.addEventListener('pointerdown', this.handlePointerDown, { passive: true });
        window.addEventListener('pointerup', this.handlePointerUp, { passive: true });
        window.addEventListener('pointercancel', this.handlePointerUp, { passive: true });

        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver((entries) => {
                // Cache borderRadius strictly on ResizeObserver (never on scroll/rAF frames)
                for (let i = 0; i < entries.length; i++) {
                    const target = entries[i].target as HTMLElement;
                    const set = this.slotsByEl.get(target);
                    if (!set) continue;
                    const radius = readCachedBorderRadiusPx(target);
                    set.forEach((slot) => {
                        slot.borderRadiusCss = radius;
                        slot.dirty = true;
                    });
                }
                this.rectsDirty = true;
                this.frameDirty = true;
                this.wakeTicker();
            });
            this.slotsByEl.forEach((_set, el) => this.resizeObserver?.observe(el));
        }

        this.offPerfGuard = performanceGuard.onTierChange(this.handleProtectionTierChange);
        this.watchDevicePixelRatio();
    }

    private unbindGlobalListeners(): void {
        if (this.hasWindowListeners && typeof window !== 'undefined') {
            window.removeEventListener('scroll', this.handleScroll, true);
            window.removeEventListener('resize', this.handleResize);
            window.removeEventListener('pointermove', this.handlePointerMove);
            window.removeEventListener('pointerdown', this.handlePointerDown);
            window.removeEventListener('pointerup', this.handlePointerUp);
            window.removeEventListener('pointercancel', this.handlePointerUp);
            this.hasWindowListeners = false;
        }
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.offPerfGuard?.();
        this.offPerfGuard = null;

        if (this.reducedMotionQuery) {
            this.reducedMotionQuery.removeEventListener?.('change', this.handleReducedMotionChange);
            this.reducedMotionQuery = null;
        }
        if (this.dprMediaQuery) {
            this.dprMediaQuery.removeEventListener?.('change', this.handleDprChange);
            this.dprMediaQuery = null;
        }
    }

    private resolveDprBounds(): { minDpr: number; maxDpr: number } {
        const deviceDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        let baseMax = Math.min(deviceDpr, this.maxDprOpt);
        let baseMin = Math.min(this.minDprOpt, baseMax);
        if (this.protectionTier === 1) {
            baseMax = Math.max(0.65, Number((baseMax * 0.75).toFixed(2)));
            baseMin = Math.min(baseMin, baseMax);
        } else if (this.protectionTier >= 2) {
            baseMax = Math.max(0.55, Math.min(baseMin, Number((baseMax * 0.6).toFixed(2))));
            baseMin = baseMax;
        }
        return { minDpr: baseMin, maxDpr: baseMax };
    }

    private syncDprBounds(): void {
        if (!this.dynamicRes) return;
        const { minDpr, maxDpr } = this.resolveDprBounds();
        const changed = this.dynamicRes.setBounds(
            this.dynamicResolutionOpt ? minDpr : maxDpr,
            maxDpr
        );
        if (changed) {
            this.currentDpr = this.dynamicRes.scale;
            this.viewportDirty = true;
            this.rectsDirty = true;
            this.frameDirty = true;
            this.wakeTicker();
        }
    }

    private watchDevicePixelRatio(): void {
        if (this.dprMediaQuery) {
            this.dprMediaQuery.removeEventListener?.('change', this.handleDprChange);
            this.dprMediaQuery = null;
        }
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
        const dpr = window.devicePixelRatio || 1;
        this.dprMediaQuery = window.matchMedia(`(resolution: ${dpr}dppx)`);
        this.dprMediaQuery.addEventListener?.('change', this.handleDprChange);
    }

    private handleDprChange = (): void => {
        this.syncDprBounds();
        this.watchDevicePixelRatio();
    };

    private handleReducedMotionChange = (e: MediaQueryListEvent): void => {
        this.isReducedMotion = e.matches;
        this.frameDirty = true;
        this.wakeTicker();
    };

    private handleProtectionTierChange = (tier: ProtectionTier): void => {
        if (this.protectionTier === tier) return;
        this.protectionTier = tier;
        this.syncDprBounds();
        this.slots.forEach((slot) => {
            slot.customUniforms.set('uQuality', this.computeEffectiveQuality(slot.quality));
            slot.dirty = true;
        });
        this.frameDirty = true;
        this.wakeTicker();
    };

    private handleScroll = (): void => {
        this.rectsDirty = true;
        this.frameDirty = true;
        this.wakeTicker();
    };

    private handleResize = (): void => {
        this.viewportDirty = true;
        this.rectsDirty = true;
        this.frameDirty = true;
        this.wakeTicker();
    };

    private handlePointerMove = (e: PointerEvent): void => {
        let woke = false;
        const px = e.clientX;
        const py = e.clientY;
        this.slots.forEach((slot) => {
            if (!slot.visible || !slot.interactive || slot.paused || slot.destroyed) return;
            const inside =
                px >= slot.cssLeft &&
                px <= slot.cssLeft + slot.cssW &&
                py >= slot.cssTop &&
                py <= slot.cssTop + slot.cssH;
            if (inside && slot.cssW > 0 && slot.cssH > 0) {
                const nx = Math.min(1, Math.max(0, (px - slot.cssLeft) / slot.cssW));
                const ny = Math.min(1, Math.max(0, 1 - (py - slot.cssTop) / slot.cssH));
                slot.targetMouse[0] = nx;
                slot.targetMouse[1] = ny;
                slot.targetMouseActive = 1;
                slot.dirty = true;
                woke = true;
            } else if (slot.targetMouseActive > 0) {
                slot.targetMouseActive = 0;
                slot.mouseDown = 0;
                slot.dirty = true;
                woke = true;
            }
        });
        if (woke) {
            this.frameDirty = true;
            this.wakeTicker();
        }
    };

    private handlePointerDown = (e: PointerEvent): void => {
        let woke = false;
        const px = e.clientX;
        const py = e.clientY;
        this.slots.forEach((slot) => {
            if (!slot.visible || !slot.interactive || slot.paused || slot.destroyed) return;
            const inside =
                px >= slot.cssLeft &&
                px <= slot.cssLeft + slot.cssW &&
                py >= slot.cssTop &&
                py <= slot.cssTop + slot.cssH;
            if (inside) {
                slot.mouseDown = 1;
                slot.targetMouseActive = 1;
                slot.dirty = true;
                woke = true;
            }
        });
        if (woke) {
            this.frameDirty = true;
            this.wakeTicker();
        }
    };

    private handlePointerUp = (): void => {
        let woke = false;
        this.slots.forEach((slot) => {
            if (slot.mouseDown !== 0) {
                slot.mouseDown = 0;
                slot.dirty = true;
                woke = true;
            }
        });
        if (woke) {
            this.frameDirty = true;
            this.wakeTicker();
        }
    };

    private handleContextLost = (e: Event): void => {
        e.preventDefault();
        this.isContextLost = true;
        this.canvasHasPixels = false;
        this.reportedFps = 0;
        this.reportedFrameTimeMs = 0;
        this.lastDrawNow = 0;
        this.avgDrawDeltaMs = 0;
        if (this.gl) {
            ShaderCache.disposeContext(this.gl);
        }
        this.vao = null;
        this.vbo = null;
        this.slots.forEach((slot) => {
            slot.programEntry = null;
            slot.programFailed = false;
            slot.dirty = true;
        });
        this.sleepTicker();
    };

    private handleContextRestored = (): void => {
        if (!this.gl || this.slots.size === 0) return;
        try {
            this.isContextLost = false;
            this.initGLResources(this.gl);
            this.viewportDirty = true;
            this.rectsDirty = true;
            this.frameDirty = true;
            this.slots.forEach((slot) => {
                slot.programEntry = null;
                slot.programFailed = false;
                slot.dirty = true;
            });
            this.wakeTicker();
        } catch (err) {
            console.error('[FluxFX] SharedWebGLStage failed to restore WebGL2 context:', err);
        }
    };

    private resolveDarkTheme(el: HTMLElement, mode: ThemeMode): boolean {
        if (mode === 'dark') return true;
        if (mode === 'light') return false;
        return detectElementIsDark(el);
    }

    private computeEffectiveQuality(q: QualityLevel): number {
        let base = q === 'high' ? 1.0 : q === 'low' ? 0.0 : 0.5;
        if (this.protectionTier >= 2) base = 0.0;
        else if (this.protectionTier === 1) base = Math.min(base, 0.5);
        return base;
    }

    private seedSlotUniforms(
        slot: InternalSlot,
        options: Partial<SharedSlotOptions>,
        isInitial: boolean
    ): void {
        if (typeof options.speed === 'number' && Number.isFinite(options.speed)) {
            slot.targetSpeed = options.speed;
            if (isInitial) slot.currentSpeed = options.speed;
            slot.customUniforms.set('uSpeed', options.speed);
        } else if (isInitial) {
            slot.customUniforms.set('uSpeed', slot.targetSpeed);
        }

        if (isInitial || options.quality !== undefined) {
            if (options.quality) slot.quality = options.quality;
            slot.customUniforms.set('uQuality', this.computeEffectiveQuality(slot.quality));
        }

        if (options.theme !== undefined) {
            slot.theme = options.theme;
        }
        slot.resolvedDark = this.resolveDarkTheme(slot.el, slot.theme);
        slot.customUniforms.set('uTheme', slot.resolvedDark ? 1.0 : 0.0);

        const paletteTouched =
            isInitial ||
            options.colors !== undefined ||
            options.lightColors !== undefined ||
            options.darkColors !== undefined ||
            options.theme !== undefined;

        if (paletteTouched) {
            if (options.colors !== undefined) slot.colors = options.colors;
            if (options.lightColors !== undefined) slot.lightColors = options.lightColors;
            if (options.darkColors !== undefined) slot.darkColors = options.darkColors;

            const explicit = slot.resolvedDark
                ? parseColorList(slot.darkColors)
                : parseColorList(slot.lightColors);
            const rawBase = parseColorList(slot.colors);
            const resolved =
                explicit.length > 0
                    ? explicit
                    : rawBase.length > 0
                      ? adaptPaletteForTheme(rawBase, slot.resolvedDark)
                      : [];
            if (resolved.length > 0) {
                const [c1, c2, c3] = toTriplet(resolved);
                slot.customUniforms.set('uColor1', c1);
                slot.customUniforms.set('uColor2', c2);
                slot.customUniforms.set('uColor3', c3);
            }
        }

        if (options.uniforms) {
            const entries = Object.entries(options.uniforms);
            for (let i = 0; i < entries.length; i++) {
                slot.customUniforms.set(entries[i][0], entries[i][1]);
            }
        }

        const preserve =
            typeof slot.preserveBg === 'boolean' ? slot.preserveBg : slot.layer === 'overlay';
        if (preserve) {
            slot.customUniforms.set('uTransparentBg', 1.0);
        }
    }

    private updateSlotOptions(slot: InternalSlot, next: Partial<SharedSlotOptions>): void {
        if (typeof next.fragmentShader === 'string' && next.fragmentShader !== slot.fragmentShader) {
            slot.fragmentShader = next.fragmentShader;
            slot.programEntry = null;
            slot.programFailed = false;
        }
        if (typeof next.vertexShader === 'string' && next.vertexShader !== slot.vertexShader) {
            slot.vertexShader = next.vertexShader;
            slot.programEntry = null;
            slot.programFailed = false;
        }
        if (typeof next.interactive === 'boolean') slot.interactive = next.interactive;
        if (typeof next.trackScroll === 'boolean') slot.trackScroll = next.trackScroll;
        if (typeof next.respectReducedMotion === 'boolean') {
            slot.respectReducedMotion = next.respectReducedMotion;
        }
        if (typeof next.continuous === 'boolean') slot.continuous = next.continuous;
        if (next.layer !== undefined) slot.layer = next.layer;
        if (typeof next.preserveBg === 'boolean') slot.preserveBg = next.preserveBg;

        this.seedSlotUniforms(slot, next, false);
        slot.dirty = true;
        this.frameDirty = true;
        this.wakeTicker();
    }

    private applySlotUniform(slot: InternalSlot, name: string, value: UniformValue): void {
        if (name === 'uSpeed' && typeof value === 'number' && Number.isFinite(value)) {
            slot.targetSpeed = value;
            slot.currentSpeed = value;
        }
        slot.customUniforms.set(name, value);
        slot.dirty = true;
        this.frameDirty = true;
        this.wakeTicker();
    }

    private isSlotSettling(slot: InternalSlot): boolean {
        if (slot.interactive) {
            if (
                slot.mouseActive > 0.002 ||
                slot.targetMouseActive > 0.5 ||
                Math.abs(slot.targetMouse[0] - slot.mouse[0]) > 0.001 ||
                Math.abs(slot.targetMouse[1] - slot.mouse[1]) > 0.001
            ) {
                return true;
            }
        }
        if (slot.trackScroll && Math.abs(slot.targetScroll - slot.scroll) > 0.0005) {
            return true;
        }
        return false;
    }

    private wakeTicker(): void {
        if (this.isStagePaused || this.isContextLost || !this.gl || this.slots.size === 0) return;
        if (this.offRead && this.offWrite) return;
        this.offRead = Ticker.addRead(this.onRead);
        this.offWrite = Ticker.addWrite(this.onWrite);
    }

    private sleepTicker(): void {
        if (this.offRead) {
            this.offRead();
            this.offRead = null;
        }
        if (this.offWrite) {
            this.offWrite();
            this.offWrite = null;
        }
        this.lastDrawNow = 0;
        this.reportedFps = 0;
        this.reportedFrameTimeMs = 0;
    }

    // =========================================================================
    // Phase 1 (READ): Strictly batched DOM geometry reads & frustum culling
    // =========================================================================
    private onRead = (_timeSec: number, _deltaSec: number, _now: number): void => {
        if (this.isStagePaused || this.isContextLost || !this.gl || !this.canvas) return;

        if (this.viewportDirty) {
            this.viewportDirty = false;
            this.vw = Math.max(1, window.innerWidth || document.documentElement?.clientWidth || 1);
            this.vh = Math.max(1, window.innerHeight || document.documentElement?.clientHeight || 1);
            this.rectsDirty = true;
            this.frameDirty = true;
        }

        const dpr = this.dynamicRes ? this.dynamicRes.scale : 1;
        this.currentDpr = dpr;
        this.targetCanvasW = Math.max(1, Math.round(this.vw * dpr));
        this.targetCanvasH = Math.max(1, Math.round(this.vh * dpr));

        if (!this.rectsDirty) return;
        this.rectsDirty = false;
        this.frameDirty = true;

        const vw = this.vw;
        const vh = this.vh;
        const cwMax = this.targetCanvasW;
        const chMax = this.targetCanvasH;

        this.slots.forEach((slot) => {
            if (slot.destroyed || slot.paused || !slot.el.isConnected) {
                slot.visible = false;
                slot.cw = 0;
                slot.ch = 0;
                return;
            }

            const rect = slot.el.getBoundingClientRect();
            slot.cssLeft = rect.left;
            slot.cssTop = rect.top;
            slot.cssW = rect.width;
            slot.cssH = rect.height;

            // Viewport frustum culling
            if (
                rect.width <= 0 ||
                rect.height <= 0 ||
                rect.bottom <= 0 ||
                rect.top >= vh ||
                rect.right <= 0 ||
                rect.left >= vw
            ) {
                slot.visible = false;
                slot.cw = 0;
                slot.ch = 0;
                return;
            }

            // Unclipped viewport keeps UVs anchored to the DOM element while partially scrolled off-screen
            const vx = Math.round(rect.left * dpr);
            const vy = Math.round((vh - rect.bottom) * dpr);
            const vwPx = Math.max(1, Math.round(rect.width * dpr));
            const vhPx = Math.max(1, Math.round(rect.height * dpr));

            // Clamped scissor box intersected with canvas bounds [0, cwMax] x [0, chMax]
            const x0 = Math.max(0, Math.min(cwMax, vx));
            const y0 = Math.max(0, Math.min(chMax, vy));
            const x1 = Math.max(0, Math.min(cwMax, vx + vwPx));
            const y1 = Math.max(0, Math.min(chMax, vy + vhPx));
            const cw = x1 - x0;
            const ch = y1 - y0;

            slot.vx = vx;
            slot.vy = vy;
            slot.vw = vwPx;
            slot.vh = vhPx;
            slot.cx = x0;
            slot.cy = y0;
            slot.cw = cw;
            slot.ch = ch;
            slot.visible = cw > 0 && ch > 0;

            if (slot.trackScroll) {
                const total = vh + rect.height;
                const progress = total > 0 ? Math.min(1, Math.max(0, (vh - rect.top) / total)) : 0;
                slot.targetScroll = progress;
                if (slot.scroll === 0 && !slot.dirty) {
                    slot.scroll = progress;
                }
            }
        });
    };

    // =========================================================================
    // Phase 2 (WRITE): Single-canvas scissor pass, zero DOM layout reads
    // =========================================================================
    private onWrite = (_timeSec: number, deltaSec: number, now: number): void => {
        if (this.isStagePaused || this.isContextLost || !this.gl || !this.canvas) {
            this.sleepTicker();
            return;
        }

        // Wait for the next READ phase if rects/viewport were invalidated mid-WRITE
        if (this.viewportDirty || this.rectsDirty) {
            return;
        }

        const gl = this.gl;

        // ProtectionTier 2 throttles stage cadence to ~30fps
        if (this.protectionTier === 2 && this.lastDrawNow > 0 && now - this.lastDrawNow < 32) {
            return;
        }

        // Apply backing-store resize only when dimensions changed (resizing clears buffer)
        if (
            this.canvas.width !== this.targetCanvasW ||
            this.canvas.height !== this.targetCanvasH
        ) {
            this.canvas.width = this.targetCanvasW;
            this.canvas.height = this.targetCanvasH;
            this.frameDirty = true;
        }

        let visibleCount = 0;
        let needsRedraw = this.frameDirty;
        let needsNextTick = false;
        let anyInteractiveActive = false;

        this.slots.forEach((slot) => {
            if (slot.destroyed || slot.paused || !slot.visible || slot.cw <= 0 || slot.ch <= 0) {
                return;
            }
            visibleCount++;

            const settling = this.isSlotSettling(slot);
            const animating =
                slot.continuous && !(slot.respectReducedMotion && this.isReducedMotion);
            if (slot.targetMouseActive > 0.5 || slot.mouseDown > 0.5) {
                anyInteractiveActive = true;
            }
            if (slot.dirty || animating || settling) {
                needsRedraw = true;
            }
            if (animating || settling) {
                needsNextTick = true;
            }
        });

        const culledCount = Math.max(0, this.slots.size - visibleCount);

        // ProtectionTier 3 (survival): pause ambient rendering when not actively interacted with
        if (this.protectionTier >= 3 && !anyInteractiveActive && !this.frameDirty) {
            this.lastVisibleSlots = visibleCount;
            this.lastCulledSlots = culledCount;
            this.lastDrawCalls = 0;
            this.reportedFps = 0;
            this.reportedFrameTimeMs = 0;
            return;
        }

        // Case A: 0 visible slots -> perform one clean clear if canvas still had pixels, then sleep
        if (visibleCount === 0) {
            if (this.canvasHasPixels) {
                gl.disable(gl.SCISSOR_TEST);
                gl.viewport(0, 0, this.canvas.width, this.canvas.height);
                gl.clearColor(0, 0, 0, 0);
                gl.clear(gl.COLOR_BUFFER_BIT);
                this.canvasHasPixels = false;
            }
            this.frameDirty = false;
            this.lastVisibleSlots = 0;
            this.lastCulledSlots = culledCount;
            this.lastDrawCalls = 0;
            this.sleepTicker();
            return;
        }

        // Case B: Visible slots exist, but none need a redraw -> preserve compositor buffer and sleep
        if (!needsRedraw) {
            this.lastVisibleSlots = visibleCount;
            this.lastCulledSlots = culledCount;
            this.sleepTicker();
            return;
        }

        // Case C: Redraw frame — MUST draw ALL visible slots after gl.clear() because preserveDrawingBuffer is false
        const rawDeltaMs = this.lastDrawNow > 0 ? now - this.lastDrawNow : 16.67;
        this.lastDrawNow = now;
        if (rawDeltaMs > 0 && rawDeltaMs < 500) {
            this.avgDrawDeltaMs =
                this.avgDrawDeltaMs === 0
                    ? rawDeltaMs
                    : this.avgDrawDeltaMs * 0.85 + rawDeltaMs * 0.15;
            this.reportedFps = Math.round(1000 / this.avgDrawDeltaMs);
            this.reportedFrameTimeMs = Math.round(this.avgDrawDeltaMs * 100) / 100;

            const targetFps = this.protectionTier >= 2 ? 30 : 60;
            performanceGuard.recordGpuFrame(rawDeltaMs, targetFps, now);
            if (this.dynamicRes && this.dynamicRes.recordFrame(rawDeltaMs, now)) {
                this.viewportDirty = true;
                this.rectsDirty = true;
            }
        }

        const dt = Math.max(0.001, Math.min(deltaSec, 0.05));
        this.frameDirty = false;

        gl.disable(gl.SCISSOR_TEST);
        gl.viewport(0, 0, this.canvas.width, this.canvas.height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.SCISSOR_TEST);
        gl.bindVertexArray(this.vao);

        let lastProgram: WebGLProgram | null = null;
        let drawn = 0;

        this.slots.forEach((slot) => {
            if (slot.destroyed || slot.paused || !slot.visible || slot.cw <= 0 || slot.ch <= 0) {
                return;
            }
            if (slot.programFailed) return;

            if (!slot.programEntry) {
                try {
                    slot.programEntry = ShaderCache.getOrCreateProgram(
                        gl,
                        slot.fragmentShader,
                        slot.vertexShader
                    );
                } catch (err) {
                    slot.programFailed = true;
                    console.error('[FluxFX:SharedWebGLStage] Shader compile error:', err);
                    return;
                }
            }

            const entry = slot.programEntry;
            const reduced = slot.respectReducedMotion && this.isReducedMotion;

            slot.currentSpeed += (slot.targetSpeed - slot.currentSpeed) * damp(7.5, dt);
            if (slot.continuous && !reduced) {
                slot.elapsedSec += dt * slot.currentSpeed;
            }

            if (slot.interactive) {
                slot.mouseActive += (slot.targetMouseActive - slot.mouseActive) * damp(7.0, dt);
                if (slot.mouseActive < 0.001 && slot.targetMouseActive === 0) {
                    slot.mouseActive = 0;
                }
                if (slot.targetMouseActive > 0.5) {
                    const prevX = slot.mouse[0];
                    const prevY = slot.mouse[1];
                    const alpha = damp(13.0, dt);
                    slot.mouse[0] += (slot.targetMouse[0] - slot.mouse[0]) * alpha;
                    slot.mouse[1] += (slot.targetMouse[1] - slot.mouse[1]) * alpha;
                    slot.mouseVel[0] = Math.max(-8, Math.min(8, (slot.mouse[0] - prevX) / dt));
                    slot.mouseVel[1] = Math.max(-8, Math.min(8, (slot.mouse[1] - prevY) / dt));
                } else {
                    slot.mouseVel[0] = 0;
                    slot.mouseVel[1] = 0;
                }
            }

            if (slot.trackScroll) {
                const prevS = slot.scroll;
                slot.scroll += (slot.targetScroll - slot.scroll) * damp(9.5, dt);
                slot.scrollVel = Math.max(-6, Math.min(6, (slot.scroll - prevS) / dt));
            }

            if (entry.program !== lastProgram) {
                gl.useProgram(entry.program);
                lastProgram = entry.program;
            }

            gl.viewport(slot.vx, slot.vy, slot.vw, slot.vh);
            gl.scissor(slot.cx, slot.cy, slot.cw, slot.ch);

            this.bindSlotUniforms(gl, entry, slot, dt);
            gl.drawArrays(gl.TRIANGLES, 0, 3);

            slot.dirty = false;
            drawn++;
        });

        gl.bindVertexArray(null);
        gl.disable(gl.SCISSOR_TEST);

        this.canvasHasPixels = drawn > 0;
        this.lastVisibleSlots = visibleCount;
        this.lastCulledSlots = culledCount;
        this.lastDrawCalls = drawn;
        this.totalDrawCalls += drawn;

        // Sleep immediately once all visible slots are static/settled and no rect/frame invalidation is pending
        if (!needsNextTick && !this.rectsDirty && !this.frameDirty && !this.viewportDirty) {
            this.sleepTicker();
        }
    };

    private bindSlotUniforms(
        gl: WebGL2RenderingContext,
        entry: ReturnType<typeof ShaderCache.getOrCreateProgram>,
        slot: InternalSlot,
        dt: number
    ): void {
        const tLoc = ShaderCache.getUniformLocation(gl, entry, 'uTime');
        if (tLoc) gl.uniform1f(tLoc, slot.elapsedSec);

        const dLoc = ShaderCache.getUniformLocation(gl, entry, 'uDelta');
        if (dLoc) gl.uniform1f(dLoc, dt);

        const rLoc = ShaderCache.getUniformLocation(gl, entry, 'uResolution');
        if (rLoc) gl.uniform2f(rLoc, slot.vw, slot.vh);

        const crLoc = ShaderCache.getUniformLocation(gl, entry, 'uCanvasResolution');
        if (crLoc && this.canvas) gl.uniform2f(crLoc, this.canvas.width, this.canvas.height);

        const dprLoc = ShaderCache.getUniformLocation(gl, entry, 'uDpr');
        if (dprLoc) gl.uniform1f(dprLoc, this.currentDpr);

        const brLoc = ShaderCache.getUniformLocation(gl, entry, 'uBorderRadius');
        if (brLoc) gl.uniform1f(brLoc, slot.borderRadiusCss * this.currentDpr);

        const mLoc = ShaderCache.getUniformLocation(gl, entry, 'uMouse');
        if (mLoc) gl.uniform2f(mLoc, slot.mouse[0], slot.mouse[1]);

        const mvLoc = ShaderCache.getUniformLocation(gl, entry, 'uMouseVel');
        if (mvLoc) gl.uniform2f(mvLoc, slot.mouseVel[0], slot.mouseVel[1]);

        const mdLoc = ShaderCache.getUniformLocation(gl, entry, 'uMouseDown');
        if (mdLoc) gl.uniform1f(mdLoc, slot.mouseDown);

        const maLoc = ShaderCache.getUniformLocation(gl, entry, 'uMouseActive');
        if (maLoc) gl.uniform1f(maLoc, slot.mouseActive);

        const sLoc = ShaderCache.getUniformLocation(gl, entry, 'uScroll');
        if (sLoc) gl.uniform1f(sLoc, slot.scroll);

        const svLoc = ShaderCache.getUniformLocation(gl, entry, 'uScrollVel');
        if (svLoc) gl.uniform1f(svLoc, slot.scrollVel);

        slot.customUniforms.forEach((val, name) => {
            const loc = ShaderCache.getUniformLocation(gl, entry, name);
            if (!loc) return;
            if (name === 'uSpeed') {
                gl.uniform1f(loc, slot.currentSpeed);
            } else if (typeof val === 'number') {
                gl.uniform1f(loc, val);
            } else if (val.length === 2) {
                gl.uniform2f(loc, val[0], val[1]);
            } else if (val.length === 3) {
                gl.uniform3f(loc, val[0], val[1], val[2]);
            } else if (val.length === 4) {
                gl.uniform4f(loc, val[0], val[1], val[2], val[3]);
            }
        });
    }
}

interface GlobalSharedStageHost {
    __FLUXFX_SHARED_STAGE__?: SharedWebGLStage;
}

const stageHost = globalThis as unknown as GlobalSharedStageHost;

export const sharedWebGLStage: SharedWebGLStage =
    stageHost.__FLUXFX_SHARED_STAGE__ ??
    (stageHost.__FLUXFX_SHARED_STAGE__ = new SharedWebGLStage());

export function mountShader(
    target: Element | string,
    options: SharedSlotOptions
): SharedShaderSlot {
    const el = (
        typeof target === 'string'
            ? typeof document !== 'undefined'
                ? document.querySelector(target)
                : null
            : target
    ) as HTMLElement | null;
    if (!el) {
        throw new Error('[FluxFX] mountShader: target element not found.');
    }
    return sharedWebGLStage.mountSlot(el, options);
}

export const createSharedShader = mountShader;

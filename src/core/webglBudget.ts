import type { UniformValue } from './types';
import type { WebGLBridge } from './webglRegistry';

export interface WebGLRenderStats {
    activeRendering: number;
    fps: number;
    frameTimeMs: number;
}

export interface QuadBudgetProvider {
    getActiveContexts(): number;
    getSuspendedContexts(): number;
    getRenderStats(): WebGLRenderStats;
    evictOne(allowVisible: boolean): boolean;
    enforceBudget(): void;
    reclaimWaiting(): void;
    purgeRecycledContexts(): void;
    setUniformForElement(el: HTMLElement, name: string, value: UniformValue): boolean;
}

export interface StageBudgetProvider {
    getActiveContexts(): number;
    getRenderStats(): WebGLRenderStats;
    setUniformForElement(el: HTMLElement, name: string, value: UniformValue): boolean;
}

export interface ExternalWebGLContextLease {
    readonly id: number;
    readonly label: string;
    readonly createdAt: number;
    onEvict?: () => void;
}

interface UnifiedBudgetState {
    maxContexts: number;
    nextLeaseId: number;
    quadProvider: QuadBudgetProvider | null;
    stageProvider: StageBudgetProvider | null;
    externalLeases: Set<ExternalWebGLContextLease>;
    bridgeRegistered: boolean;
}

interface GlobalBudgetHost {
    __FLUXFX_WEBGL_BUDGET__?: UnifiedBudgetState;
    __FLUXFX_WEBGL_BRIDGE__?: WebGLBridge;
    __FLUXFX_PENDING_MAX_WEBGL__?: number;
}

function resolveDefaultMaxContexts(): number {
    if (typeof navigator === 'undefined') return 8;
    const ua = navigator.userAgent || '';
    const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|Edg|CriOS|FxiOS|OPR/i.test(ua);
    const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua);
    return isSafari || isMobile ? 6 : 8;
}

function getState(): UnifiedBudgetState {
    const host = globalThis as unknown as GlobalBudgetHost;
    if (!host.__FLUXFX_WEBGL_BUDGET__) {
        host.__FLUXFX_WEBGL_BUDGET__ = {
            maxContexts: resolveDefaultMaxContexts(),
            nextLeaseId: 1,
            quadProvider: null,
            stageProvider: null,
            externalLeases: new Set(),
            bridgeRegistered: false,
        };
    }
    const state = host.__FLUXFX_WEBGL_BUDGET__;
    if (!state.bridgeRegistered) {
        state.bridgeRegistered = true;
        const bridge: WebGLBridge = {
            getActiveContexts: () => getTotalActiveWebGLContexts(),
            getMaxActiveContexts: () => state.maxContexts,
            getSuspendedContexts: () => state.quadProvider?.getSuspendedContexts() ?? 0,
            setMaxActiveContexts: (limit: number) => setMaxWebGLContexts(limit),
            getRenderStats: () => getUnifiedRenderStats(),
            purgeRecycledContexts: () => state.quadProvider?.purgeRecycledContexts(),
            setUniformForElement: (el: HTMLElement, name: string, value: UniformValue) =>
                setUniformForAnyWebGLElement(el, name, value),
        };
        host.__FLUXFX_WEBGL_BRIDGE__ = bridge;
        if (typeof host.__FLUXFX_PENDING_MAX_WEBGL__ === 'number') {
            bridge.setMaxActiveContexts(host.__FLUXFX_PENDING_MAX_WEBGL__);
        }
    }
    return state;
}

export function getTotalActiveWebGLContexts(): number {
    const state = getState();
    const quadCount = state.quadProvider?.getActiveContexts() ?? 0;
    const stageCount = state.stageProvider?.getActiveContexts() ?? 0;
    return quadCount + stageCount + state.externalLeases.size;
}

export function getMaxWebGLContexts(): number {
    return getState().maxContexts;
}

function evictExternalLease(): boolean {
    const state = getState();
    let victim: ExternalWebGLContextLease | null = null;
    state.externalLeases.forEach((lease) => {
        if (!lease.onEvict) return;
        if (!victim || lease.createdAt < victim.createdAt) {
            victim = lease;
        }
    });
    if (!victim) return false;
    const chosen = victim as ExternalWebGLContextLease;
    state.externalLeases.delete(chosen);
    try {
        chosen.onEvict?.();
    } catch (err) {
        console.error(`[FluxFX] Failed to evict external WebGL context (${chosen.label}):`, err);
    }
    return true;
}

function enforceUnifiedBudget(): void {
    const state = getState();
    state.quadProvider?.enforceBudget();
    let guard = state.externalLeases.size + 4;
    while (getTotalActiveWebGLContexts() > state.maxContexts && guard-- > 0) {
        if (!evictExternalLease()) break;
    }
}

export function setMaxWebGLContexts(limit: number): void {
    const state = getState();
    const next = Math.max(1, Math.floor(limit));
    if (next === state.maxContexts) return;
    state.maxContexts = next;
    enforceUnifiedBudget();
    state.quadProvider?.reclaimWaiting();
}

export function registerQuadBudgetProvider(provider: QuadBudgetProvider): void {
    const state = getState();
    state.quadProvider = provider;
}

export function registerStageBudgetProvider(provider: StageBudgetProvider): void {
    const state = getState();
    state.stageProvider = provider;
}

export function shouldUseSharedStageFallback(): boolean {
    const state = getState();
    return getTotalActiveWebGLContexts() >= Math.max(0, state.maxContexts - 1);
}

export function reserveSharedStageContext(): boolean {
    const state = getState();
    if (getTotalActiveWebGLContexts() < state.maxContexts) return true;
    let guard = 32;
    while (getTotalActiveWebGLContexts() >= state.maxContexts && guard-- > 0) {
        if (state.quadProvider?.evictOne(true)) continue;
        if (evictExternalLease()) continue;
        break;
    }
    return getTotalActiveWebGLContexts() < state.maxContexts;
}

export function acquireExternalWebGLContext(
    label: string,
    onEvict?: () => void
): ExternalWebGLContextLease | null {
    const state = getState();
    if (getTotalActiveWebGLContexts() >= state.maxContexts) {
        // Only evict hidden/paused quads for an external hybrid effect; never displace active visible stages.
        state.quadProvider?.evictOne(false);
    }
    if (getTotalActiveWebGLContexts() >= state.maxContexts) {
        return null;
    }
    const lease: ExternalWebGLContextLease = {
        id: state.nextLeaseId++,
        label,
        createdAt: typeof performance !== 'undefined' ? performance.now() : Date.now(),
        onEvict,
    };
    state.externalLeases.add(lease);
    return lease;
}

export function releaseExternalWebGLContext(lease: ExternalWebGLContextLease | null | undefined): void {
    if (!lease) return;
    const state = getState();
    if (!state.externalLeases.delete(lease)) return;
    state.quadProvider?.reclaimWaiting();
}

export function notifyWebGLBudgetFreed(): void {
    const state = getState();
    state.quadProvider?.reclaimWaiting();
}

function getUnifiedRenderStats(): WebGLRenderStats {
    const state = getState();
    const q = state.quadProvider?.getRenderStats() ?? { activeRendering: 0, fps: 0, frameTimeMs: 0 };
    const s = state.stageProvider?.getRenderStats() ?? { activeRendering: 0, fps: 0, frameTimeMs: 0 };
    const activeRendering = q.activeRendering + s.activeRendering;
    if (s.fps > q.fps) {
        return { activeRendering, fps: s.fps, frameTimeMs: s.frameTimeMs };
    }
    return { activeRendering, fps: q.fps, frameTimeMs: q.frameTimeMs };
}

function setUniformForAnyWebGLElement(
    el: HTMLElement,
    name: string,
    value: UniformValue
): boolean {
    const state = getState();
    const matchedQuad = state.quadProvider?.setUniformForElement(el, name, value) ?? false;
    const matchedStage = state.stageProvider?.setUniformForElement(el, name, value) ?? false;
    return matchedQuad || matchedStage;
}

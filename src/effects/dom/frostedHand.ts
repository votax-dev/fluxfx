import type { FXOptions, FXPlugin, FrostedHandBlendMode } from '../../core/types';

const INTERACTIVE_SELECTOR =
    'a, button, input, textarea, select, option, label, summary, [contenteditable="true"], [role="button"], [role="link"], [data-fx-no-grab]';

const FIXED_DT = 1 / 120;
const MAX_FRAME_DT = 0.05;

function clamp(v: number, min: number, max: number): number {
    return v < min ? min : v > max ? max : v;
}

function lerp(a: number, b: number, t: number): number {
    return a + (b - a) * t;
}

function normalizeBlendMode(raw: unknown): FrostedHandBlendMode {
    if (raw === 'normal' || raw === 'multiply' || raw === 'exclusion' || raw === 'difference') {
        return raw;
    }
    return 'difference';
}

function isDifferenceBlend(mode: FrostedHandBlendMode): boolean {
    return mode === 'difference' || mode === 'exclusion';
}

let uniqueSvgCounter = 0;

/**
 * Builds a sculptural, anatomically proportioned open-hand silhouette SVG
 * reaching upward behind frosted glass. Uses a smooth forearm-to-mist vertical
 * alpha gradient so the wrist recedes organically into the glass depth.
 */
function buildHandSvgMarkup(fillColor: string, uid: string): string {
    const gradId = `fx-fh-wrist-${uid}`;
    const padGradId = `fx-fh-pad-${uid}`;

    return `<svg viewBox="0 0 260 320" width="100%" height="100%" aria-hidden="true" focusable="false" style="display:block;width:100%;height:100%;overflow:visible;">
  <defs>
    <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${fillColor}" stop-opacity="1" />
      <stop offset="68%" stop-color="${fillColor}" stop-opacity="0.98" />
      <stop offset="86%" stop-color="${fillColor}" stop-opacity="0.62" />
      <stop offset="100%" stop-color="${fillColor}" stop-opacity="0" />
    </linearGradient>
    <radialGradient id="${padGradId}" cx="50%" cy="46%" r="52%">
      <stop offset="0%" stop-color="${fillColor}" stop-opacity="0.34" />
      <stop offset="100%" stop-color="${fillColor}" stop-opacity="0" />
    </radialGradient>
  </defs>
  <path class="fx-fh-svg-main" fill="url(#${gradId})" d="
    M 101 318
    C 99 294, 96 271, 88 250
    C 81 232, 68 214, 53 196
    C 41 182, 26 167, 21 155
    C 17 146, 21 136, 30 134
    C 39 132, 48 139, 57 150
    C 66 160, 74 169, 80 172
    C 83 173, 86 170, 86 165
    C 85 151, 81 134, 75 113
    C 69 91, 61 68, 59 54
    C 57 42, 64 34, 73 34
    C 83 34, 90 42, 94 56
    C 99 75, 105 103, 108 119
    C 109 124, 114 124, 114 118
    C 115 96, 113 62, 114 38
    C 115 24, 122 16, 131 16
    C 141 16, 148 24, 148 39
    C 149 63, 148 97, 148 118
    C 148 124, 153 124, 155 119
    C 159 101, 166 71, 171 51
    C 175 37, 182 30, 191 32
    C 200 34, 205 43, 202 57
    C 198 78, 189 108, 184 128
    C 183 133, 187 135, 190 131
    C 198 119, 209 101, 219 88
    C 226 78, 235 76, 241 81
    C 248 87, 248 97, 240 110
    C 230 128, 216 151, 208 171
    C 201 190, 198 210, 190 232
    C 183 252, 174 274, 171 318
    Z
  " />
  <g class="fx-fh-svg-pads" opacity="0.22">
    <ellipse cx="32" cy="147" rx="9" ry="12" transform="rotate(-34 32 147)" fill="url(#${padGradId})" />
    <ellipse cx="73" cy="49" rx="10" ry="15" transform="rotate(-11 73 49)" fill="url(#${padGradId})" />
    <ellipse cx="131" cy="31" rx="11" ry="16" fill="url(#${padGradId})" />
    <ellipse cx="187" cy="46" rx="10" ry="15" transform="rotate(10 187 46)" fill="url(#${padGradId})" />
    <ellipse cx="232" cy="94" rx="9" ry="13" transform="rotate(28 232 94)" fill="url(#${padGradId})" />
    <ellipse cx="140" cy="186" rx="44" ry="38" fill="url(#${padGradId})" />
  </g>
</svg>`;
}

function buildNoiseDataUri(): string {
    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">` +
        `<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.82" numOctaves="2" stitchTiles="stitch"/></filter>` +
        `<rect width="128" height="128" filter="url(#n)" opacity="0.55"/>` +
        `</svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

const FROSTED_NOISE_BG = buildNoiseDataUri();

function isPageContainer(el: HTMLElement): boolean {
    if (typeof document === 'undefined') return false;
    return el === document.body || el === document.documentElement;
}

function isScrollableElement(el: HTMLElement): boolean {
    if (typeof window === 'undefined') return false;
    if (isPageContainer(el)) return true;
    const cs = window.getComputedStyle(el);
    const overflowY = cs.overflowY;
    const allowsScroll = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
    return allowsScroll && el.scrollHeight > el.clientHeight + 2;
}

function isInteractiveTarget(target: EventTarget | null, root: HTMLElement): boolean {
    if (!(target instanceof Element)) return false;
    const hit = target.closest(INTERACTIVE_SELECTOR);
    if (!hit) return false;
    return hit !== root && root.contains(hit);
}

export const frostedHandEffect: FXPlugin = {
    name: 'frosted-hand',
    mount(el, options) {
        const uid = String(++uniqueSvgCounter);
        const pageMode = isPageContainer(el);

        let size = typeof options.size === 'number' && options.size > 20 ? options.size : 220;
        let idleBlur = typeof options.idleBlur === 'number' ? Math.max(0, options.idleBlur) : 16;
        let pressBlur = typeof options.pressBlur === 'number' ? Math.max(0, options.pressBlur) : 1.5;
        let idleOpacity = typeof options.idleOpacity === 'number' ? clamp(options.idleOpacity, 0, 1) : 0.45;
        let pressOpacity = typeof options.pressOpacity === 'number' ? clamp(options.pressOpacity, 0, 1) : 0.95;
        let stiffness = typeof options.stiffness === 'number' && options.stiffness > 1 ? options.stiffness : 140;
        let damping = typeof options.damping === 'number' && options.damping > 0.5 ? options.damping : 18;
        let maxTilt = typeof options.tilt === 'number' ? clamp(options.tilt, 0, 45) : 18;
        let blendMode: FrostedHandBlendMode = normalizeBlendMode(options.blendMode);
        let grabScroll = options.grabScroll !== false;
        let frostedOverlay = options.frostedOverlay !== false;
        let hideCursor = options.hideCursor === true;
        let silhouetteSrc = typeof options.silhouetteSrc === 'string' ? options.silhouetteSrc.trim() : '';
        let invertSilhouette = options.invertSilhouette !== false;
        let handColor =
            typeof options.handColor === 'string' && options.handColor.trim()
                ? options.handColor.trim()
                : '#090b0f';
        let showWhenIdle = options.showWhenIdle !== false;
        const respectReducedMotion = options.respectReducedMotion ?? true;

        const reducedMotionQuery =
            typeof window !== 'undefined' && typeof window.matchMedia === 'function'
                ? window.matchMedia('(prefers-reduced-motion: reduce)')
                : null;
        let isReducedMotion = respectReducedMotion && (reducedMotionQuery?.matches ?? false);

        // Preserve original inline styles for clean destroy()
        const origPosition = el.style.position;
        const origCursor = el.style.cursor;
        const origUserSelect = el.style.userSelect;
        const computedPos = typeof window !== 'undefined' ? window.getComputedStyle(el).position : '';
        if (!pageMode && (!computedPos || computedPos === 'static')) {
            el.style.position = 'relative';
        }

        // Optional lightweight frosted glass sheen layer (separate from difference-blended hand!)
        const sheenEl = document.createElement('div');
        sheenEl.className = 'fx-frosted-hand-sheen';
        sheenEl.setAttribute('aria-hidden', 'true');
        sheenEl.style.cssText = [
            pageMode ? 'position:fixed;inset:0;z-index:9989;' : 'position:absolute;top:0;left:0;width:100%;height:100%;z-index:29;',
            'pointer-events:none;',
            'overflow:hidden;',
            'border-radius:inherit;',
            `background-image:linear-gradient(135deg,rgba(255,255,255,0.22) 0%,rgba(255,255,255,0.03) 42%,rgba(255,255,255,0.14) 100%),${FROSTED_NOISE_BG};`,
            'background-size:100% 100%, 128px 128px;',
            'opacity:0.42;',
            'mix-blend-mode:soft-light;',
        ].join('');

        // Blending stage (mix-blend-mode lives on the stacking-context root so it blends against container bg + text)
        const stageEl = document.createElement('div');
        stageEl.className = 'fx-frosted-hand-stage';
        stageEl.setAttribute('aria-hidden', 'true');
        stageEl.style.cssText = [
            pageMode ? 'position:fixed;inset:0;z-index:9990;' : 'position:absolute;top:0;left:0;width:100%;height:100%;z-index:30;',
            'pointer-events:none;',
            'overflow:hidden;',
            'border-radius:inherit;',
            'opacity:0;',
            'transition:opacity 280ms ease-out;',
            `mix-blend-mode:${blendMode};`,
        ].join('');

        // Hand sprite container transformed via 120Hz spring physics
        const handEl = document.createElement('div');
        handEl.className = 'fx-frosted-hand-actor';
        handEl.style.cssText = [
            'position:absolute;',
            'top:0;left:0;',
            `width:${size}px;`,
            `height:${Math.round(size * (320 / 260))}px;`,
            'transform-origin:50% 56%;',
            'will-change:transform,filter,opacity;',
            'pointer-events:none;',
            'user-select:none;',
        ].join('');

        const renderHandGraphic = () => {
            const w = size;
            const h = Math.round(size * (320 / 260));
            handEl.style.width = `${w}px`;
            handEl.style.height = `${h}px`;

            if (silhouetteSrc) {
                let img = handEl.querySelector<HTMLImageElement>('img.fx-fh-custom');
                if (!img) {
                    handEl.innerHTML = '';
                    img = document.createElement('img');
                    img.className = 'fx-fh-custom';
                    img.alt = '';
                    img.decoding = 'async';
                    img.draggable = false;
                    img.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain;pointer-events:none;user-select:none;';
                    handEl.appendChild(img);
                }
                if (img.getAttribute('src') !== silhouetteSrc) {
                    img.src = silhouetteSrc;
                }
                const shouldInvert = isDifferenceBlend(blendMode) && invertSilhouette;
                img.style.filter = shouldInvert ? 'brightness(0) invert(1)' : '';
            } else {
                const fill = isDifferenceBlend(blendMode) ? '#ffffff' : handColor;
                handEl.innerHTML = buildHandSvgMarkup(fill, uid);
            }
        };

        renderHandGraphic();
        stageEl.appendChild(handEl);

        if (frostedOverlay) {
            el.appendChild(sheenEl);
        }
        el.appendChild(stageEl);

        // Reveal progressively on next frame so initial SSR paint is never delayed
        let mountRevealRaf = 0;
        if (typeof requestAnimationFrame === 'function') {
            mountRevealRaf = requestAnimationFrame(() => {
                mountRevealRaf = 0;
                stageEl.style.opacity = '1';
                el.setAttribute('data-fx-ready', 'true');
            });
        } else {
            stageEl.style.opacity = '1';
            el.setAttribute('data-fx-ready', 'true');
        }

        // Layout metrics & scrollport sync
        let boxWidth = 320;
        let boxHeight = 320;
        let boxLeft = 0;
        let boxTop = 0;
        let rectDirty = true;

        const measureBox = () => {
            if (pageMode) {
                boxWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
                boxHeight = window.innerHeight || document.documentElement.clientHeight || 768;
                boxLeft = 0;
                boxTop = 0;
            } else {
                const r = el.getBoundingClientRect();
                boxLeft = r.left;
                boxTop = r.top;
                boxWidth = el.clientWidth || r.width || 320;
                boxHeight = el.clientHeight || r.height || 320;
            }
            rectDirty = false;
        };

        const syncScrollLayerOffset = () => {
            if (pageMode) return;
            const sl = el.scrollLeft;
            const st = el.scrollTop;
            const t = sl === 0 && st === 0 ? '' : `translate3d(${sl}px, ${st}px, 0)`;
            stageEl.style.transform = t;
            if (sheenEl.parentNode) {
                sheenEl.style.transform = t;
            }
        };

        measureBox();
        syncScrollLayerOffset();

        // Physics state (in local viewport coordinates relative to visible stage box)
        const restX = () => boxWidth * 0.56;
        const restY = () => boxHeight * 0.54;

        let curX = restX();
        let curY = restY();
        let targetX = curX;
        let targetY = curY;
        let vx = 0;
        let vy = 0;

        let curTilt = 0;
        let press = 0;
        let pressVel = 0;
        let targetPress = 0;

        let presence = showWhenIdle ? 1 : 0;
        let targetPresence = showWhenIdle ? 1 : 0;
        let pointerInside = false;

        // Grab-to-scroll state
        let isPressed = false;
        let isGrabbing = false;
        let activePointerId: number | null = null;
        let grabStartY = 0;
        let lastDragY = 0;
        let lastDragTime = 0;
        let dragMoved = false;
        let scrollVel = 0; // px / sec

        let accumulator = 0;
        let isDirty = true;
        let isPaused = false;
        let wake: (() => void) | null = null;

        const applyCursorStyle = () => {
            if (hideCursor) {
                el.style.cursor = 'none';
            } else if (grabScroll && isScrollableElement(el)) {
                el.style.cursor = isGrabbing ? 'grabbing' : 'grab';
            } else {
                el.style.cursor = origCursor;
            }
        };

        applyCursorStyle();

        const scrollTargetBy = (deltaY: number): boolean => {
            if (Math.abs(deltaY) < 0.01) return false;
            if (pageMode) {
                const scroller = document.scrollingElement || document.documentElement;
                const prev = scroller.scrollTop;
                const max = Math.max(0, scroller.scrollHeight - window.innerHeight);
                const next = clamp(prev + deltaY, 0, max);
                if (Math.abs(next - prev) < 0.05) return false;
                scroller.scrollTop = next;
                return true;
            }
            if (!isScrollableElement(el)) return false;
            const prev = el.scrollTop;
            const max = Math.max(0, el.scrollHeight - el.clientHeight);
            const next = clamp(prev + deltaY, 0, max);
            if (Math.abs(next - prev) < 0.05) return false;
            el.scrollTop = next;
            syncScrollLayerOffset();
            return true;
        };

        const renderHandFrame = () => {
            const w = size;
            const h = size * (320 / 260);
            // Anchor palm center (~50% X, ~56% Y of hand SVG) directly onto cursor spring position
            const tx = curX - w * 0.5;
            const ty = curY - h * 0.56;

            const blurPx = isReducedMotion
                ? lerp(idleBlur * 0.65, pressBlur, press)
                : lerp(idleBlur, pressBlur, press);
            const rawOpacity = lerp(idleOpacity, pressOpacity, press) * presence;
            const baseScale = lerp(0.92, 1.06, press);
            const squashX = isReducedMotion ? baseScale : baseScale * (1 + press * 0.032);
            const squashY = isReducedMotion ? baseScale : baseScale * (1 - press * 0.014);
            const rot = isReducedMotion ? 0 : curTilt;

            handEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) rotate(${rot.toFixed(2)}deg) scale(${squashX.toFixed(4)}, ${squashY.toFixed(4)})`;
            handEl.style.filter = blurPx > 0.08 ? `blur(${blurPx.toFixed(2)}px)` : 'none';
            handEl.style.opacity = clamp(rawOpacity, 0, 1).toFixed(4);

            // Subtly emphasize fingertip & palm pad contact density when pressed against glass
            const pads = handEl.querySelector<SVGGElement>('.fx-fh-svg-pads');
            if (pads) {
                pads.setAttribute('opacity', (0.14 + press * 0.42).toFixed(3));
            }
        };

        // Initial paint at resting glass position
        renderHandFrame();

        const wakeLoop = () => {
            isDirty = true;
            if (!isPaused) wake?.();
        };

        const updatePointerTarget = (clientX: number, clientY: number) => {
            if (rectDirty) measureBox();
            targetX = clamp(clientX - boxLeft, -size * 0.35, boxWidth + size * 0.35);
            targetY = clamp(clientY - boxTop, -size * 0.35, boxHeight + size * 0.35);
            if (isReducedMotion) {
                curX = targetX;
                curY = targetY;
                vx = 0;
                vy = 0;
            }
        };

        const onPointerEnter = (e: PointerEvent) => {
            rectDirty = true;
            measureBox();
            pointerInside = true;
            targetPresence = 1;
            updatePointerTarget(e.clientX, e.clientY);
            applyCursorStyle();
            wakeLoop();
        };

        const onPointerMove = (e: PointerEvent) => {
            if (isPaused) return;
            pointerInside = true;
            targetPresence = 1;
            updatePointerTarget(e.clientX, e.clientY);

            if (isGrabbing && activePointerId === e.pointerId) {
                const now = performance.now();
                const dy = e.clientY - lastDragY;
                const dtMs = Math.max(4, now - lastDragTime);

                if (!dragMoved && Math.abs(e.clientY - grabStartY) > 3) {
                    dragMoved = true;
                    el.style.userSelect = 'none';
                }

                if (dragMoved && Math.abs(dy) > 0) {
                    scrollTargetBy(-dy);
                    const instantVel = (-dy / dtMs) * 1000;
                    scrollVel = isReducedMotion ? 0 : scrollVel * 0.55 + instantVel * 0.45;
                }
                lastDragY = e.clientY;
                lastDragTime = now;
            }

            wakeLoop();
        };

        const onPointerDown = (e: PointerEvent) => {
            if (isPaused) return;
            if (e.pointerType === 'mouse' && e.button !== 0) return;

            rectDirty = true;
            measureBox();
            pointerInside = true;
            targetPresence = 1;
            updatePointerTarget(e.clientX, e.clientY);

            isPressed = true;
            targetPress = 1;
            scrollVel = 0; // cancel existing coasting immediately on contact

            const canGrab = grabScroll && isScrollableElement(el) && !isInteractiveTarget(e.target, el);
            if (canGrab) {
                isGrabbing = true;
                activePointerId = e.pointerId;
                grabStartY = e.clientY;
                lastDragY = e.clientY;
                lastDragTime = performance.now();
                dragMoved = false;
                if (typeof el.setPointerCapture === 'function') {
                    try {
                        el.setPointerCapture(e.pointerId);
                    } catch {
                        // ignore synthetic pointer events
                    }
                }
            }

            applyCursorStyle();
            wakeLoop();
        };

        const releasePointer = (e?: PointerEvent) => {
            if (!isPressed && !isGrabbing) return;
            if (e && activePointerId !== null && e.pointerId !== activePointerId) return;

            isPressed = false;
            targetPress = 0;

            if (isGrabbing && activePointerId !== null) {
                if (typeof el.releasePointerCapture === 'function') {
                    try {
                        el.releasePointerCapture(activePointerId);
                    } catch {
                        // ignore
                    }
                }
            }

            // If pointer stopped moving for > 90ms before release, kill residual momentum
            if (performance.now() - lastDragTime > 90) {
                scrollVel = 0;
            }

            isGrabbing = false;
            activePointerId = null;
            dragMoved = false;
            el.style.userSelect = origUserSelect;
            applyCursorStyle();
            wakeLoop();
        };

        const onPointerLeave = () => {
            pointerInside = false;
            if (!isGrabbing) {
                isPressed = false;
                targetPress = 0;
                if (showWhenIdle) {
                    targetPresence = 0.85;
                    targetX = restX();
                    targetY = restY();
                } else {
                    targetPresence = 0;
                }
                wakeLoop();
            }
        };

        const onScroll = () => {
            if (!pageMode) {
                syncScrollLayerOffset();
            } else {
                rectDirty = true;
            }
        };

        const onWheel = () => {
            // Native wheel takes priority over grab momentum immediately
            if (Math.abs(scrollVel) > 0.1) {
                scrollVel = 0;
            }
        };

        const onWindowResize = () => {
            rectDirty = true;
            measureBox();
            syncScrollLayerOffset();
            applyCursorStyle();
            if (!pointerInside && showWhenIdle) {
                targetX = restX();
                targetY = restY();
                wakeLoop();
            }
        };

        const handleReducedMotionChange = (e: MediaQueryListEvent) => {
            const next = respectReducedMotion && e.matches;
            if (isReducedMotion === next) return;
            isReducedMotion = next;
            if (isReducedMotion) {
                curX = targetX;
                curY = targetY;
                vx = 0;
                vy = 0;
                curTilt = 0;
                scrollVel = 0;
            }
            renderHandFrame();
            wakeLoop();
        };

        let resizeObserver: ResizeObserver | null = null;
        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(onWindowResize);
            resizeObserver.observe(el);
        }

        if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === 'function') {
            reducedMotionQuery.addEventListener('change', handleReducedMotionChange);
        }

        const pointerHost: EventTarget = pageMode ? window : el;
        pointerHost.addEventListener('pointerenter', onPointerEnter as EventListener, { passive: true });
        pointerHost.addEventListener('pointermove', onPointerMove as EventListener, { passive: true });
        pointerHost.addEventListener('pointerdown', onPointerDown as EventListener, { passive: true });
        window.addEventListener('pointerup', releasePointer, { passive: true });
        window.addEventListener('pointercancel', releasePointer, { passive: true });
        if (!pageMode) {
            el.addEventListener('pointerleave', onPointerLeave, { passive: true });
            el.addEventListener('scroll', onScroll, { passive: true });
        } else {
            document.addEventListener('pointerleave', onPointerLeave, { passive: true });
            window.addEventListener('scroll', onScroll, { passive: true });
        }
        el.addEventListener('wheel', onWheel, { passive: true });
        window.addEventListener('resize', onWindowResize, { passive: true });

        return {
            update(_time, delta) {
                if (!isDirty || isPaused) return;

                const frameDt = clamp(Number.isFinite(delta) ? delta : 0.016, 0.001, MAX_FRAME_DT);

                if (isReducedMotion) {
                    curX = targetX;
                    curY = targetY;
                    vx = 0;
                    vy = 0;
                    curTilt = 0;
                    press = targetPress;
                    pressVel = 0;
                    presence = targetPresence;
                    scrollVel = 0;
                    renderHandFrame();
                    isDirty = false;
                    return;
                }

                // Fixed-timestep 120Hz spring integration for deterministic silky physics on 60/120/240Hz
                accumulator += frameDt;
                let steps = 0;
                while (accumulator >= FIXED_DT && steps < 8) {
                    const dt = FIXED_DT;

                    // 1. Hand cursor spring-damper
                    const ax = stiffness * (targetX - curX) - damping * vx;
                    const ay = stiffness * (targetY - curY) - damping * vy;
                    vx += ax * dt;
                    vy += ay * dt;
                    curX += vx * dt;
                    curY += vy * dt;

                    // 2. Velocity-coupled wrist lean (smooth critically damped follow)
                    const desiredTilt = clamp(vx * 0.016, -maxTilt, maxTilt);
                    curTilt += (desiredTilt - curTilt) * (1 - Math.exp(-14 * dt));

                    // 3. Continuous press-to-glass depth spring (0 = mist, 1 = flat on glass)
                    const pressAccel = 260 * (targetPress - press) - 24 * pressVel;
                    pressVel += pressAccel * dt;
                    press = clamp(press + pressVel * dt, 0, 1);

                    // 4. Presence fade
                    presence += (targetPresence - presence) * (1 - Math.exp(-10 * dt));

                    accumulator -= FIXED_DT;
                    steps++;
                }

                // 5. Inertial grab-to-scroll momentum decay after release
                if (!isGrabbing && Math.abs(scrollVel) > 6) {
                    const moved = scrollTargetBy(scrollVel * frameDt);
                    if (!moved) {
                        scrollVel = 0;
                    } else {
                        scrollVel *= Math.exp(-5.5 * frameDt);
                        if (Math.abs(scrollVel) <= 6) {
                            scrollVel = 0;
                        }
                    }
                }

                renderHandFrame();

                // Auto-sleep check: zero idle CPU once springs & scroll momentum settle
                const posSettled =
                    Math.abs(targetX - curX) < 0.05 &&
                    Math.abs(targetY - curY) < 0.05 &&
                    Math.abs(vx) < 0.08 &&
                    Math.abs(vy) < 0.08;
                const tiltSettled = Math.abs(curTilt) < 0.03;
                const pressSettled =
                    Math.abs(targetPress - press) < 0.001 && Math.abs(pressVel) < 0.001;
                const presenceSettled = Math.abs(targetPresence - presence) < 0.001;
                const scrollSettled = !isGrabbing && Math.abs(scrollVel) <= 6;

                if (posSettled && tiltSettled && pressSettled && presenceSettled && scrollSettled) {
                    curX = targetX;
                    curY = targetY;
                    vx = 0;
                    vy = 0;
                    curTilt = 0;
                    press = targetPress;
                    pressVel = 0;
                    presence = targetPresence;
                    scrollVel = 0;
                    renderHandFrame();
                    isDirty = false;
                }
            },

            setOptions(next: FXOptions) {
                let graphicDirty = false;
                if (typeof next.size === 'number' && next.size > 20 && next.size !== size) {
                    size = next.size;
                    graphicDirty = true;
                }
                if (typeof next.idleBlur === 'number') idleBlur = Math.max(0, next.idleBlur);
                if (typeof next.pressBlur === 'number') pressBlur = Math.max(0, next.pressBlur);
                if (typeof next.idleOpacity === 'number') idleOpacity = clamp(next.idleOpacity, 0, 1);
                if (typeof next.pressOpacity === 'number') pressOpacity = clamp(next.pressOpacity, 0, 1);
                if (typeof next.stiffness === 'number' && next.stiffness > 1) stiffness = next.stiffness;
                if (typeof next.damping === 'number' && next.damping > 0.5) damping = next.damping;
                if (typeof next.tilt === 'number') maxTilt = clamp(next.tilt, 0, 45);
                if (next.blendMode !== undefined) {
                    const nb = normalizeBlendMode(next.blendMode);
                    if (nb !== blendMode) {
                        blendMode = nb;
                        stageEl.style.mixBlendMode = blendMode;
                        graphicDirty = true;
                    }
                }
                if (typeof next.grabScroll === 'boolean') {
                    grabScroll = next.grabScroll;
                    if (!grabScroll) {
                        isGrabbing = false;
                        scrollVel = 0;
                    }
                    applyCursorStyle();
                }
                if (typeof next.hideCursor === 'boolean') {
                    hideCursor = next.hideCursor;
                    applyCursorStyle();
                }
                if (typeof next.frostedOverlay === 'boolean' && next.frostedOverlay !== frostedOverlay) {
                    frostedOverlay = next.frostedOverlay;
                    if (frostedOverlay && !sheenEl.parentNode) {
                        el.insertBefore(sheenEl, stageEl);
                        syncScrollLayerOffset();
                    } else if (!frostedOverlay && sheenEl.parentNode) {
                        sheenEl.remove();
                    }
                }
                if (typeof next.silhouetteSrc === 'string') {
                    const clean = next.silhouetteSrc.trim();
                    if (clean !== silhouetteSrc) {
                        silhouetteSrc = clean;
                        graphicDirty = true;
                    }
                }
                if (typeof next.invertSilhouette === 'boolean' && next.invertSilhouette !== invertSilhouette) {
                    invertSilhouette = next.invertSilhouette;
                    graphicDirty = true;
                }
                if (typeof next.handColor === 'string' && next.handColor.trim() && next.handColor.trim() !== handColor) {
                    handColor = next.handColor.trim();
                    graphicDirty = true;
                }
                if (typeof next.showWhenIdle === 'boolean') {
                    showWhenIdle = next.showWhenIdle;
                    if (!pointerInside) {
                        targetPresence = showWhenIdle ? 1 : 0;
                    }
                }
                if (graphicDirty) {
                    renderHandGraphic();
                }
                renderHandFrame();
                wakeLoop();
            },

            resize() {
                onWindowResize();
            },

            isIdle() {
                return !isDirty || isPaused;
            },

            onWake(cb) {
                wake = cb;
            },

            pause() {
                isPaused = true;
                if (isGrabbing) releasePointer();
            },

            resume() {
                isPaused = false;
                rectDirty = true;
                measureBox();
                syncScrollLayerOffset();
                if (isDirty) wake?.();
            },

            destroy() {
                if (mountRevealRaf) {
                    cancelAnimationFrame(mountRevealRaf);
                    mountRevealRaf = 0;
                }
                releasePointer();
                wake = null;
                isDirty = false;
                resizeObserver?.disconnect();
                resizeObserver = null;
                if (reducedMotionQuery && typeof reducedMotionQuery.removeEventListener === 'function') {
                    reducedMotionQuery.removeEventListener('change', handleReducedMotionChange);
                }
                pointerHost.removeEventListener('pointerenter', onPointerEnter as EventListener);
                pointerHost.removeEventListener('pointermove', onPointerMove as EventListener);
                pointerHost.removeEventListener('pointerdown', onPointerDown as EventListener);
                window.removeEventListener('pointerup', releasePointer);
                window.removeEventListener('pointercancel', releasePointer);
                if (!pageMode) {
                    el.removeEventListener('pointerleave', onPointerLeave);
                    el.removeEventListener('scroll', onScroll);
                } else {
                    document.removeEventListener('pointerleave', onPointerLeave);
                    window.removeEventListener('scroll', onScroll);
                }
                el.removeEventListener('wheel', onWheel);
                window.removeEventListener('resize', onWindowResize);
                stageEl.remove();
                sheenEl.remove();
                el.removeAttribute('data-fx-ready');
                if (!pageMode) {
                    el.style.position = origPosition;
                }
                el.style.cursor = origCursor;
                el.style.userSelect = origUserSelect;
            },
        };
    },
};

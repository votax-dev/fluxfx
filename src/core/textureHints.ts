export interface DiscoveredTextureHints {
    primarySrc: string;
    revealSrc: string;
    fallbackImgs: HTMLImageElement[];
    revealImgs: HTMLImageElement[];
    primaryVideo: HTMLVideoElement | null;
    revealVideo: HTMLVideoElement | null;
}

/**
 * Parses a single CSS `url("...")` token from an inline or computed `background-image`
 * or `--fx-base-src` / `--fx-reveal-src` custom property.
 */
export function extractCssUrlHint(raw: string | null | undefined): string {
    if (!raw) return '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'none') return '';
    const match = trimmed.match(/url\(\s*(['"]?)(.*?)\1\s*\)/i);
    if (match && match[2]) return match[2].trim();
    const unquoted = trimmed.replace(/^['"]|['"]$/g, '').trim();
    return /^(https?:\/\/|\/|\.\/|\.\.\/|data:image\/)/i.test(unquoted) ? unquoted : '';
}

/**
 * Discovers pre-rendered native fallback `<img>` / `<video>` elements and CSS background hints
 * inside a FluxFX WebGL container so plugins adopt SSR markup without hiding LCP content.
 */
export function discoverElementTextureHints(el: HTMLElement): DiscoveredTextureHints {
    const fallbackImgs: HTMLImageElement[] = [];
    const revealImgs: HTMLImageElement[] = [];

    const explicitPrimary = el.querySelector<HTMLImageElement>(
        ':scope > img[data-fx-lcp-fallback], :scope > img[data-fx-poster], :scope > img[data-fx-base], :scope > img[data-fx-top]'
    );
    const explicitReveal = el.querySelector<HTMLImageElement>(
        ':scope > img[data-fx-reveal], :scope > img[data-fx-bottom]'
    );

    const directImgs = Array.from(el.querySelectorAll<HTMLImageElement>(':scope > img')).filter(
        (img) =>
            !img.classList.contains('fxp-intrinsic-sizer') &&
            !img.classList.contains('fxp-br-fallback-reveal') &&
            !img.classList.contains('fxp-fr-fallback-reveal')
    );

    const primaryImg = explicitPrimary || directImgs[0] || null;
    const revealImg =
        explicitReveal || (directImgs.length > 1 && directImgs[1] !== primaryImg ? directImgs[1] : null);

    if (primaryImg) fallbackImgs.push(primaryImg);
    if (revealImg) revealImgs.push(revealImg);

    const explicitPrimaryVideo = el.querySelector<HTMLVideoElement>(
        ':scope > video[data-fx-base], :scope > video[data-fx-top]'
    );
    const explicitRevealVideo = el.querySelector<HTMLVideoElement>(
        ':scope > video[data-fx-reveal], :scope > video[data-fx-bottom]'
    );
    const directVideos = Array.from(el.querySelectorAll<HTMLVideoElement>(':scope > video'));
    const primaryVideo = explicitPrimaryVideo || directVideos[0] || null;
    const revealVideo =
        explicitRevealVideo ||
        (directVideos.length > 1 && directVideos[1] !== primaryVideo ? directVideos[1] : null);

    let primarySrc =
        primaryImg?.getAttribute('src')?.trim() ||
        primaryImg?.currentSrc ||
        primaryVideo?.currentSrc ||
        primaryVideo?.getAttribute('src')?.trim() ||
        primaryVideo?.querySelector('source')?.getAttribute('src')?.trim() ||
        '';
    let revealSrc =
        revealImg?.getAttribute('src')?.trim() ||
        revealImg?.currentSrc ||
        revealVideo?.currentSrc ||
        revealVideo?.getAttribute('src')?.trim() ||
        revealVideo?.querySelector('source')?.getAttribute('src')?.trim() ||
        '';

    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(el);
        if (!primarySrc) {
            primarySrc =
                extractCssUrlHint(cs.getPropertyValue('--fx-base-src')) ||
                extractCssUrlHint(cs.backgroundImage);
        }
        if (!revealSrc) {
            revealSrc = extractCssUrlHint(cs.getPropertyValue('--fx-reveal-src'));
        }
    }

    return { primarySrc, revealSrc, fallbackImgs, revealImgs, primaryVideo, revealVideo };
}

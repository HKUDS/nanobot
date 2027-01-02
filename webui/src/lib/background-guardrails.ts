export const DEFAULT_BACKGROUND_BLUR = 5;
export const DEFAULT_BACKGROUND_VEIL = 88;
export const MIN_BACKGROUND_VEIL = 70;
export const MAX_BACKGROUND_VEIL = 100;
export const LOW_FADE_WARNING_THRESHOLD = 80;

export function clampBackgroundVeil(veil: number): number {
  if (!Number.isFinite(veil)) return DEFAULT_BACKGROUND_VEIL;
  return Math.min(MAX_BACKGROUND_VEIL, Math.max(MIN_BACKGROUND_VEIL, Math.round(veil)));
}

export function textureOpacityFromVeil(veil: number): number {
  return Number(((100 - clampBackgroundVeil(veil)) / 100).toFixed(2));
}

export function textureHeroOpacityFromVeil(veil: number): number {
  return Number(Math.min(0.3, textureOpacityFromVeil(veil) * 1.5).toFixed(2));
}

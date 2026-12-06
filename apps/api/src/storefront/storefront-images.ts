import { DERIVATIVE_FORMATS, type StorefrontImage } from '@pgautohub/shared';

/** What the storefront queries load per image: the asset's alt text and its derivatives. */
export const storefrontImageSelect = {
  alt: true,
  width: true,
  height: true,
  derivatives: { select: { format: true, width: true, storageKey: true } },
} as const;

export interface ImageAssetRow {
  alt: string | null;
  width: number | null;
  height: number | null;
  derivatives: Array<{ format: string; width: number; storageKey: string }>;
}

/** The `<img src>` fallback: the smallest WebP at least this wide, else the largest. */
const FALLBACK_WIDTH = 640;

/**
 * Turns a media asset into what an `<img>`/`<picture>` needs. Derivatives
 * only (docs/modules/media.md): an asset whose derivatives aren't generated
 * yet has nothing to show, and returns null rather than exposing the original.
 */
export function presentImage(
  asset: ImageAssetRow,
  publicUrl: (key: string) => string,
): StorefrontImage | null {
  const webp = asset.derivatives
    .filter((d) => d.format === 'webp')
    .sort((a, b) => a.width - b.width);
  const fallback = webp.find((d) => d.width >= FALLBACK_WIDTH) ?? webp.at(-1);
  if (!fallback) return null;

  const srcSet: Record<string, string> = {};
  for (const format of DERIVATIVE_FORMATS) {
    const entries = asset.derivatives
      .filter((d) => d.format === format)
      .sort((a, b) => a.width - b.width)
      .map((d) => `${publicUrl(d.storageKey)} ${d.width}w`);
    if (entries.length > 0) srcSet[format] = entries.join(', ');
  }

  return {
    alt: asset.alt,
    width: asset.width,
    height: asset.height,
    src: publicUrl(fallback.storageKey),
    srcSet,
  };
}

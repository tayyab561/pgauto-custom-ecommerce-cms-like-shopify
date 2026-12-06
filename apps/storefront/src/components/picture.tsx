import type { StorefrontImage } from '@pgautohub/shared/browser';

/**
 * AVIF/WebP derivatives from the media pipeline (M3) in a `<picture>`. The
 * derivatives already exist at fixed widths, so Next's image optimizer would
 * only re-encode them; a plain `srcset` is enough.
 */
export function Picture({
  image,
  sizes,
  alt,
  priority = false,
  className,
}: {
  image: StorefrontImage;
  sizes: string;
  alt: string;
  priority?: boolean;
  className?: string;
}) {
  return (
    <picture className={className}>
      {image.srcSet.avif && <source type="image/avif" srcSet={image.srcSet.avif} sizes={sizes} />}
      {image.srcSet.webp && <source type="image/webp" srcSet={image.srcSet.webp} sizes={sizes} />}
      <img
        src={image.src}
        alt={image.alt ?? alt}
        width={image.width ?? undefined}
        height={image.height ?? undefined}
        loading={priority ? 'eager' : 'lazy'}
        fetchPriority={priority ? 'high' : 'auto'}
        decoding="async"
      />
    </picture>
  );
}

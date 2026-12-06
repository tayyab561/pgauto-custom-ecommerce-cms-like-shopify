import type { MetadataRoute } from 'next';
import type { StorefrontSitemap } from '@pgautohub/shared/browser';
import { absoluteUrl } from './site';

/** sitemap.xml entries: home, every visible product, category and collection. */
export function sitemapEntries(data: StorefrontSitemap): MetadataRoute.Sitemap {
  const entry = (path: string, updatedAt: string, priority: number) => ({
    url: absoluteUrl(path),
    lastModified: updatedAt,
    priority,
  });
  return [
    { url: absoluteUrl('/'), priority: 1 },
    ...data.categories.map((c) => entry(`/categories/${c.slug}`, c.updatedAt, 0.7)),
    ...data.collections.map((c) => entry(`/collections/${c.slug}`, c.updatedAt, 0.6)),
    ...data.products.map((p) => entry(`/products/${p.slug}`, p.updatedAt, 0.8)),
  ];
}

/** Paths crawlers have no business in: personal, transactional or duplicate pages. */
export const DISALLOWED_PATHS = ['/api/', '/cart', '/checkout', '/account', '/orders/', '/search'];

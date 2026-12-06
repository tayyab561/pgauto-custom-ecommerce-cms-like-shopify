import type { MetadataRoute } from 'next';
import { storefrontSitemapSchema } from '@pgautohub/shared/browser';
import { apiGet } from '../lib/api';
import { sitemapEntries } from '../lib/sitemap';

// Built per request (cached an hour) so `next build` never needs the API.
export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  return sitemapEntries(
    await apiGet('/storefront/sitemap', storefrontSitemapSchema, { revalidate: 3600 }),
  );
}

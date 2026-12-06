import type { MetadataRoute } from 'next';
import { DISALLOWED_PATHS } from '../lib/sitemap';
import { absoluteUrl } from '../lib/site';

// Per request, so the sitemap URL is this store's SITE_URL at run time, not
// whatever was set when the shared image was built (ADR 0004).
export const dynamic = 'force-dynamic';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: DISALLOWED_PATHS }],
    sitemap: absoluteUrl('/sitemap.xml'),
  };
}

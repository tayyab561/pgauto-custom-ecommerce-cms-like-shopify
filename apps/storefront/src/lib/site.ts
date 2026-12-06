export const SITE_NAME = 'PG AutoHub';
export const SITE_DESCRIPTION =
  'Wheels sold in sets of four, and car care that ships fast across the US.';

/**
 * "Title | PG AutoHub". SEO titles imported from Shopify often end with the
 * store name already ("… | PG AutoHub", "… – PG AutoHub"); those are kept as
 * they are, so the tab never shows the name twice.
 */
export function pageTitle(title?: string): string {
  const trimmed = title?.trim();
  if (!trimmed) return SITE_NAME;
  const lower = trimmed.toLowerCase();
  const name = SITE_NAME.toLowerCase();
  if (lower === name) return trimmed;
  const endsWithName = lower.endsWith(name) && /[|\-–—:·•]\s*$/.test(lower.slice(0, -name.length));
  if (endsWithName) return trimmed;
  return `${trimmed} | ${SITE_NAME}`;
}

/**
 * The public origin, for canonical URLs, JSON-LD and the sitemap. Must be
 * the production origin in production: a canonical pointing at localhost
 * would tell Google the page lives elsewhere.
 *
 * `SITE_URL` is read at run time (server code only), so one storefront image
 * serves every store (ADR 0004). `NEXT_PUBLIC_SITE_URL` is the older,
 * build-time name, still honoured.
 */
export function siteUrl(): string {
  return (
    process.env.SITE_URL ??
    process.env.NEXT_PUBLIC_SITE_URL ??
    'http://localhost:3000'
  ).replace(/\/+$/, '');
}

/** An absolute URL on this site for a path that starts with `/`. */
export function absoluteUrl(path: string): string {
  return `${siteUrl()}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * Permanent redirects from the old Shopify store's URL shapes (ADR 0002:
 * "redirects"). Product and collection URLs keep Shopify's own shapes
 * (`/products/:handle`, `/collections/:handle`) and the catalog import kept
 * Shopify's handles, so the URLs Google has indexed mostly still resolve with
 * no redirect at all. `/search`, `/cart`, `/account`, `/account/login` and
 * `/account/register` are the same paths Shopify used. What remains is
 * Shopify-only structure:
 *
 *   - `/collections/:c/products/:p` — Shopify's in-collection product URL;
 *   - `/collections/all` — Shopify's "every product" collection;
 *   - `/collections/vendors?q=Brand` and `/collections/types?q=…` — Shopify's
 *     automatic vendor/type pages; sent to search, which matches titles;
 *   - `/products/:p.json`, `.js`, `.oembed` and `.xml` — Shopify's machine
 *     endpoints, which crawlers still request;
 *   - `/account/addresses` and `/cart/…` permalinks.
 *
 * A Shopify collection that became a *category* here is redirected by the
 * collection page itself (it falls back to the category with that handle).
 * One-off redirects from Shopify's URL-redirect admin are not migrated; see
 * docs/modules/storefront.md.
 *
 * Used by next.config.ts. Kept here, as data, so it is unit-tested.
 */

export interface LegacyRedirect {
  source: string;
  destination: string;
  permanent: true;
  has?: Array<{ type: 'query'; key: string; value?: string }>;
}

export const LEGACY_REDIRECTS: LegacyRedirect[] = [
  {
    source: '/collections/:collection/products/:product',
    destination: '/products/:product',
    permanent: true,
  },
  { source: '/collections/all', destination: '/search', permanent: true },
  {
    source: '/collections/vendors',
    has: [{ type: 'query', key: 'q', value: '(?<q>.+)' }],
    destination: '/search?q=:q',
    permanent: true,
  },
  {
    source: '/collections/types',
    has: [{ type: 'query', key: 'q', value: '(?<q>.+)' }],
    destination: '/search?q=:q',
    permanent: true,
  },
  {
    source: '/products/:product.:ext(json|js|oembed|xml)',
    destination: '/products/:product',
    permanent: true,
  },
  { source: '/account/addresses', destination: '/account', permanent: true },
  // Shopify's cart permalinks (/cart/add, /cart/123:4). Never `/cart` itself.
  { source: '/cart/:path+', destination: '/cart', permanent: true },
];

const DOT = /\./g;
const CONSTRAINED = /:(\w+)\(([^)]+)\)/g;
const ONE_OR_MORE = /:(\w+)\+/g;
const PLAIN = /:(\w+)(?![\w(>])/g;

/** Converts one of the table's patterns to a RegExp (only the features it uses). */
function patternToRegExp(source: string): RegExp {
  const body = source
    .replace(DOT, String.raw`\.`)
    .replace(CONSTRAINED, '(?<$1>$2)')
    .replace(ONE_OR_MORE, '(?<$1>.+)')
    .replace(PLAIN, '(?<$1>[^/]+?)');
  return new RegExp(`^${body}$`);
}

/** Where a legacy path redirects to, or null. Mirrors how Next applies the table. */
export function resolveLegacyPath(
  pathname: string,
  query: URLSearchParams = new URLSearchParams(),
): string | null {
  for (const rule of LEGACY_REDIRECTS) {
    const match = patternToRegExp(rule.source).exec(pathname);
    if (!match) continue;
    const groups: Record<string, string> = { ...match.groups };
    const satisfied = (rule.has ?? []).every((condition) => {
      const value = query.get(condition.key);
      if (!value) return false;
      groups[condition.key] = value;
      return true;
    });
    if (!satisfied) continue;
    return rule.destination.replace(/:(\w+)/g, (_, name: string) =>
      encodeURIComponent(groups[name] ?? ''),
    );
  }
  return null;
}

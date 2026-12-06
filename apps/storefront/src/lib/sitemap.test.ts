import { describe, expect, it } from 'vitest';
import { DISALLOWED_PATHS, sitemapEntries } from './sitemap';

describe('sitemapEntries', () => {
  it('lists home, categories, collections and products as absolute URLs with lastmod', () => {
    const entries = sitemapEntries({
      products: [{ slug: 'apex-sm-10', updatedAt: '2026-12-01T00:00:00.000Z' }],
      categories: [{ slug: 'wheels', updatedAt: '2026-11-01T00:00:00.000Z' }],
      collections: [{ slug: 'staff-picks', updatedAt: '2026-10-01T00:00:00.000Z' }],
    });
    expect(entries.map((e) => e.url)).toEqual([
      'http://localhost:3000/',
      'http://localhost:3000/categories/wheels',
      'http://localhost:3000/collections/staff-picks',
      'http://localhost:3000/products/apex-sm-10',
    ]);
    expect(entries[3]).toMatchObject({ lastModified: '2026-12-01T00:00:00.000Z' });
  });

  it('keeps crawlers out of personal and transactional pages', () => {
    expect(DISALLOWED_PATHS).toEqual(
      expect.arrayContaining(['/cart', '/checkout', '/account', '/orders/', '/api/']),
    );
  });
});

import { describe, expect, it } from 'vitest';
import { listingApiQuery, listingHref, readListingState, totalPages } from './listing-params';

describe('readListingState', () => {
  it('keeps known, valid values only', () => {
    expect(
      readListingState({
        q: ' forged ',
        brand: 'apex',
        inStock: '1',
        sort: 'price-asc',
        page: '2',
        junk: 'x',
      }),
    ).toEqual({ q: 'forged', brand: 'apex', inStock: true, sort: 'price-asc', page: 2 });
  });

  it('drops junk a crawler might send instead of failing the page', () => {
    expect(
      readListingState({ brand: 'Bad Brand', sort: 'cheapest', page: '-3', inStock: 'yes' }),
    ).toEqual({
      inStock: false,
      page: 1,
    });
    expect(readListingState({ page: '99999' }).page).toBe(1);
    expect(readListingState({ q: ['first', 'second'] }).q).toBe('first');
    expect(readListingState({ q: 'x'.repeat(300) }).q).toHaveLength(100);
  });
});

describe('listingApiQuery', () => {
  it('scopes to a category and passes the shopper state through', () => {
    const query = new URLSearchParams(
      listingApiQuery(
        { q: 'wax', inStock: true, sort: 'newest', page: 3 },
        { category: 'car-care' },
        12,
      ),
    );
    expect(Object.fromEntries(query)).toEqual({
      category: 'car-care',
      q: 'wax',
      inStock: '1',
      sort: 'newest',
      page: '3',
      perPage: '12',
    });
  });
});

describe('listingHref', () => {
  const state = { brand: 'apex', inStock: true, sort: 'title' as const, page: 4 };

  it('resets to page 1 when a filter changes and omits page=1', () => {
    expect(listingHref('/categories/wheels', state, { brand: undefined })).toBe(
      '/categories/wheels?inStock=1&sort=title',
    );
  });

  it('links to another page keeping the filters', () => {
    expect(listingHref('/search', { q: 'rim', inStock: false, page: 1 }, { page: 2 })).toBe(
      '/search?q=rim&page=2',
    );
  });

  it('counts pages, never fewer than one', () => {
    expect(totalPages(0, 24)).toBe(1);
    expect(totalPages(49, 24)).toBe(3);
  });
});

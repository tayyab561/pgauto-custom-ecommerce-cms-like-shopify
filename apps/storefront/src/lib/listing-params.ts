import { STOREFRONT_SORTS, type StorefrontSort } from '@pgautohub/shared/browser';

/**
 * Turns a page's `searchParams` into the API's listing query. Only known
 * keys pass, empty values are dropped, and the page number is clamped — the
 * API validates again, but a crawler following a junk URL should get the
 * listing, not a 400 rendered as an error page.
 */

export type SearchParams = Record<string, string | string[] | undefined>;

export interface ListingState {
  q?: string;
  brand?: string;
  inStock: boolean;
  sort?: StorefrontSort;
  page: number;
}

const first = (value: string | string[] | undefined): string | undefined =>
  (Array.isArray(value) ? value[0] : value)?.trim() || undefined;

const HANDLE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function readListingState(params: SearchParams): ListingState {
  const q = first(params.q)?.slice(0, 100);
  const brand = first(params.brand);
  const sort = first(params.sort);
  const page = Number.parseInt(first(params.page) ?? '1', 10);
  return {
    ...(q ? { q } : {}),
    ...(brand && HANDLE.test(brand) ? { brand } : {}),
    inStock: first(params.inStock) === '1',
    ...(sort && (STOREFRONT_SORTS as readonly string[]).includes(sort)
      ? { sort: sort as StorefrontSort }
      : {}),
    page: Number.isSafeInteger(page) && page >= 1 && page <= 1000 ? page : 1,
  };
}

/** The API query string for a listing, scoped to a category or collection when given. */
export function listingApiQuery(
  state: ListingState,
  scope: { category?: string; collection?: string } = {},
  perPage = 24,
): string {
  const params = new URLSearchParams();
  if (scope.category) params.set('category', scope.category);
  if (scope.collection) params.set('collection', scope.collection);
  if (state.q) params.set('q', state.q);
  if (state.brand) params.set('brand', state.brand);
  if (state.inStock) params.set('inStock', '1');
  if (state.sort) params.set('sort', state.sort);
  params.set('page', String(state.page));
  params.set('perPage', String(perPage));
  return params.toString();
}

/** A link to the same listing with some state changed (page resets unless set). */
export function listingHref(
  path: string,
  state: ListingState,
  change: Partial<ListingState>,
): string {
  const nextState: ListingState = { ...state, page: 1, ...change };
  const params = new URLSearchParams();
  if (nextState.q) params.set('q', nextState.q);
  if (nextState.brand) params.set('brand', nextState.brand);
  if (nextState.inStock) params.set('inStock', '1');
  if (nextState.sort) params.set('sort', nextState.sort);
  if (nextState.page > 1) params.set('page', String(nextState.page));
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

export function totalPages(total: number, perPage: number): number {
  return Math.max(1, Math.ceil(total / perPage));
}

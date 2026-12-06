import Link from 'next/link';
import type { StorefrontProductList } from '@pgautohub/shared/browser';
import { listingHref, totalPages, type ListingState } from '../lib/listing-params';
import { ProductGrid } from './product-card';

const SORT_LABELS: Record<string, string> = {
  featured: 'Featured',
  newest: 'Newest',
  'price-asc': 'Price: low to high',
  'price-desc': 'Price: high to low',
  title: 'Name',
  relevance: 'Best match',
};

/**
 * Sort, brand and stock filters as a plain GET form, results, and pages.
 * Works without JavaScript; every state is a crawlable URL (whose canonical
 * drops the filters, see seo.ts).
 */
export function Listing({
  path,
  state,
  list,
  sorts = ['featured', 'newest', 'price-asc', 'price-desc', 'title'],
}: {
  path: string;
  state: ListingState;
  list: StorefrontProductList;
  sorts?: string[];
}) {
  const pages = totalPages(list.total, list.perPage);
  return (
    <section>
      <form method="get" action={path} className="filters">
        {state.q && <input type="hidden" name="q" value={state.q} />}
        <label>
          Sort
          <select name="sort" defaultValue={state.sort ?? sorts[0]}>
            {sorts.map((sort) => (
              <option key={sort} value={sort}>
                {SORT_LABELS[sort] ?? sort}
              </option>
            ))}
          </select>
        </label>
        {list.facets.brands.length > 0 && (
          <label>
            Brand
            <select name="brand" defaultValue={state.brand ?? ''}>
              <option value="">All brands</option>
              {list.facets.brands.map((brand) => (
                <option key={brand.slug} value={brand.slug}>
                  {brand.name} ({brand.count})
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="inline">
          <input type="checkbox" name="inStock" value="1" defaultChecked={state.inStock} /> In stock
          only
        </label>
        <button type="submit">Apply</button>
      </form>
      <p className="result-count">
        {list.total} {list.total === 1 ? 'product' : 'products'}
      </p>
      <ProductGrid products={list.items} />
      {pages > 1 && (
        <nav aria-label="Pages" className="pagination">
          {state.page > 1 && (
            <Link rel="prev" href={listingHref(path, state, { page: state.page - 1 })}>
              ← Previous
            </Link>
          )}
          <span>
            Page {state.page} of {pages}
          </span>
          {state.page < pages && (
            <Link rel="next" href={listingHref(path, state, { page: state.page + 1 })}>
              Next →
            </Link>
          )}
        </nav>
      )}
    </section>
  );
}

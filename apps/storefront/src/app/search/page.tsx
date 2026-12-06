import type { Metadata } from 'next';
import { storefrontProductListSchema } from '@pgautohub/shared/browser';
import { Listing } from '../../components/listing';
import { apiGet } from '../../lib/api';
import { listingApiQuery, readListingState, type SearchParams } from '../../lib/listing-params';
import { buildMetadata } from '../../lib/seo';

interface Props {
  searchParams: Promise<SearchParams>;
}

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const state = readListingState(await searchParams);
  // Search results are thin, endless duplicates: never indexed (links still followed).
  return {
    ...buildMetadata({
      title: state.q ? `Search: ${state.q}` : 'All products',
      path: '/search',
      noindex: true,
    }),
    robots: { index: false, follow: true },
  };
}

export default async function SearchPage({ searchParams }: Props) {
  const state = readListingState(await searchParams);
  const list = await apiGet(
    `/storefront/products?${listingApiQuery(state)}`,
    storefrontProductListSchema,
    {
      revalidate: state.q ? 0 : 60,
    },
  );
  return (
    <>
      <h1>{state.q ? `Results for “${state.q}”` : 'All products'}</h1>
      <Listing
        path="/search"
        state={state}
        list={list}
        sorts={state.q ? ['relevance', 'newest', 'price-asc', 'price-desc', 'title'] : undefined}
      />
    </>
  );
}

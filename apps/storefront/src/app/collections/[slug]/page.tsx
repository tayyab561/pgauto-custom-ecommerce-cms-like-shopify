import type { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import {
  storefrontCategorySchema,
  storefrontCollectionSchema,
  storefrontProductListSchema,
} from '@pgautohub/shared/browser';
import { Breadcrumbs } from '../../../components/breadcrumbs';
import { Listing } from '../../../components/listing';
import { apiGet, apiGetOrNull } from '../../../lib/api';
import { listingApiQuery, readListingState, type SearchParams } from '../../../lib/listing-params';
import { buildMetadata, listingCanonicalPath } from '../../../lib/seo';

interface Props {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
}

const loadCollection = (slug: string) =>
  apiGetOrNull(`/storefront/collections/${encodeURIComponent(slug)}`, storefrontCollectionSchema, {
    revalidate: 300,
  });

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { slug } = await params;
  const data = await loadCollection(slug);
  if (!data) return {};
  const state = readListingState(await searchParams);
  return buildMetadata({
    title: data.collection.metaTitle ?? data.collection.title,
    description: data.collection.metaDescription ?? data.collection.description,
    path: listingCanonicalPath(`/collections/${data.collection.slug}`, state.page),
  });
}

export default async function CollectionPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const data = await loadCollection(slug);
  if (!data) {
    // Shopify had only collections; many became categories here. Keep their
    // old URLs (and their ranking) by sending them to the category.
    const category = await apiGetOrNull(
      `/storefront/categories/${encodeURIComponent(slug)}`,
      storefrontCategorySchema,
      { revalidate: 300 },
    );
    if (category) permanentRedirect(`/categories/${category.category.slug}`);
    notFound();
  }
  const state = readListingState(await searchParams);
  const list = await apiGet(
    `/storefront/products?${listingApiQuery(state, { collection: data.collection.slug })}`,
    storefrontProductListSchema,
    { revalidate: 60 },
  );
  return (
    <>
      <Breadcrumbs items={[{ name: data.collection.title }]} />
      <h1>{data.collection.title}</h1>
      {data.collection.description && <p className="lede">{data.collection.description}</p>}
      <Listing path={`/collections/${data.collection.slug}`} state={state} list={list} />
    </>
  );
}

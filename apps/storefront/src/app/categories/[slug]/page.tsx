import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { storefrontCategorySchema, storefrontProductListSchema } from '@pgautohub/shared/browser';
import { Breadcrumbs } from '../../../components/breadcrumbs';
import { Listing } from '../../../components/listing';
import { apiGet, apiGetOrNull } from '../../../lib/api';
import { listingApiQuery, readListingState, type SearchParams } from '../../../lib/listing-params';
import { buildMetadata, listingCanonicalPath } from '../../../lib/seo';
import Link from 'next/link';

interface Props {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
}

const loadCategory = (slug: string) =>
  apiGetOrNull(`/storefront/categories/${encodeURIComponent(slug)}`, storefrontCategorySchema, {
    revalidate: 300,
  });

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { slug } = await params;
  const data = await loadCategory(slug);
  if (!data) return {};
  const state = readListingState(await searchParams);
  return buildMetadata({
    title: data.category.metaTitle ?? data.category.name,
    description: data.category.metaDescription ?? `Shop ${data.category.name} at PG AutoHub.`,
    path: listingCanonicalPath(`/categories/${data.category.slug}`, state.page),
  });
}

export default async function CategoryPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const data = await loadCategory(slug);
  if (!data) notFound();
  const state = readListingState(await searchParams);
  const list = await apiGet(
    `/storefront/products?${listingApiQuery(state, { category: data.category.slug })}`,
    storefrontProductListSchema,
    { revalidate: 60 },
  );
  const crumbs = data.breadcrumbs.map((crumb) => ({
    name: crumb.name,
    path: `/categories/${crumb.slug}`,
  }));
  return (
    <>
      <Breadcrumbs items={[...crumbs.slice(0, -1), { name: data.category.name }]} />
      <h1>{data.category.name}</h1>
      {data.children.length > 0 && (
        <ul className="tiles">
          {data.children.map((child) => (
            <li key={child.slug}>
              <Link href={`/categories/${child.slug}`}>{child.name}</Link>
            </li>
          ))}
        </ul>
      )}
      <Listing path={`/categories/${data.category.slug}`} state={state} list={list} />
    </>
  );
}

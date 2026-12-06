import Link from 'next/link';
import { storefrontNavSchema, storefrontProductListSchema } from '@pgautohub/shared/browser';
import { ProductGrid } from '../components/product-card';
import { apiGet } from '../lib/api';
import { buildMetadata } from '../lib/seo';
import { SITE_NAME } from '../lib/site';

// Rendered per request (data cached for 5 minutes) so the build never needs the API.
export const dynamic = 'force-dynamic';

export const metadata = buildMetadata({ path: '/' });

export default async function HomePage() {
  const [newest, nav] = await Promise.all([
    apiGet('/storefront/products?sort=newest&perPage=8', storefrontProductListSchema, {
      revalidate: 300,
    }),
    apiGet('/storefront/nav', storefrontNavSchema, { revalidate: 300 }),
  ]);
  return (
    <>
      <section className="hero">
        <h1>{SITE_NAME}</h1>
        <p>Wheels sold in sets of four, and car care — shipped from Florida and Texas.</p>
      </section>
      {nav.categories.length > 0 && (
        <section>
          <h2>Shop by category</h2>
          <ul className="tiles">
            {nav.categories.map((category) => (
              <li key={category.slug}>
                <Link href={`/categories/${category.slug}`}>{category.name}</Link>
              </li>
            ))}
            {nav.collections.map((collection) => (
              <li key={collection.slug}>
                <Link href={`/collections/${collection.slug}`}>{collection.title}</Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <h2>New arrivals</h2>
        <ProductGrid products={newest.items} />
      </section>
    </>
  );
}

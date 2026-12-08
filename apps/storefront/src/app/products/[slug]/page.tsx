import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { productJsonLd, storefrontProductDetailSchema } from '@pgautohub/shared/browser';
import { Breadcrumbs } from '../../../components/breadcrumbs';
import { JsonLd } from '../../../components/json-ld';
import { apiGetOrNull } from '../../../lib/api';
import { buildMetadata, truncate } from '../../../lib/seo';
import { absoluteUrl } from '../../../lib/site';
import { BuyBox } from './buy-box';
import { Gallery } from './gallery';

interface Props {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Rendered per request with no data cache: the buy box and the JSON-LD offer
 * must show the availability snapshot as it is now. A cached page saying "in
 * stock" after the feed says "out of stock" is exactly the landing-page
 * mismatch Merchant Center suspends for (architecture.md).
 */
export const dynamic = 'force-dynamic';

const loadProduct = (slug: string) =>
  apiGetOrNull(`/storefront/products/${encodeURIComponent(slug)}`, storefrontProductDetailSchema, {
    revalidate: 0,
  });

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const product = await loadProduct(slug);
  if (!product) return {};
  return buildMetadata({
    title: product.metaTitle ?? product.title,
    description:
      product.metaDescription ?? (product.description ? truncate(product.description, 160) : null),
    // ?variant= is the same page: the canonical drops it.
    path: `/products/${product.slug}`,
    image: product.images[0]?.src ?? null,
  });
}

export default async function ProductPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const product = await loadProduct(slug);
  if (!product) notFound();
  const requested = (await searchParams).variant;
  const url = absoluteUrl(`/products/${product.slug}`);

  return (
    <>
      <Breadcrumbs
        items={[
          ...product.breadcrumbs.map((crumb) => ({
            name: crumb.name,
            path: `/categories/${crumb.slug}`,
          })),
          { name: product.title },
        ]}
      />
      <JsonLd
        data={productJsonLd(product, { url, images: product.images.map((image) => image.src) })}
      />
      <article className="product">
        <Gallery images={product.images} title={product.title} />
        <div className="product-info">
          {product.brand && <p className="card-brand">{product.brand.name}</p>}
          <h1>{product.title}</h1>
          <BuyBox
            variants={product.variants}
            options={product.options}
            minQuantity={product.minQuantity}
            quantityStep={product.quantityStep}
            initialVariantId={typeof requested === 'string' ? requested : undefined}
          />
          {product.descriptionHtml ? (
            <section className="description">
              <h2>Details</h2>
              {/* Sanitized with an allowlist when the admin saved it
                  (apps/api catalog/rich-text.ts); the nonce CSP blocks any
                  inline script that could still get through. */}
              <div dangerouslySetInnerHTML={{ __html: product.descriptionHtml }} />
            </section>
          ) : product.description ? (
            <section className="description">
              <h2>Details</h2>
              {product.description.split(/\n{2,}/).map((paragraph, i) => (
                <p key={i}>{paragraph}</p>
              ))}
            </section>
          ) : null}
        </div>
      </article>
    </>
  );
}

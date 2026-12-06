import { toDecimalString } from '../money';
import { schemaOrgAvailability } from '../inventory/availability';
import { offerPackSize, offerPrice, offerUrl } from './offer';
import type { StorefrontProductDetail } from '../schemas/storefront';

/**
 * schema.org JSON-LD for the product page (M8), as pure functions of the API
 * payload. The page renders its buy box and this markup from the same
 * `StorefrontProductDetail`, whose status and price come from
 * `variant_availability` — so the markup Google reads can't say something
 * the page (or the M9 feed, which maps the same status with
 * `gmcAvailability`) doesn't.
 *
 * Rules that keep Merchant Center happy:
 *   - an UNAVAILABLE variant gets no Offer (and no price) at all;
 *   - `price` is a plain decimal built from integer cents (`toDecimalString`);
 *   - a set (wheels: minimum 4) is offered as the set: `price` is the set
 *     price and `eligibleQuantity` says how many units it buys. The GMC feed
 *     advertises the same set price as a multipack (M9) — both go through
 *     `offerPrice` / `offerUrl`, so page markup and feed can't disagree.
 */

type JsonLd = Record<string, unknown>;

export interface ProductJsonLdOptions {
  /** Absolute canonical URL of the product page. */
  url: string;
  /** Absolute image URLs, best first. */
  images: string[];
}

export function productJsonLd(
  product: StorefrontProductDetail,
  options: ProductJsonLdOptions,
): JsonLd {
  const offers = product.variants.flatMap((variant) => {
    const availability = schemaOrgAvailability(variant.status);
    if (availability === null || variant.priceMinor === null) return [];
    const offer: JsonLd = {
      '@type': 'Offer',
      sku: variant.sku,
      url: offerUrl(options.url, variant.id, product.variants.length),
      price: toDecimalString(
        offerPrice({
          priceMinor: variant.priceMinor,
          currency: variant.currency,
          minQuantity: product.minQuantity,
        }),
      ),
      priceCurrency: variant.currency,
      availability,
      itemCondition: 'https://schema.org/NewCondition',
    };
    if (variant.gtin) offer.gtin = variant.gtin;
    if (variant.mpn) offer.mpn = variant.mpn;
    const pack = offerPackSize(product);
    if (pack > 1) {
      // The price above buys exactly this many units (one set).
      offer.eligibleQuantity = { '@type': 'QuantitativeValue', value: pack, unitCode: 'C62' };
    }
    return [offer];
  });

  const jsonLd: JsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.title,
    url: options.url,
  };
  const description = product.metaDescription ?? product.description;
  if (description) jsonLd.description = description;
  if (options.images.length > 0) jsonLd.image = options.images;
  if (product.brand) jsonLd.brand = { '@type': 'Brand', name: product.brand.name };
  if (product.variants.length === 1) {
    const only = product.variants[0]!;
    jsonLd.sku = only.sku;
    if (only.mpn) jsonLd.mpn = only.mpn;
    if (only.gtin) jsonLd.gtin = only.gtin;
  }
  if (offers.length === 1) jsonLd.offers = offers[0];
  else if (offers.length > 1) jsonLd.offers = offers;
  return jsonLd;
}

export interface BreadcrumbItem {
  name: string;
  /** Absolute URL. The last item (the current page) may omit it. */
  url?: string;
}

export function breadcrumbJsonLd(items: BreadcrumbItem[]): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      ...(item.url ? { item: item.url } : {}),
    })),
  };
}

/**
 * Serialises JSON-LD for a `<script type="application/ld+json">` body.
 * `<` is escaped so a product title containing `</script>` can't close the
 * tag and inject markup.
 */
export function serializeJsonLd(value: JsonLd): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

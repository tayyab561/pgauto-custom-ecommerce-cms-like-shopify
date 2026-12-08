import { z } from 'zod';
import { AVAILABILITY_STATUSES } from '../inventory/availability';

/**
 * M8 — the storefront's public read API (`/api/v1/storefront/...`).
 *
 * Query schemas validate what a shopper (or a crawler) sends. Response
 * schemas are the contract between the API and the Next.js storefront: the
 * API's tests parse every response with them, and the storefront parses what
 * it receives, so a field renamed on one side fails a test instead of
 * rendering `undefined` on a product page.
 *
 * Nothing here carries cost, supplier, warehouse or stock-count data: the
 * storefront is shown a status and a price, both read from
 * `variant_availability` by AvailabilityService.
 */

export const STOREFRONT_SORTS = [
  'featured',
  'newest',
  'price-asc',
  'price-desc',
  'title',
  'relevance',
] as const;
export type StorefrontSort = (typeof STOREFRONT_SORTS)[number];

export const STOREFRONT_MAX_PER_PAGE = 48;
export const STOREFRONT_DEFAULT_PER_PAGE = 24;
export const STOREFRONT_MAX_QUERY_LENGTH = 100;

/** A URL handle (product, category, collection, brand). */
export const storefrontSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Not a valid handle');

/** `?q=` from a search box arrives as "" when empty: treat that as absent. */
const blankToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const storefrontProductsQuerySchema = z
  .object({
    q: z.preprocess(
      blankToUndefined,
      z.string().trim().min(1).max(STOREFRONT_MAX_QUERY_LENGTH).optional(),
    ),
    category: z.preprocess(blankToUndefined, storefrontSlugSchema.optional()),
    collection: z.preprocess(blankToUndefined, storefrontSlugSchema.optional()),
    brand: z.preprocess(blankToUndefined, storefrontSlugSchema.optional()),
    /** `inStock=1` hides products with nothing to sell right now. */
    inStock: z
      .preprocess(blankToUndefined, z.enum(['1', 'true']).optional())
      .transform((value) => value !== undefined),
    sort: z.preprocess(blankToUndefined, z.enum(STOREFRONT_SORTS).optional()),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    perPage: z.coerce
      .number()
      .int()
      .min(1)
      .max(STOREFRONT_MAX_PER_PAGE)
      .default(STOREFRONT_DEFAULT_PER_PAGE),
  })
  .strict();
export type StorefrontProductsQuery = z.infer<typeof storefrontProductsQuerySchema>;

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

const isoDate = z.string().min(1);

export const storefrontImageSchema = z.object({
  alt: z.string().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  /** A mid-size WebP derivative: the `<img src>` fallback. Originals are never served. */
  src: z.string(),
  /** `srcset` strings per format (`avif`, `webp`), smallest first. */
  srcSet: z.record(z.string(), z.string()),
});
export type StorefrontImage = z.infer<typeof storefrontImageSchema>;

const brandRef = z.object({ slug: z.string(), name: z.string() });
const categoryRef = z.object({ slug: z.string(), name: z.string() });

export const storefrontProductCardSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  brand: brandRef.nullable(),
  image: storefrontImageSchema.nullable(),
  /** Lowest price among the variants that have an offer. */
  priceFromMinor: z.number().int(),
  /** Highest such price; equal to `priceFromMinor` for a single price. */
  priceToMinor: z.number().int(),
  /** The compare-at price of the cheapest variant, when it is higher than its price. */
  compareAtMinor: z.number().int().nullable(),
  currency: z.string(),
  /** IN_STOCK when any variant is in stock. Listed products always have an offer. */
  status: z.enum(['IN_STOCK', 'OUT_OF_STOCK']),
  minQuantity: z.number().int(),
  quantityStep: z.number().int(),
});
export type StorefrontProductCard = z.infer<typeof storefrontProductCardSchema>;

export const storefrontProductListSchema = z.object({
  items: z.array(storefrontProductCardSchema),
  total: z.number().int(),
  page: z.number().int(),
  perPage: z.number().int(),
  facets: z.object({
    /** Brands among the matching products (ignoring the brand filter itself), with counts. */
    brands: z.array(brandRef.extend({ count: z.number().int() })),
  }),
});
export type StorefrontProductList = z.infer<typeof storefrontProductListSchema>;

export const storefrontVariantSchema = z.object({
  id: z.string(),
  sku: z.string(),
  mpn: z.string().nullable(),
  gtin: z.string().nullable(),
  /** Option name → value, e.g. `{ Size: '20x9', Finish: 'Gloss Black' }`. */
  options: z.record(z.string(), z.string()),
  status: z.enum(AVAILABILITY_STATUSES),
  /** Null when UNAVAILABLE: no price is ever shown without an offer (never $0). */
  priceMinor: z.number().int().nullable(),
  compareAtMinor: z.number().int().nullable(),
  currency: z.string(),
});
export type StorefrontVariant = z.infer<typeof storefrontVariantSchema>;

export const storefrontProductDetailSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  /** Sanitized on write by the API (allowlist); null renders `description` as text. */
  descriptionHtml: z.string().nullable(),
  metaTitle: z.string().nullable(),
  metaDescription: z.string().nullable(),
  brand: brandRef.nullable(),
  categories: z.array(categoryRef),
  /** Root-to-leaf path of the product's deepest category, for breadcrumbs. */
  breadcrumbs: z.array(categoryRef),
  minQuantity: z.number().int(),
  quantityStep: z.number().int(),
  options: z.array(z.object({ name: z.string(), values: z.array(z.string()) })),
  variants: z.array(storefrontVariantSchema),
  images: z.array(storefrontImageSchema.extend({ variantId: z.string().nullable() })),
  updatedAt: isoDate,
});
export type StorefrontProductDetail = z.infer<typeof storefrontProductDetailSchema>;

export const storefrontCategorySchema = z.object({
  category: z.object({
    slug: z.string(),
    name: z.string(),
    metaTitle: z.string().nullable(),
    metaDescription: z.string().nullable(),
  }),
  /** Root-to-this path, this category last. */
  breadcrumbs: z.array(categoryRef),
  children: z.array(categoryRef),
});
export type StorefrontCategory = z.infer<typeof storefrontCategorySchema>;

export const storefrontCollectionSchema = z.object({
  collection: z.object({
    slug: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    metaTitle: z.string().nullable(),
    metaDescription: z.string().nullable(),
  }),
});
export type StorefrontCollection = z.infer<typeof storefrontCollectionSchema>;

export const storefrontNavSchema = z.object({
  categories: z.array(categoryRef.extend({ children: z.array(categoryRef) })),
  collections: z.array(z.object({ slug: z.string(), title: z.string() })),
});
export type StorefrontNav = z.infer<typeof storefrontNavSchema>;

const sitemapEntry = z.object({ slug: z.string(), updatedAt: isoDate });
export const storefrontSitemapSchema = z.object({
  products: z.array(sitemapEntry),
  categories: z.array(sitemapEntry),
  collections: z.array(sitemapEntry),
});
export type StorefrontSitemap = z.infer<typeof storefrontSitemapSchema>;

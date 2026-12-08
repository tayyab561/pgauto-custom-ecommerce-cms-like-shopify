import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@pgautohub/db';
import type {
  StorefrontCategory,
  StorefrontCollection,
  StorefrontNav,
  StorefrontProductCard,
  StorefrontProductDetail,
  StorefrontProductList,
  StorefrontProductsQuery,
  StorefrontSitemap,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { StorageService } from '../common/storage.service';
import { AvailabilityService, type AvailabilitySnapshot } from '../inventory/availability.service';
import { presentImage, storefrontImageSelect } from './storefront-images';

/**
 * The storefront's public reads (M8): listings, search, product pages,
 * navigation and the sitemap. Read-only, no session.
 *
 * The one-truth rule (architecture.md): every status and price shown here
 * comes from `AvailabilityService.forVariants`, the same call cart pricing
 * and the GMC feed make. The listing query also reads `variant_availability`
 * — the same stored row — but only to filter and sort ("has an offer",
 * "in stock", "by price"); what is displayed is still the service's answer.
 * Nothing is computed from stock levels here.
 *
 * What is visible: products that are ACTIVE with `published_at` in the past.
 * Listings and search additionally need at least one variant with an offer
 * (a refreshed snapshot that isn't UNAVAILABLE), so a product created since
 * the last refresh never appears with no price — or worse, $0.
 *
 * Never returned: cost, supplier, warehouse, stock counts.
 *
 * Every method runs a fixed number of queries whatever the number of
 * products, variants or images (storefront.test.ts counts them).
 */
@Injectable()
export class StorefrontService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: AvailabilityService,
    private readonly storage: StorageService,
  ) {}

  private visibleWhere(now = new Date()): Prisma.ProductWhereInput {
    return { status: 'ACTIVE', publishedAt: { lte: now } };
  }

  // -------------------------------------------------------------------------
  // Listings and search
  // -------------------------------------------------------------------------

  async listProducts(query: StorefrontProductsQuery): Promise<StorefrontProductList> {
    const sort = query.sort ?? (query.q ? 'relevance' : 'featured');
    const matched = this.matchedProductsSql(query);
    const brandFilter = query.brand ? Prisma.sql`AND b.slug = ${query.brand}` : Prisma.empty;
    const stockFilter = query.inStock ? Prisma.sql`AND m.in_stock` : Prisma.empty;

    const rows = await this.prisma.$queryRaw<Array<{ id: string; total: number }>>`
      WITH matched AS (${matched})
      SELECT m.id, (COUNT(*) OVER ())::int AS total
      FROM matched m
      LEFT JOIN brands b ON b.id = m.brand_id
      WHERE TRUE ${brandFilter} ${stockFilter}
      ORDER BY ${orderBy(sort, Boolean(query.q), Boolean(query.collection))}, m.id
      LIMIT ${query.perPage} OFFSET ${(query.page - 1) * query.perPage}`;

    // Facets ignore the brand filter (so the shopper can switch brands) but
    // honour everything else.
    const brands = await this.prisma.$queryRaw<
      Array<{ slug: string; name: string; count: number }>
    >`
      WITH matched AS (${matched})
      SELECT b.slug, b.name, COUNT(*)::int AS count
      FROM matched m
      JOIN brands b ON b.id = m.brand_id
      WHERE TRUE ${stockFilter}
      GROUP BY b.slug, b.name
      ORDER BY b.name, b.slug`;

    let total = rows[0]?.total ?? 0;
    if (rows.length === 0 && query.page > 1) {
      // Past the last page: the window count has no row to ride on.
      const counted = await this.prisma.$queryRaw<Array<{ total: number }>>`
        WITH matched AS (${matched})
        SELECT COUNT(*)::int AS total
        FROM matched m
        LEFT JOIN brands b ON b.id = m.brand_id
        WHERE TRUE ${brandFilter} ${stockFilter}`;
      total = counted[0]?.total ?? 0;
    }

    const items = await this.cards(rows.map((row) => row.id));
    return { items, total, page: query.page, perPage: query.perPage, facets: { brands } };
  }

  /**
   * One row per visible product matching the filters (brand and stock filters
   * apart), with the aggregates sorting needs. Bound parameters throughout;
   * nothing from the query string is spliced into SQL text.
   */
  private matchedProductsSql(query: StorefrontProductsQuery): Prisma.Sql {
    const conditions: Prisma.Sql[] = [
      Prisma.sql`p.status = 'ACTIVE'`,
      Prisma.sql`p.published_at IS NOT NULL AND p.published_at <= now()`,
    ];
    if (query.category) {
      // Materialized path: a category page lists its whole subtree.
      conditions.push(Prisma.sql`EXISTS (
        SELECT 1 FROM product_categories pc
        JOIN categories c ON c.id = pc.category_id
        WHERE pc.product_id = p.id
          AND c.path LIKE (SELECT path FROM categories WHERE slug = ${query.category}) || '%')`);
    }
    if (query.collection) {
      conditions.push(Prisma.sql`EXISTS (
        SELECT 1 FROM collection_products cp
        JOIN collections co ON co.id = cp.collection_id
        WHERE cp.product_id = p.id AND co.slug = ${query.collection})`);
    }
    if (query.q) {
      conditions.push(Prisma.sql`(
        to_tsvector('english', p.title || ' ' || coalesce(p.description, ''))
          @@ websearch_to_tsquery('english', ${query.q})
        OR p.title ILIKE ${`%${escapeLike(query.q)}%`}
        OR ${query.q} <% p.title
        OR EXISTS (
          SELECT 1 FROM variants sv
          WHERE sv.product_id = p.id
            AND (lower(sv.sku) = lower(${query.q}) OR lower(sv.mpn) = lower(${query.q}))))`);
    }

    const rank = query.q
      ? Prisma.sql`ts_rank(
            to_tsvector('english', p.title || ' ' || coalesce(p.description, '')),
            websearch_to_tsquery('english', ${query.q}))
          + similarity(p.title, ${query.q})`
      : Prisma.sql`0`;
    const position = query.collection
      ? Prisma.sql`(SELECT cp.position FROM collection_products cp
            JOIN collections co ON co.id = cp.collection_id
            WHERE cp.product_id = p.id AND co.slug = ${query.collection})`
      : Prisma.sql`0`;

    return Prisma.sql`
      SELECT p.id, p.title, p.published_at, p.brand_id,
             MIN(va.price_minor) AS min_price,
             BOOL_OR(va.status = 'IN_STOCK') AS in_stock,
             ${rank} AS rank,
             ${position} AS position
      FROM products p
      JOIN variants v ON v.product_id = p.id
      JOIN variant_availability va ON va.variant_id = v.id AND va.status <> 'UNAVAILABLE'
      WHERE ${Prisma.join(conditions, ' AND ')}
      GROUP BY p.id`;
  }

  /** Product cards for an ordered list of ids, in that order. Three queries. */
  private async cards(ids: string[]): Promise<StorefrontProductCard[]> {
    if (ids.length === 0) return [];
    const products = await this.prisma.product.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        slug: true,
        title: true,
        minOrderQuantity: true,
        orderQuantityStep: true,
        brand: { select: { slug: true, name: true } },
        variants: { select: { id: true } },
        images: {
          where: { variantId: null },
          orderBy: [{ position: 'asc' }, { id: 'asc' }],
          take: 1,
          select: { mediaAsset: { select: storefrontImageSelect } },
        },
      },
    });
    const snapshots = await this.availability.forVariants(
      products.flatMap((product) => product.variants.map((variant) => variant.id)),
    );

    const byId = new Map(products.map((product) => [product.id, product]));
    const cards: StorefrontProductCard[] = [];
    for (const id of ids) {
      const product = byId.get(id);
      if (!product) continue;
      const offers = product.variants
        .map((variant) => snapshots.get(variant.id))
        .filter((s): s is AvailabilitySnapshot => s !== undefined && s.status !== 'UNAVAILABLE');
      // The listing query required an offer; a refresh in between can take it
      // away. Drop the card rather than show a product with no price.
      const cheapest = [...offers].sort((a, b) => a.priceMinor - b.priceMinor)[0];
      if (!cheapest) continue;
      const image = product.images[0]
        ? presentImage(product.images[0].mediaAsset, (key) => this.storage.publicUrl(key))
        : null;
      cards.push({
        id: product.id,
        slug: product.slug,
        title: product.title,
        brand: product.brand,
        image,
        priceFromMinor: cheapest.priceMinor,
        priceToMinor: Math.max(...offers.map((offer) => offer.priceMinor)),
        compareAtMinor:
          cheapest.compareAtMinor !== null && cheapest.compareAtMinor > cheapest.priceMinor
            ? cheapest.compareAtMinor
            : null,
        currency: cheapest.currency,
        status: offers.some((offer) => offer.status === 'IN_STOCK') ? 'IN_STOCK' : 'OUT_OF_STOCK',
        minQuantity: cheapest.minQuantity,
        quantityStep: cheapest.quantityStep,
      });
    }
    return cards;
  }

  // -------------------------------------------------------------------------
  // Product page
  // -------------------------------------------------------------------------

  async getProduct(slug: string): Promise<StorefrontProductDetail> {
    const product = await this.prisma.product.findFirst({
      where: { slug, ...this.visibleWhere() },
      select: {
        id: true,
        slug: true,
        title: true,
        description: true,
        descriptionHtml: true,
        metaTitle: true,
        metaDescription: true,
        minOrderQuantity: true,
        orderQuantityStep: true,
        updatedAt: true,
        brand: { select: { slug: true, name: true } },
        categories: { select: { category: { select: { slug: true, name: true, path: true } } } },
        optionTypes: {
          orderBy: [{ position: 'asc' }, { name: 'asc' }],
          select: {
            name: true,
            values: { orderBy: [{ position: 'asc' }, { value: 'asc' }], select: { value: true } },
          },
        },
        variants: {
          orderBy: [{ position: 'asc' }, { sku: 'asc' }],
          select: {
            id: true,
            sku: true,
            mpn: true,
            gtin: true,
            optionValues: {
              select: {
                optionValue: { select: { value: true, optionType: { select: { name: true } } } },
              },
            },
          },
        },
        images: {
          orderBy: [{ position: 'asc' }, { id: 'asc' }],
          select: { variantId: true, mediaAsset: { select: storefrontImageSelect } },
        },
      },
    });
    if (!product) throw new NotFoundException('Product not found');

    const snapshots = await this.availability.forVariants(product.variants.map((v) => v.id));

    // Breadcrumbs follow the deepest category the product is in (ties: by slug).
    const deepest = [...product.categories]
      .map((link) => link.category)
      .sort((a, b) => b.path.length - a.path.length || a.slug.localeCompare(b.slug))[0];
    const breadcrumbs = deepest ? await this.categoryTrail(deepest.path) : [];

    const variants = product.variants.map((variant) => {
      const snapshot = snapshots.get(variant.id)!;
      const offered = snapshot.status !== 'UNAVAILABLE';
      return {
        id: variant.id,
        sku: variant.sku,
        mpn: variant.mpn,
        gtin: variant.gtin,
        options: Object.fromEntries(
          variant.optionValues.map((link) => [
            link.optionValue.optionType.name,
            link.optionValue.value,
          ]),
        ),
        status: snapshot.status,
        priceMinor: offered ? snapshot.priceMinor : null,
        compareAtMinor:
          offered &&
          snapshot.compareAtMinor !== null &&
          snapshot.compareAtMinor > snapshot.priceMinor
            ? snapshot.compareAtMinor
            : null,
        currency: snapshot.currency,
      };
    });

    const images = product.images.flatMap((image) => {
      const presented = presentImage(image.mediaAsset, (key) => this.storage.publicUrl(key));
      return presented ? [{ ...presented, variantId: image.variantId }] : [];
    });

    return {
      id: product.id,
      slug: product.slug,
      title: product.title,
      description: product.description,
      descriptionHtml: product.descriptionHtml,
      metaTitle: product.metaTitle,
      metaDescription: product.metaDescription,
      brand: product.brand,
      categories: product.categories
        .map((link) => ({ slug: link.category.slug, name: link.category.name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      breadcrumbs,
      // The quantity rule is read from the snapshot like the price, so the
      // page offers exactly what the cart will accept.
      minQuantity: firstOffered(variants, snapshots)?.minQuantity ?? product.minOrderQuantity,
      quantityStep: firstOffered(variants, snapshots)?.quantityStep ?? product.orderQuantityStep,
      options: product.optionTypes.map((type) => ({
        name: type.name,
        values: type.values.map((v) => v.value),
      })),
      variants,
      images,
      updatedAt: product.updatedAt.toISOString(),
    };
  }

  /** Root-to-leaf categories for a materialized path like `/wheels/alloy/`. One query. */
  private async categoryTrail(path: string): Promise<Array<{ slug: string; name: string }>> {
    const slugs = path.split('/').filter(Boolean);
    const rows = await this.prisma.category.findMany({
      where: { slug: { in: slugs } },
      select: { slug: true, name: true },
    });
    const bySlug = new Map(rows.map((row) => [row.slug, row]));
    return slugs.flatMap((slug) => {
      const row = bySlug.get(slug);
      return row ? [row] : [];
    });
  }

  // -------------------------------------------------------------------------
  // Categories, collections, navigation, sitemap
  // -------------------------------------------------------------------------

  async getCategory(slug: string): Promise<StorefrontCategory> {
    const category = await this.prisma.category.findUnique({
      where: { slug },
      select: {
        slug: true,
        name: true,
        path: true,
        metaTitle: true,
        metaDescription: true,
        children: {
          orderBy: [{ position: 'asc' }, { name: 'asc' }],
          select: { slug: true, name: true },
        },
      },
    });
    if (!category) throw new NotFoundException('Category not found');
    return {
      category: {
        slug: category.slug,
        name: category.name,
        metaTitle: category.metaTitle,
        metaDescription: category.metaDescription,
      },
      breadcrumbs: await this.categoryTrail(category.path),
      children: category.children,
    };
  }

  async getCollection(slug: string): Promise<StorefrontCollection> {
    const collection = await this.prisma.collection.findUnique({
      where: { slug },
      select: {
        slug: true,
        title: true,
        description: true,
        metaTitle: true,
        metaDescription: true,
      },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    return { collection };
  }

  async nav(): Promise<StorefrontNav> {
    const [categories, collections] = await Promise.all([
      this.prisma.category.findMany({
        where: { parentId: null },
        orderBy: [{ position: 'asc' }, { name: 'asc' }],
        select: {
          slug: true,
          name: true,
          children: {
            orderBy: [{ position: 'asc' }, { name: 'asc' }],
            select: { slug: true, name: true },
          },
        },
      }),
      this.prisma.collection.findMany({
        orderBy: [{ position: 'asc' }, { title: 'asc' }],
        select: { slug: true, title: true },
      }),
    ]);
    return { categories, collections };
  }

  /** Every indexable URL's handle and last change. ~1,500 products: one page is fine. */
  async sitemap(): Promise<StorefrontSitemap> {
    const [products, categories, collections] = await Promise.all([
      this.prisma.product.findMany({
        where: this.visibleWhere(),
        orderBy: { slug: 'asc' },
        select: { slug: true, updatedAt: true },
      }),
      this.prisma.category.findMany({
        orderBy: { slug: 'asc' },
        select: { slug: true, updatedAt: true },
      }),
      this.prisma.collection.findMany({
        orderBy: { slug: 'asc' },
        select: { slug: true, updatedAt: true },
      }),
    ]);
    const iso = (rows: Array<{ slug: string; updatedAt: Date }>) =>
      rows.map((row) => ({ slug: row.slug, updatedAt: row.updatedAt.toISOString() }));
    return { products: iso(products), categories: iso(categories), collections: iso(collections) };
  }
}

function firstOffered(
  variants: Array<{ id: string; status: string }>,
  snapshots: Map<string, AvailabilitySnapshot>,
): AvailabilitySnapshot | undefined {
  const offered = variants.find((variant) => variant.status !== 'UNAVAILABLE');
  return offered ? snapshots.get(offered.id) : undefined;
}

/** `%` and `_` in a search term are literal characters, not wildcards. */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** ORDER BY for a sort. Constant SQL fragments only: the sort value is an enum. */
function orderBy(sort: string, hasQuery: boolean, inCollection: boolean): Prisma.Sql {
  switch (sort) {
    case 'relevance':
      return hasQuery ? Prisma.sql`m.rank DESC` : Prisma.sql`m.published_at DESC`;
    case 'newest':
      return Prisma.sql`m.published_at DESC`;
    case 'price-asc':
      return Prisma.sql`m.min_price ASC`;
    case 'price-desc':
      return Prisma.sql`m.min_price DESC`;
    case 'title':
      return Prisma.sql`m.title ASC`;
    case 'featured':
    default:
      return inCollection
        ? Prisma.sql`m.position ASC NULLS LAST, m.published_at DESC`
        : Prisma.sql`m.published_at DESC`;
  }
}

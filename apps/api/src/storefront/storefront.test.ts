import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import {
  storefrontCategorySchema,
  storefrontCollectionSchema,
  storefrontNavSchema,
  storefrontProductDetailSchema,
  storefrontProductListSchema,
  storefrontSitemapSchema,
} from '@pgautohub/shared';
import { createHarness, http, resetTestRedis, RUN_TOKEN, type Harness } from '../../test/harness';
import { ADDRESS, createSellable, ensureTestRate } from '../../test/checkout-fixtures';
import { AvailabilityService } from '../inventory/availability.service';

/**
 * M8 exit criteria for the storefront read API:
 *   - only ACTIVE, published products are visible; listings need an offer;
 *   - status and price come only from the availability snapshot (one truth),
 *     and an UNAVAILABLE variant never shows a price;
 *   - nothing internal leaks (cost, supplier, warehouse, stock counts);
 *   - category subtrees, collections, brand facets, sorting and search work;
 *   - constant query counts on listing, detail, nav and sitemap (N+1 = fail);
 *   - the placing shopper gets the order-status path for the payment return.
 */

let h: Harness;
let availability: AvailabilityService;
let locationId: string;
const createdRates: string[] = [];

const T = RUN_TOKEN; // lowercase digits, hyphen, hex: valid inside a handle
let seq = 0;
const next = () => (seq += 1);

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  availability = h.app.get(AvailabilityService);
  const location = await h.prisma.location.create({
    data: { code: `SF-${T}`, name: `Storefront warehouse ${T}` },
  });
  locationId = location.id;
});

beforeEach(async () => {
  await resetTestRedis(h.redis);
});

afterAll(async () => {
  await h.prisma.shippingRate.deleteMany({ where: { id: { in: createdRates } } });
  await h.close();
});

const api = () => http(h.app);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface VariantSpec {
  priceMinor: number;
  stock: number;
  costMinor?: number;
  compareAtMinor?: number;
  options?: Record<string, string>;
}

interface ProductSpec {
  title?: string;
  description?: string;
  status?: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  publishedAt?: Date | null;
  minQuantity?: number;
  quantityStep?: number;
  brandId?: string;
  categoryIds?: string[];
  variants?: VariantSpec[];
  images?: number;
  refresh?: boolean;
}

async function createBrand(name: string) {
  const n = next();
  return h.prisma.brand.create({ data: { name: `${name} ${n}`, slug: `sf-brand-${T}-${n}` } });
}

async function createCategory(name: string, parent?: { id: string; path: string }) {
  const slug = `sf-cat-${T}-${next()}`;
  return h.prisma.category.create({
    data: {
      name,
      slug,
      parentId: parent?.id ?? null,
      path: `${parent?.path ?? '/'}${slug}/`,
    },
  });
}

async function createImage(productId: string, position: number, ready = true) {
  const n = next();
  const checksum = `${T}-${n}`.padEnd(16, '0');
  const asset = await h.prisma.mediaAsset.create({
    data: {
      storageKey: `originals/sf/${checksum}.jpg`,
      filename: `sf-${n}.jpg`,
      mimeType: 'image/jpeg',
      bytes: 1000,
      width: 2000,
      height: 1500,
      checksum,
      alt: `Image ${n}`,
      status: ready ? 'READY' : 'PENDING',
      derivatives: ready
        ? {
            create: [320, 640, 1024].flatMap((width) =>
              (['webp', 'avif'] as const).map((format) => ({
                format,
                width,
                height: Math.round((width * 3) / 4),
                bytes: 100,
                storageKey: `derivatives/sf/${checksum}-${width}.${format}`,
              })),
            ),
          }
        : undefined,
    },
  });
  await h.prisma.productImage.create({
    data: { productId, mediaAssetId: asset.id, position },
  });
}

async function createProduct(spec: ProductSpec = {}) {
  const n = next();
  const title = spec.title ?? `Storefront Wheel ${T} ${n}`;
  const status = spec.status ?? 'ACTIVE';
  const product = await h.prisma.product.create({
    data: {
      title,
      slug: `sf-product-${T}-${n}`,
      description: spec.description ?? null,
      status,
      publishedAt:
        spec.publishedAt === undefined
          ? status === 'ACTIVE'
            ? new Date(Date.now() - 60_000)
            : null
          : spec.publishedAt,
      minOrderQuantity: spec.minQuantity ?? 1,
      orderQuantityStep: spec.quantityStep ?? 1,
      brandId: spec.brandId ?? null,
      categories: spec.categoryIds
        ? { create: spec.categoryIds.map((categoryId) => ({ categoryId })) }
        : undefined,
    },
  });

  const specs = spec.variants ?? [{ priceMinor: 19_999, stock: 10 }];
  const optionNames = [...new Set(specs.flatMap((v) => Object.keys(v.options ?? {})))];
  const valueIds = new Map<string, string>();
  for (const [position, name] of optionNames.entries()) {
    const type = await h.prisma.productOptionType.create({
      data: { productId: product.id, name, position },
    });
    const values = [...new Set(specs.map((v) => v.options?.[name]).filter(Boolean))] as string[];
    for (const [i, value] of values.entries()) {
      const row = await h.prisma.productOptionValue.create({
        data: { optionTypeId: type.id, value, position: i },
      });
      valueIds.set(`${name}=${value}`, row.id);
    }
  }

  const variantIds: string[] = [];
  for (const [i, v] of specs.entries()) {
    const variant = await h.prisma.variant.create({
      data: {
        productId: product.id,
        sku: `SF-${T}-${n}-${i}`,
        mpn: `MPN-${T}-${n}-${i}`,
        priceMinor: v.priceMinor,
        compareAtMinor: v.compareAtMinor ?? null,
        costMinor: v.costMinor ?? 7_777,
        position: i,
        inventoryItem: {
          create: { tracked: true, levels: { create: { locationId, onHand: v.stock } } },
        },
        optionValues: {
          create: Object.entries(v.options ?? {}).map(([name, value]) => ({
            optionValueId: valueIds.get(`${name}=${value}`)!,
          })),
        },
      },
    });
    variantIds.push(variant.id);
  }
  for (let i = 0; i < (spec.images ?? 0); i++) await createImage(product.id, i);
  if (spec.refresh ?? true) await availability.refresh({ productIds: [product.id] });
  return { ...product, variantIds };
}

function countQueries<T>(run: () => Promise<T>): Promise<{ n: number; result: T }> {
  let n = 0;
  const off = h.prisma.onQuery((e) => {
    if (!/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query)) n += 1;
  });
  return run().then(
    (result) => {
      off();
      return { n, result };
    },
    (err: unknown) => {
      off();
      throw err;
    },
  );
}

const listing = (res: Response) => storefrontProductListSchema.parse(res.body);
const slugsOf = (res: Response) => listing(res).items.map((item) => item.slug);

// ---------------------------------------------------------------------------

describe('visibility', () => {
  it('shows only ACTIVE products published in the past, in listings, pages and the sitemap', async () => {
    const category = await createCategory('Visibility');
    const ids = { categoryIds: [category.id] };
    const live = await createProduct(ids);
    const draft = await createProduct({ ...ids, status: 'DRAFT' });
    const archived = await createProduct({ ...ids, status: 'ARCHIVED' });
    const future = await createProduct({ ...ids, publishedAt: new Date(Date.now() + 86_400_000) });
    const unpublished = await createProduct({ ...ids, publishedAt: null });

    const list = await api()
      .get(`/api/v1/storefront/products?category=${category.slug}`)
      .expect(200);
    expect(slugsOf(list)).toEqual([live.slug]);

    await api().get(`/api/v1/storefront/products/${live.slug}`).expect(200);
    for (const hidden of [draft, archived, future, unpublished]) {
      await api().get(`/api/v1/storefront/products/${hidden.slug}`).expect(404);
    }

    const sitemap = storefrontSitemapSchema.parse(
      (await api().get('/api/v1/storefront/sitemap').expect(200)).body,
    );
    const mapped = new Set(sitemap.products.map((p) => p.slug));
    expect(mapped.has(live.slug)).toBe(true);
    for (const hidden of [draft, archived, future, unpublished]) {
      expect(mapped.has(hidden.slug)).toBe(false);
    }
    expect(sitemap.categories.map((c) => c.slug)).toContain(category.slug);
  });

  it('keeps a never-refreshed product out of listings and shows it with no price (never $0)', async () => {
    const category = await createCategory('Unrefreshed');
    const product = await createProduct({ categoryIds: [category.id], refresh: false });

    const list = await api()
      .get(`/api/v1/storefront/products?category=${category.slug}`)
      .expect(200);
    expect(listing(list).items).toEqual([]);

    const page = storefrontProductDetailSchema.parse(
      (await api().get(`/api/v1/storefront/products/${product.slug}`).expect(200)).body,
    );
    expect(page.variants).toEqual([
      expect.objectContaining({ status: 'UNAVAILABLE', priceMinor: null, compareAtMinor: null }),
    ]);
  });
});

describe('one truth: the availability snapshot', () => {
  it('shows the snapshot price until a refresh, then the new one, on card and page alike', async () => {
    const category = await createCategory('Snapshot');
    const product = await createProduct({
      categoryIds: [category.id],
      variants: [{ priceMinor: 10_000, stock: 8 }],
    });
    await h.prisma.variant.update({
      where: { id: product.variantIds[0]! },
      data: { priceMinor: 12_500 },
    });

    const read = async () => {
      const list = listing(
        await api().get(`/api/v1/storefront/products?category=${category.slug}`).expect(200),
      );
      const page = storefrontProductDetailSchema.parse(
        (await api().get(`/api/v1/storefront/products/${product.slug}`).expect(200)).body,
      );
      return { card: list.items[0]!.priceFromMinor, page: page.variants[0]!.priceMinor };
    };

    expect(await read()).toEqual({ card: 10_000, page: 10_000 });
    await availability.refresh({ productIds: [product.id] });
    expect(await read()).toEqual({ card: 12_500, page: 12_500 });
  });

  it('follows stock through the snapshot: sold out is OUT_OF_STOCK and drops out of inStock=1', async () => {
    const category = await createCategory('Stock');
    const product = await createProduct({ categoryIds: [category.id] });
    const level = await h.prisma.inventoryLevel.findFirstOrThrow({
      where: { inventoryItem: { variantId: product.variantIds[0]! } },
    });
    await h.prisma.inventoryLevel.update({ where: { id: level.id }, data: { onHand: 0 } });

    // No refresh yet: the page still says what the snapshot says.
    let page = await api().get(`/api/v1/storefront/products/${product.slug}`).expect(200);
    expect(page.body.variants[0].status).toBe('IN_STOCK');

    await availability.refresh({ productIds: [product.id] });
    page = await api().get(`/api/v1/storefront/products/${product.slug}`).expect(200);
    expect(page.body.variants[0]).toMatchObject({ status: 'OUT_OF_STOCK', priceMinor: 19_999 });

    const all = await api()
      .get(`/api/v1/storefront/products?category=${category.slug}`)
      .expect(200);
    expect(listing(all).items[0]).toMatchObject({ slug: product.slug, status: 'OUT_OF_STOCK' });
    const inStock = await api()
      .get(`/api/v1/storefront/products?category=${category.slug}&inStock=1`)
      .expect(200);
    expect(listing(inStock).items).toEqual([]);
  });

  it('treats three wheels left as out of stock and carries the 4/4 rule to the page', async () => {
    const product = await createProduct({
      minQuantity: 4,
      quantityStep: 4,
      variants: [{ priceMinor: 25_000, stock: 3 }],
    });
    const page = storefrontProductDetailSchema.parse(
      (await api().get(`/api/v1/storefront/products/${product.slug}`).expect(200)).body,
    );
    expect(page).toMatchObject({ minQuantity: 4, quantityStep: 4 });
    expect(page.variants[0]!.status).toBe('OUT_OF_STOCK');
  });
});

describe('nothing internal leaks', () => {
  it('returns no cost, supplier, warehouse or stock-count fields', async () => {
    const category = await createCategory('Leak');
    const product = await createProduct({
      categoryIds: [category.id],
      variants: [{ priceMinor: 20_000, stock: 37, costMinor: 13_579 }],
    });
    const bodies = [
      (await api().get(`/api/v1/storefront/products/${product.slug}`).expect(200)).text,
      (await api().get(`/api/v1/storefront/products?category=${category.slug}`).expect(200)).text,
    ];
    for (const body of bodies) {
      expect(body).not.toMatch(/cost|supplier|location|onHand|reserved|availableQuantity/i);
      expect(body).not.toContain('13579');
      expect(body).not.toContain(`SF-${T}"`); // the warehouse code
      expect(body).not.toContain('"37"');
      expect(body).not.toMatch(/[:,]37[,}]/);
    }
  });
});

describe('categories, collections, brands, sorting', () => {
  it('lists a category with its whole subtree and builds breadcrumbs from the path', async () => {
    const root = await createCategory('Wheels');
    const child = await createCategory('Forged', root);
    const inRoot = await createProduct({ categoryIds: [root.id] });
    const inChild = await createProduct({ categoryIds: [root.id, child.id] });

    const rootList = await api()
      .get(`/api/v1/storefront/products?category=${root.slug}`)
      .expect(200);
    expect(new Set(slugsOf(rootList))).toEqual(new Set([inRoot.slug, inChild.slug]));
    const childList = await api()
      .get(`/api/v1/storefront/products?category=${child.slug}`)
      .expect(200);
    expect(slugsOf(childList)).toEqual([inChild.slug]);

    const category = storefrontCategorySchema.parse(
      (await api().get(`/api/v1/storefront/categories/${child.slug}`).expect(200)).body,
    );
    expect(category.breadcrumbs.map((c) => c.slug)).toEqual([root.slug, child.slug]);
    const rootCategory = storefrontCategorySchema.parse(
      (await api().get(`/api/v1/storefront/categories/${root.slug}`).expect(200)).body,
    );
    expect(rootCategory.children).toEqual([{ slug: child.slug, name: 'Forged' }]);

    const page = storefrontProductDetailSchema.parse(
      (await api().get(`/api/v1/storefront/products/${inChild.slug}`).expect(200)).body,
    );
    expect(page.breadcrumbs.map((c) => c.slug)).toEqual([root.slug, child.slug]);

    await api().get(`/api/v1/storefront/categories/sf-missing-${T}`).expect(404);

    const nav = storefrontNavSchema.parse(
      (await api().get('/api/v1/storefront/nav').expect(200)).body,
    );
    expect(nav.categories.find((c) => c.slug === root.slug)?.children).toEqual([
      { slug: child.slug, name: 'Forged' },
    ]);
  });

  it('orders a collection by its curated position by default', async () => {
    const a = await createProduct();
    const b = await createProduct();
    const c = await createProduct();
    const slug = `sf-collection-${T}-${next()}`;
    await h.prisma.collection.create({
      data: {
        title: 'Staff picks',
        slug,
        products: {
          create: [
            { productId: b.id, position: 0 },
            { productId: c.id, position: 1 },
            { productId: a.id, position: 2 },
          ],
        },
      },
    });

    const list = await api().get(`/api/v1/storefront/products?collection=${slug}`).expect(200);
    expect(slugsOf(list)).toEqual([b.slug, c.slug, a.slug]);
    const meta = storefrontCollectionSchema.parse(
      (await api().get(`/api/v1/storefront/collections/${slug}`).expect(200)).body,
    );
    expect(meta.collection.title).toBe('Staff picks');
  });

  it('filters by brand, counts brand facets without that filter, and sorts by price', async () => {
    const category = await createCategory('Brands');
    const apex = await createBrand('Apex');
    const vossen = await createBrand('Vossen');
    const cheap = await createProduct({
      categoryIds: [category.id],
      brandId: apex.id,
      variants: [{ priceMinor: 9_000, stock: 5 }],
    });
    const mid = await createProduct({
      categoryIds: [category.id],
      brandId: apex.id,
      variants: [
        { priceMinor: 30_000, stock: 5, options: { Size: '20' } },
        { priceMinor: 15_000, stock: 5, options: { Size: '18' } },
      ],
    });
    const dear = await createProduct({
      categoryIds: [category.id],
      brandId: vossen.id,
      variants: [{ priceMinor: 40_000, stock: 5, compareAtMinor: 45_000 }],
    });

    const filtered = listing(
      await api()
        .get(`/api/v1/storefront/products?category=${category.slug}&brand=${apex.slug}`)
        .expect(200),
    );
    expect(new Set(filtered.items.map((i) => i.slug))).toEqual(new Set([cheap.slug, mid.slug]));
    expect(filtered.total).toBe(2);
    expect(filtered.facets.brands).toEqual([
      { slug: apex.slug, name: apex.name, count: 2 },
      { slug: vossen.slug, name: vossen.name, count: 1 },
    ]);

    const asc = await api()
      .get(`/api/v1/storefront/products?category=${category.slug}&sort=price-asc`)
      .expect(200);
    expect(slugsOf(asc)).toEqual([cheap.slug, mid.slug, dear.slug]);
    const desc = await api()
      .get(`/api/v1/storefront/products?category=${category.slug}&sort=price-desc`)
      .expect(200);
    expect(slugsOf(desc)).toEqual([dear.slug, mid.slug, cheap.slug]);

    const midCard = listing(asc).items[1]!;
    expect(midCard).toMatchObject({ priceFromMinor: 15_000, priceToMinor: 30_000 });
    expect(listing(asc).items[2]).toMatchObject({ compareAtMinor: 45_000 });
  });

  it('pages, and reports the total past the last page', async () => {
    const category = await createCategory('Paging');
    for (let i = 0; i < 3; i++) await createProduct({ categoryIds: [category.id] });
    const first = listing(
      await api()
        .get(`/api/v1/storefront/products?category=${category.slug}&perPage=2`)
        .expect(200),
    );
    expect(first).toMatchObject({ total: 3, page: 1, perPage: 2 });
    expect(first.items).toHaveLength(2);
    const beyond = listing(
      await api()
        .get(`/api/v1/storefront/products?category=${category.slug}&perPage=2&page=5`)
        .expect(200),
    );
    expect(beyond).toMatchObject({ total: 3, items: [] });
  });
});

describe('search (Postgres FTS + trigram)', () => {
  it('finds products by title words, stems, SKU and MPN, case-insensitively', async () => {
    const category = await createCategory('Search');
    const ids = { categoryIds: [category.id] };
    const forged = await createProduct({ ...ids, title: 'Monoblock Forged Wheel' });
    const wax = await createProduct({
      ...ids,
      title: 'Carnauba Paste',
      description: 'A hand wax for deep gloss.',
    });

    const search = (q: string) =>
      api()
        .get(`/api/v1/storefront/products?category=${category.slug}&q=${encodeURIComponent(q)}`)
        .expect(200);

    expect(slugsOf(await search('forged'))).toEqual([forged.slug]);
    expect(slugsOf(await search('waxes'))).toEqual([wax.slug]); // stemmed, from the description
    expect(slugsOf(await search('monobl'))).toEqual([forged.slug]); // substring
    expect(slugsOf(await search(`sf-${T}-${seq - 1}-0`))).toEqual([forged.slug]); // SKU
    expect(slugsOf(await search(`mpn-${T}-${seq}-0`.toUpperCase()))).toEqual([wax.slug]); // MPN
    expect(slugsOf(await search('%'))).toEqual([]); // a literal %, not a wildcard
    expect(slugsOf(await search('"unclosed quote'))).toEqual([]); // websearch syntax never errors
  });
});

describe('boundary validation', () => {
  it.each([
    'perPage=49',
    'page=0',
    'sort=cheapest',
    'priceMinor=1',
    `q=${'x'.repeat(101)}`,
    'category=Not%20A%20Slug',
  ])('refuses ?%s with 400', async (query) => {
    await api().get(`/api/v1/storefront/products?${query}`).expect(400);
  });

  it('refuses a malformed product handle with 400 and an unknown one with 404', async () => {
    await api().get('/api/v1/storefront/products/Bad_Handle').expect(400);
    await api().get(`/api/v1/storefront/products/sf-missing-${T}`).expect(404);
    await api().get(`/api/v1/storefront/collections/sf-missing-${T}`).expect(404);
  });
});

describe('images', () => {
  it('serves derivatives only, mid-size WebP as src, and skips assets still processing', async () => {
    const product = await createProduct({ images: 1 });
    await createImage(product.id, 5, false);
    const page = storefrontProductDetailSchema.parse(
      (await api().get(`/api/v1/storefront/products/${product.slug}`).expect(200)).body,
    );
    expect(page.images).toHaveLength(1);
    const image = page.images[0]!;
    expect(image.src).toMatch(/derivatives\/sf\/.+-640\.webp$/);
    expect(image.srcSet.webp?.split(', ')).toHaveLength(3);
    expect(image.srcSet.avif).toMatch(/-320\.avif 320w/);
    expect(JSON.stringify(page)).not.toContain('originals/');
  });
});

describe('query counts (no N+1)', () => {
  it('lists 2 products with the same number of queries as 8 (each with variants and images)', async () => {
    const category = await createCategory('Counts');
    const spec = () => ({
      categoryIds: [category.id],
      images: 2,
      variants: [
        { priceMinor: 10_000, stock: 4, options: { Size: '18' } },
        { priceMinor: 12_000, stock: 4, options: { Size: '19' } },
        { priceMinor: 14_000, stock: 0, options: { Size: '20' } },
      ],
    });
    for (let i = 0; i < 2; i++) await createProduct(spec());
    const url = `/api/v1/storefront/products?category=${category.slug}&perPage=48`;
    const small = await countQueries(() => api().get(url).expect(200));
    for (let i = 0; i < 6; i++) await createProduct(spec());
    const large = await countQueries(() => api().get(url).expect(200));

    expect(listing(large.result).items).toHaveLength(8);
    expect(large.n).toBe(small.n);
    expect(small.n).toBeLessThanOrEqual(8);
  });

  it('renders a product page with 1 variant in the same number of queries as with 6', async () => {
    const root = await createCategory('Counts root');
    const leaf = await createCategory('Counts leaf', root);
    const one = await createProduct({
      categoryIds: [root.id, leaf.id],
      images: 1,
      variants: [{ priceMinor: 10_000, stock: 4, options: { Size: '18', Finish: 'Gloss' } }],
    });
    const six = await createProduct({
      categoryIds: [root.id, leaf.id],
      images: 4,
      variants: Array.from({ length: 6 }, (_, i) => ({
        priceMinor: 10_000 + i,
        stock: i,
        options: { Size: `${17 + i}`, Finish: i % 2 ? 'Gloss' : 'Matte' },
      })),
    });
    const a = await countQueries(() =>
      api().get(`/api/v1/storefront/products/${one.slug}`).expect(200),
    );
    const b = await countQueries(() =>
      api().get(`/api/v1/storefront/products/${six.slug}`).expect(200),
    );
    expect(storefrontProductDetailSchema.parse(b.result.body).variants).toHaveLength(6);
    expect(b.n).toBe(a.n);
    // One statement per relation level: product, brand, categories (+ trail),
    // option types and values, variants and their option links, images,
    // assets, derivatives, and the availability snapshot.
    expect(a.n).toBeLessThanOrEqual(16);
  });

  it('serves nav, sitemap and a category page in a few fixed queries', async () => {
    const root = await createCategory('Counts nav');
    await createCategory('Counts nav child', root);
    for (const url of [
      '/api/v1/storefront/nav',
      '/api/v1/storefront/sitemap',
      `/api/v1/storefront/categories/${root.slug}`,
    ]) {
      const { n } = await countQueries(() => api().get(url).expect(200));
      expect(n, url).toBeLessThanOrEqual(5);
    }
  });
});

describe('order-status path for the payment return', () => {
  it('is given to the placing shopper and opens the order-status page', async () => {
    const rate = await ensureTestRate(h.prisma);
    createdRates.push(rate.id);
    const item = await createSellable(h.prisma, availability, { stock: [5], priceMinor: 5_000 });
    const added = await api()
      .post('/api/v1/carts/current/lines')
      .send({ variantId: item.variantId, quantity: 1 })
      .expect(200);
    const cookie = (added.headers['set-cookie'] as unknown as string[])
      .find((c) => c.startsWith('pgah_cart='))!
      .split(';')[0]!;
    const started = await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
    const id = started.body.checkout.id as string;
    expect(started.body.checkout.orderStatusPath).toBeNull();
    const ready = await api()
      .patch(`/api/v1/checkouts/${id}`)
      .set('Cookie', cookie)
      .send({ email: 'pat@example.test', shippingAddress: ADDRESS, shippingRateId: rate.id })
      .expect(200);

    const placed = await api()
      .post(`/api/v1/checkouts/${id}/orders`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', `sf-${T}-status-path-key`)
      .send({ expectedTotalMinor: ready.body.checkout.totalMinor })
      .expect(201);
    const statusPath = placed.body.order.statusPath as string;
    expect(statusPath).toMatch(
      new RegExp(`^/orders/status/${placed.body.order.id}/[A-Za-z0-9_-]{43}$`),
    );

    const view = await api().get(`/api/v1/checkouts/${id}`).set('Cookie', cookie).expect(200);
    expect(view.body.checkout.orderStatusPath).toBe(statusPath);

    const [, , , orderId, token] = statusPath.split('/');
    const status = await api().get(`/api/v1/order-status/${orderId}/${token}`).expect(200);
    expect(status.body).toMatchObject({ id: orderId, status: 'PENDING' });

    // Another shopper can't read the checkout, so can't learn the path.
    await api().get(`/api/v1/checkouts/${id}`).expect(404);
  });
});

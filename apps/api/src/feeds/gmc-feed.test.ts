import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InvalidJobPayloadError,
  JOB_NAMES,
  QUEUE_NAMES,
  gmcItemListSchema,
  money,
  toDecimalString,
  productJsonLd,
  storefrontProductDetailSchema,
  systemActor,
  type AdminActor,
  type AdminRole,
  type GmcItem,
} from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  RUN_TOKEN,
  type Harness,
} from '../../test/harness';
import { AvailabilityService } from '../inventory/availability.service';
import { QueueService } from '../common/queue.service';
import { StorageService } from '../common/storage.service';
import { JobDispatcherService } from '../jobs/job-dispatcher.service';
import { GmcFeedService } from './gmc-feed.service';

/**
 * M9 exit criteria (ADR 0002: "Feed and product page consume the same
 * availability/pricing service — enforced by test. Pre-publish validation +
 * diff + anomaly warnings."):
 *
 *   - feed price and availability come from AvailabilityService and change in
 *     lockstep with the product page and its JSON-LD, never ahead of them;
 *   - only ACTIVE, published products with an offer are items;
 *   - nothing internal (cost, supplier, warehouse, stock count) is in the feed;
 *   - generation validates, diffs against the served feed, and a mass removal
 *     halts it (the previous feed keeps being served) until an owner/admin
 *     publishes it on purpose; losing the served list fails closed;
 *   - authz on every admin route and in the service; the fetch endpoint needs
 *     Basic auth; job payloads can't grant authority;
 *   - constant query counts while building (N+1 = fail).
 */

const SITE = 'https://shop.test';
const T = RUN_TOKEN;
let seq = 0;
const next = () => (seq += 1);

let h: Harness;
let availability: AvailabilityService;
let feeds: GmcFeedService;
let storage: StorageService;
let locationId: string;
let owner: AdminActor;
const savedEnv = { ...process.env };

beforeAll(async () => {
  process.env.STOREFRONT_URL = SITE;
  h = await createHarness();
  await resetTestRedis(h.redis);
  availability = h.app.get(AvailabilityService);
  feeds = h.app.get(GmcFeedService);
  storage = h.app.get(StorageService);
  const location = await h.prisma.location.create({
    data: { code: `FEEDWH-${T}`, name: `Feed warehouse ${T}` },
  });
  locationId = location.id;
  const admin = await createAdmin(h.prisma, 'OWNER');
  owner = asActor(admin);
  // Feed runs are not an audit trail: the suite starts from "nothing served".
  await h.prisma.feedRun.deleteMany({});
});

beforeEach(async () => {
  await resetTestRedis(h.redis);
});

afterAll(async () => {
  process.env = savedEnv;
  await h.close();
});

const api = () => http(h.app);

function asActor(admin: { id: string; email: string; role: AdminRole }): AdminActor {
  return { type: 'ADMIN', id: admin.id, email: admin.email, role: admin.role };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface ProductSpec {
  status?: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  publishedAt?: Date | null;
  minQuantity?: number;
  variants?: Array<{ priceMinor: number; stock: number; option?: string }>;
  images?: boolean;
  refresh?: boolean;
  supplierCostMinor?: number;
}

async function createImage(productId: string) {
  const n = next();
  const checksum = `feed-${T}-${n}`.padEnd(16, '0');
  const asset = await h.prisma.mediaAsset.create({
    data: {
      storageKey: `originals/feed/${checksum}.jpg`,
      filename: `feed-${n}.jpg`,
      mimeType: 'image/jpeg',
      bytes: 1000,
      width: 2000,
      height: 2000,
      checksum,
      status: 'READY',
      derivatives: {
        create: [640, 2048].flatMap((width) =>
          (['webp', 'avif'] as const).map((format) => ({
            format,
            width,
            height: width,
            bytes: 100,
            storageKey: `derivatives/feed/${checksum}-${width}.${format}`,
          })),
        ),
      },
    },
  });
  await h.prisma.productImage.create({ data: { productId, mediaAssetId: asset.id, position: 0 } });
}

async function createProduct(spec: ProductSpec = {}) {
  const n = next();
  const status = spec.status ?? 'ACTIVE';
  const variants = spec.variants ?? [{ priceMinor: 25_000, stock: 8 }];
  const product = await h.prisma.product.create({
    data: {
      title: `Feed Wheel ${T} ${n}`,
      slug: `feed-product-${T}-${n}`,
      description: `A wheel for the feed test ${n}.`,
      status,
      publishedAt:
        spec.publishedAt === undefined
          ? status === 'ACTIVE'
            ? new Date(Date.now() - 60_000)
            : null
          : spec.publishedAt,
      minOrderQuantity: spec.minQuantity ?? 1,
      orderQuantityStep: spec.minQuantity ?? 1,
    },
  });
  const type =
    variants.length > 1
      ? await h.prisma.productOptionType.create({ data: { productId: product.id, name: 'Finish' } })
      : null;
  const variantIds: string[] = [];
  const skus: string[] = [];
  for (const [i, v] of variants.entries()) {
    const value = type
      ? await h.prisma.productOptionValue.create({
          data: { optionTypeId: type.id, value: v.option ?? `Finish ${i}`, position: i },
        })
      : null;
    const sku = `FEED-${T}-${n}-${i}`;
    const variant = await h.prisma.variant.create({
      data: {
        productId: product.id,
        sku,
        mpn: `FMPN-${T}-${n}-${i}`,
        priceMinor: v.priceMinor,
        costMinor: 791_919,
        position: i,
        inventoryItem: {
          create: { tracked: true, levels: { create: { locationId, onHand: v.stock } } },
        },
        optionValues: value ? { create: { optionValueId: value.id } } : undefined,
      },
    });
    variantIds.push(variant.id);
    skus.push(sku);
  }
  if (spec.images ?? true) await createImage(product.id);
  if (spec.refresh ?? true) await availability.refresh({ productIds: [product.id] });
  return { ...product, variantIds, skus };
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

async function itemsFor(productIds: string[]): Promise<GmcItem[]> {
  return (await feeds.collect({ productIds })).items;
}

/** The product page as the storefront renders it, and its JSON-LD offers by SKU. */
async function pageOffers(slug: string) {
  const page = storefrontProductDetailSchema.parse(
    (await api().get(`/api/v1/storefront/products/${slug}`).expect(200)).body,
  );
  const ld = productJsonLd(page, { url: `${SITE}/products/${slug}`, images: [] });
  const offers = (
    ld.offers === undefined ? [] : Array.isArray(ld.offers) ? ld.offers : [ld.offers]
  ) as Array<Record<string, unknown>>;
  return { page, offers: new Map(offers.map((o) => [o.sku as string, o])) };
}

const decimal = (minor: number) => toDecimalString(money(minor));

// ---------------------------------------------------------------------------

describe('one truth: the feed and the product page change together', () => {
  it('agrees with the page and JSON-LD on price, URL and availability, through stock and price changes', async () => {
    const product = await createProduct({
      minQuantity: 4,
      variants: [
        { priceMinor: 25_000, stock: 8, option: 'Gloss Black' },
        { priceMinor: 27_500, stock: 0, option: 'Silver' },
      ],
    });
    const [black, silver] = product.skus as [string, string];

    const compare = async () => {
      const items = new Map((await itemsFor([product.id])).map((item) => [item.id, item]));
      const { offers } = await pageOffers(product.slug);
      for (const sku of [black, silver]) {
        const item = items.get(sku)!;
        const offer = offers.get(sku)!;
        expect(offer.price).toBe(decimal(item.priceMinor));
        expect(offer.url).toBe(item.link);
        expect(offer.availability).toBe(
          item.availability === 'in_stock'
            ? 'https://schema.org/InStock'
            : 'https://schema.org/OutOfStock',
        );
      }
      return Object.fromEntries(
        [...items].map(([sku, item]) => [sku, [item.availability, item.priceMinor]]),
      );
    };

    // A set of 4: the advertised price is the set price, on both.
    expect(await compare()).toEqual({
      [black]: ['in_stock', 100_000],
      [silver]: ['out_of_stock', 110_000],
    });

    // Stock and price move in the database. Until the refresh job runs,
    // page and feed both keep saying what the snapshot says…
    const level = await h.prisma.inventoryLevel.findFirstOrThrow({
      where: { inventoryItem: { variantId: product.variantIds[0]! } },
    });
    await h.prisma.inventoryLevel.update({ where: { id: level.id }, data: { onHand: 3 } });
    await h.prisma.variant.update({
      where: { id: product.variantIds[1]! },
      data: { priceMinor: 26_000 },
    });
    expect(await compare()).toEqual({
      [black]: ['in_stock', 100_000],
      [silver]: ['out_of_stock', 110_000],
    });

    // …and after it, both say the new thing. Three wheels left is not a set.
    await availability.refresh({ productIds: [product.id] });
    expect(await compare()).toEqual({
      [black]: ['out_of_stock', 100_000],
      [silver]: ['out_of_stock', 104_000],
    });
  });

  it('reads price and availability only through AvailabilityService.forVariants', async () => {
    const product = await createProduct();
    const spy = vi.spyOn(availability, 'forVariants');
    try {
      await itemsFor([product.id]);
      expect(spy).toHaveBeenCalledWith(expect.arrayContaining(product.variantIds));
    } finally {
      spy.mockRestore();
    }
    // And nothing in the feed module reads stock, snapshots, costs or
    // variant prices for itself.
    const dir = __dirname;
    for (const file of readdirSync(dir).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
    )) {
      const source = readFileSync(join(dir, file), 'utf8');
      for (const forbidden of [
        'variantAvailability',
        'inventoryLevel',
        'costMinor',
        'priceMinor: true',
        'supplierProduct',
      ]) {
        expect(`${file}: ${source.includes(forbidden)}`).toBe(`${file}: false`);
      }
    }
  });
});

describe('visibility', () => {
  it('lists only ACTIVE products published in the past with an offer', async () => {
    const visible = await createProduct();
    const draft = await createProduct({ status: 'DRAFT' });
    const archived = await createProduct({
      status: 'ARCHIVED',
      publishedAt: new Date(Date.now() - 60_000),
    });
    const scheduled = await createProduct({ publishedAt: new Date(Date.now() + 86_400_000) });
    const unpublished = await createProduct({ publishedAt: null });
    const unrefreshed = await createProduct({ refresh: false });

    const items = await itemsFor(
      [visible, draft, archived, scheduled, unpublished, unrefreshed].map((p) => p.id),
    );
    expect(items.map((item) => item.id)).toEqual(visible.skus);
  });

  it('leaves out a product with no ready image, and reports why', async () => {
    const product = await createProduct({ images: false });
    const built = await feeds.collect({ productIds: [product.id] });
    expect(built.items).toEqual([]);
    expect(built.excludedCount).toBe(1);
    expect(built.issues).toContainEqual({
      sku: product.skus[0],
      severity: 'error',
      code: 'missing_image',
    });
  });
});

describe('nothing internal leaks', () => {
  it('has no cost, supplier, warehouse or stock count in the items or the XML', async () => {
    const supplier = await h.prisma.supplier.create({
      data: { code: `FEEDSUP-${T}`, name: `Secret Supplier ${T}` },
    });
    const product = await createProduct({ variants: [{ priceMinor: 25_000, stock: 9_731 }] });
    await h.prisma.supplierProduct.create({
      data: {
        supplierId: supplier.id,
        variantId: product.variantIds[0]!,
        supplierSku: `S-${T}`,
        costMinor: 812_345,
      },
    });

    await h.prisma.feedRun.deleteMany({});
    const run = await feeds.generate('manual', owner);
    const xml = (await storage.get(run.storageKey!)).toString('utf8');
    const item = (await itemsFor([product.id]))[0]!;
    const own = xml.slice(
      xml.indexOf(`<g:id>${item.id}</g:id>`) - 6,
      xml.indexOf('</item>', xml.indexOf(`<g:id>${item.id}</g:id>`)),
    );
    expect(own).toContain(item.id);
    // The run token is in titles and SKUs; take it out before looking for numbers.
    const scrub = (text: string) => text.split(T).join('');
    for (const leak of [
      '7919.19',
      '791919',
      '8123.45',
      '812345',
      'FEEDWH',
      'Feed warehouse',
      'Secret Supplier',
      '9731',
      'quantity',
    ]) {
      expect(scrub(own)).not.toContain(leak);
      expect(scrub(JSON.stringify(item))).not.toContain(leak);
    }
  });
});

describe('generation: validate, diff, publish or halt', () => {
  it('publishes the first feed, then records UNCHANGED, then publishes a change', async () => {
    await h.prisma.feedRun.deleteMany({});
    const product = await createProduct();

    const first = await feeds.generate('manual', owner);
    expect(first).toMatchObject({ status: 'PUBLISHED', comparedWithId: null });
    expect(first.itemCount).toBeGreaterThan(0);
    const stored = gmcItemListSchema.parse(
      JSON.parse((await storage.get(first.itemsKey!)).toString('utf8')),
    );
    expect(stored.map((item) => item.id)).toContain(product.skus[0]);

    const second = await feeds.generate('schedule', systemActor('test'));
    expect(second).toMatchObject({
      status: 'UNCHANGED',
      comparedWithId: first.id,
      storageKey: null,
    });

    const level = await h.prisma.inventoryLevel.findFirstOrThrow({
      where: { inventoryItem: { variantId: product.variantIds[0]! } },
    });
    await h.prisma.inventoryLevel.update({ where: { id: level.id }, data: { onHand: 0 } });
    await availability.refresh({ productIds: [product.id] });

    const third = await feeds.generate('change', systemActor('test'));
    expect(third).toMatchObject({ status: 'PUBLISHED', comparedWithId: first.id, changedCount: 1 });
    const report = third.report as { diff: { changed: Array<{ id: string; fields: string[] }> } };
    expect(report.diff.changed).toEqual([{ id: product.skus[0], fields: ['availability'] }]);
    expect((await feeds.servedRun())!.id).toBe(third.id);

    const audit = await h.prisma.auditLog.findFirst({
      where: { action: 'feed.published', subjectId: third.id },
    });
    expect(audit).not.toBeNull();
  });

  it('halts a mass removal: the previous feed stays served until an owner publishes on purpose', async () => {
    process.env.STORE_ALERT_EMAIL = 'alerts@example.test';
    await h.prisma.feedRun.deleteMany({});
    // A served feed of items that no longer exist: publishing the new one
    // would delist every one of them.
    const ghost = await servedGhostFeed(40);

    const halted = await feeds.generate('change', systemActor('test'));
    expect(halted.status).toBe('HALTED');
    expect(halted.removedCount).toBe(40);
    // (The shared test database also holds products without images, so an
    // items_excluded warning may ride along; only the removal halts.)
    expect(
      (halted.anomalies as Array<{ kind: string; severity: string }>).filter(
        (x) => x.severity === 'halt',
      ),
    ).toEqual([expect.objectContaining({ kind: 'mass_removal', severity: 'halt' })]);
    expect((await feeds.servedRun())!.id).toBe(ghost.id);
    expect((await feeds.servedFeed())!.xml.toString()).toContain('GHOST-');

    // The operator is told (once a day per kind of problem).
    await vi.waitFor(async () => {
      const alert = await h.prisma.emailOutbox.findFirst({
        where: { kind: 'alert', dedupeKey: { startsWith: 'feed_halted:' } },
      });
      expect(alert).not.toBeNull();
    });

    // STAFF can see it but not publish it.
    const staff = await createAdmin(h.prisma, 'STAFF');
    const staffCookie = await loginAdmin(h.app, staff.email);
    await api().get(`/api/v1/feeds/gmc/runs/${halted.id}`).set('Cookie', staffCookie).expect(200);
    await api()
      .post(`/api/v1/feeds/gmc/runs/${halted.id}/publish`)
      .set('Cookie', staffCookie)
      .expect(403);
    await expect(feeds.acknowledge(asActor(staff), halted.id)).rejects.toThrow(/feed:publish/);

    // The owner publishes it: audited, and it becomes the served feed.
    const ownerCookie = await loginAdmin(h.app, owner.email);
    const res = await api()
      .post(`/api/v1/feeds/gmc/runs/${halted.id}/publish`)
      .set('Cookie', ownerCookie)
      .expect(200);
    expect(res.body).toMatchObject({ status: 'PUBLISHED', acknowledgedBy: owner.email });
    expect((await feeds.servedRun())!.id).toBe(halted.id);
    const audit = await h.prisma.auditLog.findFirst({
      where: { action: 'feed.acknowledged', subjectId: halted.id },
    });
    expect(audit?.after).toMatchObject({ overridden: ['mass_removal'], removedCount: 40 });

    // Publishing twice, or a run that isn't halted, is refused.
    await api()
      .post(`/api/v1/feeds/gmc/runs/${halted.id}/publish`)
      .set('Cookie', ownerCookie)
      .expect(409);
    // And the next build compares with what is now served: nothing to halt.
    expect((await feeds.generate('schedule', systemActor('test'))).status).toBe('UNCHANGED');
  });

  it('refuses to publish a halted run once a newer run exists', async () => {
    await h.prisma.feedRun.deleteMany({});
    await servedGhostFeed(30);
    const older = await feeds.generate('change', systemActor('test'));
    const newer = await feeds.generate('change', systemActor('test'));
    expect([older.status, newer.status]).toEqual(['HALTED', 'HALTED']);
    await expect(feeds.acknowledge(owner, older.id)).rejects.toThrow(/newer feed run/);
    await expect(feeds.acknowledge(owner, 'no-such-run')).rejects.toThrow(/not found/);
  });

  it('fails closed when the served item list is missing: no blind publish', async () => {
    await h.prisma.feedRun.deleteMany({});
    const served = await h.prisma.feedRun.create({
      data: {
        status: 'PUBLISHED',
        trigger: 'manual',
        itemCount: 5,
        storageKey: `feeds/gmc/missing-${T}.xml`,
        itemsKey: `feeds/gmc/missing-${T}.json`,
        publishedAt: new Date(),
      },
    });
    await expect(feeds.generate('change', systemActor('test'))).rejects.toThrow();
    const failed = await h.prisma.feedRun.findFirst({
      where: { status: 'FAILED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(failed).not.toBeNull();
    expect((await feeds.servedRun())!.id).toBe(served.id);
  });

  it('refuses generation to an actor without feed:publish', async () => {
    const staff = await createAdmin(h.prisma, 'STAFF');
    await expect(feeds.generate('manual', asActor(staff))).rejects.toThrow(/feed:publish/);
  });
});

/** Stores a "served" feed of items whose SKUs exist nowhere. */
async function servedGhostFeed(count: number) {
  const base = (await itemsFor([(await createProduct()).id]))[0]!;
  const ghosts: GmcItem[] = Array.from({ length: count }, (_, i) => ({
    ...base,
    id: `GHOST-${T}-${i}`.slice(0, 50),
    itemGroupId: null,
  }));
  const stem = `feeds/gmc/test-ghost-${T}-${next()}`;
  await storage.put(`${stem}.json`, Buffer.from(JSON.stringify(ghosts)), 'application/json');
  await storage.put(
    `${stem}.xml`,
    Buffer.from(`<rss>${ghosts.map((g) => `<g:id>${g.id}</g:id>`).join('')}</rss>`),
    'application/xml',
  );
  return h.prisma.feedRun.create({
    data: {
      status: 'PUBLISHED',
      trigger: 'manual',
      itemCount: count,
      storageKey: `${stem}.xml`,
      itemsKey: `${stem}.json`,
      publishedAt: new Date(),
    },
  });
}

describe('admin routes', () => {
  it('lets OWNER queue a generation, STAFF read runs, FULFILLMENT nothing', async () => {
    const roles = {} as Record<AdminRole, string>;
    for (const role of ['OWNER', 'STAFF', 'FULFILLMENT'] as const) {
      const admin = await createAdmin(h.prisma, role);
      roles[role] = await loginAdmin(h.app, admin.email);
    }
    await api().get('/api/v1/feeds/gmc/runs').expect(401);

    const list = await api()
      .get('/api/v1/feeds/gmc/runs?perPage=5')
      .set('Cookie', roles.STAFF)
      .expect(200);
    expect(list.body).toMatchObject({ page: 1, perPage: 5 });
    expect(JSON.stringify(list.body)).not.toMatch(/storageKey|itemsKey|feeds\/gmc\//);
    await api().get('/api/v1/feeds/gmc/runs').set('Cookie', roles.FULFILLMENT).expect(403);
    await api().get('/api/v1/feeds/gmc/runs?status=NOPE').set('Cookie', roles.STAFF).expect(400);
    await api().get('/api/v1/feeds/gmc/runs?extra=1').set('Cookie', roles.STAFF).expect(400);

    await api().post('/api/v1/feeds/gmc/runs').set('Cookie', roles.STAFF).expect(403);
    const queue = h.app.get(QueueService).queue(QUEUE_NAMES.feeds);
    const res = await api().post('/api/v1/feeds/gmc/runs').set('Cookie', roles.OWNER).expect(202);
    expect(res.body).toEqual({ queued: true });
    const waiting = await queue.getJobs(['waiting', 'delayed']);
    const manual = waiting.find(
      (job) => job.name === JOB_NAMES.generateGmcFeed && job.data.trigger === 'manual',
    );
    expect(manual?.data.actorId).toEqual(expect.any(String));
    await Promise.all(waiting.map((job) => job.remove()));
  });
});

describe('Merchant Center fetch endpoint', () => {
  it('serves the stored XML only with the right Basic credentials', async () => {
    await h.prisma.feedRun.deleteMany({});
    await createProduct();
    const run = await feeds.generate('manual', owner);
    const url = '/api/v1/feeds/gmc.xml';

    delete process.env.GMC_FEED_USERNAME;
    delete process.env.GMC_FEED_PASSWORD;
    await api().get(url).expect(404); // switched off without credentials

    process.env.GMC_FEED_USERNAME = 'merchant-center';
    process.env.GMC_FEED_PASSWORD = 'short';
    await api().get(url).auth('merchant-center', 'short').expect(404); // too weak = off

    process.env.GMC_FEED_PASSWORD = 'a-long-random-feed-password-123';
    const denied = await api().get(url).expect(401);
    expect(denied.headers['www-authenticate']).toMatch(/^Basic/);
    await api().get(url).auth('merchant-center', 'wrong-password-xxxxxxxx').expect(401);
    await api().get(url).auth('someone-else', 'a-long-random-feed-password-123').expect(401);

    const ok = await api()
      .get(url)
      .auth('merchant-center', 'a-long-random-feed-password-123')
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(ok.headers['content-type']).toMatch(/^application\/xml/);
    expect(ok.headers['cache-control']).toBe('no-store');
    const body = ok.body as Buffer;
    expect(body.subarray(0, 60).toString()).toBe(
      (await storage.get(run.storageKey!)).subarray(0, 60).toString(),
    );
    expect(body.equals(await storage.get(run.storageKey!))).toBe(true);
  });
});

describe('queueing', () => {
  it('turns a burst of change events into one delayed generation job', async () => {
    const queue = h.app.get(QueueService).queue(QUEUE_NAMES.feeds);
    await Promise.all((await queue.getJobs(['waiting', 'delayed'])).map((job) => job.remove()));
    const events = h.app.get((await import('../common/domain-events.service')).DomainEventsService);
    for (let i = 0; i < 50; i++) events.emit('availability.changed', { variantIds: [`v-${i}`] });
    events.emit('product.updated', { productId: 'p', handle: 'h', changed: ['title'] });
    await vi.waitFor(async () => {
      expect((await queue.getJobs(['delayed'])).length).toBeGreaterThan(0);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const jobs = await queue.getJobs(['waiting', 'delayed']);
    // One per one-minute window (two if the burst straddled a minute).
    expect(jobs.length).toBeLessThanOrEqual(2);
    expect(jobs.every((job) => job.id?.startsWith('gmc-feed-change-'))).toBe(true);
    expect(jobs[0]!.data).toEqual({ trigger: 'change', actorId: null });
    await Promise.all(jobs.map((job) => job.remove()));
  });

  it('refuses forged job payloads and a deactivated requester', async () => {
    const dispatcher = h.app.get(JobDispatcherService);
    await expect(
      dispatcher.dispatch(JOB_NAMES.generateGmcFeed, {
        trigger: 'manual',
        actorId: null,
        skipHalt: true,
      }),
    ).rejects.toBeInstanceOf(InvalidJobPayloadError);

    const admin = await createAdmin(h.prisma, 'ADMIN');
    await h.prisma.adminUser.update({ where: { id: admin.id }, data: { isActive: false } });
    await expect(
      dispatcher.dispatch(JOB_NAMES.generateGmcFeed, { trigger: 'manual', actorId: admin.id }),
    ).rejects.toThrow(/deactivated/);

    const staff = await createAdmin(h.prisma, 'STAFF');
    await expect(
      dispatcher.dispatch(JOB_NAMES.generateGmcFeed, { trigger: 'manual', actorId: staff.id }),
    ).rejects.toThrow(/feed:publish/);
  });
});

describe('query counts (no N+1)', () => {
  it('builds 2 or 8 products, with variants and images, in the same number of queries', async () => {
    const make = (n: number) =>
      Promise.all(
        Array.from({ length: n }, () =>
          createProduct({
            variants: [
              { priceMinor: 10_000, stock: 5, option: 'A' },
              { priceMinor: 11_000, stock: 5, option: 'B' },
            ],
          }),
        ),
      );
    const small = await make(2);
    const large = await make(8);
    const a = await countQueries(() => feeds.collect({ productIds: small.map((p) => p.id) }));
    const b = await countQueries(() => feeds.collect({ productIds: large.map((p) => p.id) }));
    expect(a.result.items).toHaveLength(4);
    expect(b.result.items).toHaveLength(16);
    expect(b.n).toBe(a.n);
  });
});

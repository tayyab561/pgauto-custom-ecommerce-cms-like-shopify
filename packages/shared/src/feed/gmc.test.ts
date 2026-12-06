import { describe, expect, it } from 'vitest';
import { AVAILABILITY_STATUSES, type AvailabilityStatus } from '../inventory/availability';
import { generateGmcFeedJobSchema, parseJobPayload, JOB_NAMES } from '../jobs';
import type { StorefrontProductDetail } from '../schemas/storefront';
import { productJsonLd } from '../storefront/structured-data';
import {
  FEED_ANOMALY_LIMITS,
  GMC_LIMITS,
  buildGmcItem,
  detectFeedAnomalies,
  diffGmcItems,
  gmcItemSchema,
  isEmptyDiff,
  isValidGtin,
  renderGmcXml,
  xmlText,
  type GmcItem,
  type GmcItemSource,
} from './gmc';

/**
 * M9: the feed's pure core. The API test (apps/api/src/feeds) covers the
 * same rules end to end against the database and the availability snapshot.
 */

const SITE = 'https://shop.test';

function source(
  overrides: {
    product?: Partial<GmcItemSource['product']>;
    variant?: Partial<GmcItemSource['variant']>;
    snapshot?: Partial<GmcItemSource['snapshot']>;
    images?: string[];
  } = {},
): GmcItemSource {
  return {
    siteUrl: SITE,
    product: {
      id: 'p1',
      slug: 'apex-sm-10',
      title: 'Apex SM-10 Wheel',
      description: '<p>Flow-formed &amp; light.</p>',
      brand: 'Apex',
      productType: 'Wheels > Alloy',
      variantCount: 2,
      ...overrides.product,
    },
    variant: {
      id: 'v1',
      sku: 'APX-189',
      gtin: '00012345678905',
      mpn: 'SM10-189',
      optionLabel: '18x9 / Gloss Black',
      ...overrides.variant,
    },
    snapshot: {
      status: 'IN_STOCK',
      priceMinor: 29999,
      currency: 'USD',
      minQuantity: 4,
      ...overrides.snapshot,
    },
    images: overrides.images ?? ['https://cdn.test/a-2048.webp', 'https://cdn.test/b-2048.webp'],
  };
}

function itemOf(src: GmcItemSource, options?: { requireHttps?: boolean }): GmcItem {
  const result = buildGmcItem(src, options);
  if (result.kind !== 'item') throw new Error(`expected an item, got ${result.kind}`);
  return result.item;
}

function codes(src: GmcItemSource, options?: { requireHttps?: boolean }) {
  const result = buildGmcItem(src, options);
  return result.kind === 'not_offered' ? [] : result.issues.map((i) => `${i.severity}:${i.code}`);
}

describe('buildGmcItem', () => {
  it('advertises a set of 4 as a multipack at the set price, linked to the variant', () => {
    const item = itemOf(source());
    expect(item).toEqual({
      id: 'APX-189',
      itemGroupId: 'p1',
      title: 'Apex SM-10 Wheel - 18x9 / Gloss Black (Set of 4)',
      description: 'Flow-formed & light.',
      link: `${SITE}/products/apex-sm-10?variant=v1`,
      imageLink: 'https://cdn.test/a-2048.webp',
      additionalImageLinks: ['https://cdn.test/b-2048.webp'],
      availability: 'in_stock',
      priceMinor: 119_996,
      currency: 'USD',
      multipack: 4,
      brand: 'Apex',
      gtin: '00012345678905',
      mpn: 'SM10-189',
      identifierExists: true,
      condition: 'new',
      productType: 'Wheels > Alloy',
    });
    expect(gmcItemSchema.safeParse(item).success).toBe(true);
  });

  it('a single unit item: unit price, no multipack, no group, canonical link', () => {
    const item = itemOf(
      source({
        product: { variantCount: 1, title: 'Ceramic Wax' },
        snapshot: { minQuantity: 1, priceMinor: 2499 },
      }),
    );
    expect(item).toMatchObject({
      title: 'Ceramic Wax',
      priceMinor: 2499,
      multipack: null,
      itemGroupId: null,
      link: `${SITE}/products/apex-sm-10`,
    });
  });

  it("doesn't repeat 'set of' when the title already says it", () => {
    const item = itemOf(source({ product: { title: 'Lug Nut Set of 4', variantCount: 1 } }));
    expect(item.title).toBe('Lug Nut Set of 4');
  });

  it('maps every availability status the way the JSON-LD does: UNAVAILABLE is no item', () => {
    expect(buildGmcItem(source({ snapshot: { status: 'UNAVAILABLE' } }))).toEqual({
      kind: 'not_offered',
    });
    expect(itemOf(source({ snapshot: { status: 'OUT_OF_STOCK' } })).availability).toBe(
      'out_of_stock',
    );
  });

  it.each([
    ['no image', source({ images: [] }), 'error:missing_image'],
    ['a non-web image', source({ images: ['javascript:alert(1)'] }), 'error:missing_image'],
    ['a zero price', source({ snapshot: { priceMinor: 0 } }), 'error:invalid_price'],
    ['another currency', source({ snapshot: { currency: 'CAD' } }), 'error:unsupported_currency'],
    ['an id over 50 characters', source({ variant: { sku: 'X'.repeat(51) } }), 'error:id_too_long'],
    ['an empty title', source({ product: { title: '   ' } }), 'error:missing_title'],
  ])('excludes an item with %s', (_name, src, code) => {
    const result = buildGmcItem(src);
    expect(result.kind).toBe('excluded');
    expect(codes(src)).toContain(code);
  });

  it('refuses http links and images in production (requireHttps)', () => {
    const src = source({ images: ['http://cdn.test/a.webp'] });
    expect(buildGmcItem(src).kind).toBe('item');
    expect(codes(src, { requireHttps: true })).toEqual(
      expect.arrayContaining(['error:missing_image']),
    );
    expect(codes({ ...source(), siteUrl: 'http://shop.test' }, { requireHttps: true })).toContain(
      'error:invalid_link',
    );
  });

  it('fixes up and reports warnings: missing description, long title, bad GTIN, no identifiers', () => {
    const src = source({
      product: { description: null, brand: null, title: 'W'.repeat(200) },
      variant: { gtin: '00012345678900', mpn: null },
    });
    const item = itemOf(src);
    expect(item.title.length).toBeLessThanOrEqual(GMC_LIMITS.title);
    expect(item.description).toBe('W'.repeat(200));
    expect(item.gtin).toBeNull();
    expect(item.identifierExists).toBe(false);
    expect(codes(src)).toEqual(
      expect.arrayContaining([
        'warning:title_truncated',
        'warning:description_missing',
        'warning:invalid_gtin',
        'warning:no_brand',
        'warning:no_identifiers',
      ]),
    );
  });

  it('has identifiers with brand + MPN and no GTIN', () => {
    const item = itemOf(source({ variant: { gtin: null } }));
    expect(item.identifierExists).toBe(true);
  });

  it('builds items from an allowlist: no cost, supplier, warehouse or stock count can get in', () => {
    const leaky = {
      ...source(),
      snapshot: {
        ...source().snapshot,
        availableQuantity: 37,
        costMinor: 7777,
        locations: [{ code: 'FL-1' }],
      },
      supplier: 'RimSource',
    } as unknown as GmcItemSource;
    const item = itemOf(leaky);
    expect(Object.keys(item).sort()).toEqual(Object.keys(gmcItemSchema.shape).sort());
    const text =
      JSON.stringify(item) + renderGmcXml({ title: 's', link: SITE, description: 'd' }, [item]);
    for (const leak of ['37', '7777', '77.77', 'FL-1', 'RimSource', 'quantity']) {
      expect(text).not.toContain(leak);
    }
  });
});

describe('feed and JSON-LD agree (one truth)', () => {
  // The same product as the page payload, and as the feed sees it.
  const detail: StorefrontProductDetail = {
    id: 'p1',
    slug: 'apex-sm-10',
    title: 'Apex SM-10 Wheel',
    description: null,
    metaTitle: null,
    metaDescription: null,
    brand: { slug: 'apex', name: 'Apex' },
    categories: [],
    breadcrumbs: [],
    minQuantity: 4,
    quantityStep: 4,
    options: [],
    variants: [
      {
        id: 'v1',
        sku: 'APX-189',
        mpn: 'SM10-189',
        gtin: null,
        options: {},
        status: 'IN_STOCK',
        priceMinor: 29999,
        compareAtMinor: null,
        currency: 'USD',
      },
      {
        id: 'v2',
        sku: 'APX-199',
        mpn: null,
        gtin: null,
        options: {},
        status: 'IN_STOCK',
        priceMinor: 31999,
        compareAtMinor: null,
        currency: 'USD',
      },
    ],
    images: [],
    updatedAt: '2026-12-06T00:00:00.000Z',
  };

  it.each(AVAILABILITY_STATUSES)(
    'status %s: same price, URL and availability, or neither',
    (status: AvailabilityStatus) => {
      const page = {
        ...detail,
        variants: detail.variants.map((v) => ({
          ...v,
          status,
          priceMinor: status === 'UNAVAILABLE' ? null : v.priceMinor,
        })),
      };
      const url = `${SITE}/products/${detail.slug}`;
      const ld = productJsonLd(page, { url, images: [] });
      const offers = (
        ld.offers === undefined ? [] : Array.isArray(ld.offers) ? ld.offers : [ld.offers]
      ) as Array<Record<string, unknown>>;

      const items = detail.variants.flatMap((v) => {
        const result = buildGmcItem(
          source({
            product: { id: detail.id, slug: detail.slug, variantCount: 2 },
            variant: { id: v.id, sku: v.sku },
            snapshot: { status, priceMinor: v.priceMinor, currency: 'USD', minQuantity: 4 },
          }),
        );
        return result.kind === 'item' ? [result.item] : [];
      });

      expect(items).toHaveLength(offers.length);
      for (const item of items) {
        const offer = offers.find((o) => o.sku === item.id)!;
        expect(offer).toBeDefined();
        expect(offer.price).toBe(renderPrice(item));
        expect(offer.url).toBe(item.link);
        expect(offer.availability).toBe(
          item.availability === 'in_stock'
            ? 'https://schema.org/InStock'
            : 'https://schema.org/OutOfStock',
        );
        expect((offer.eligibleQuantity as { value: number }).value).toBe(item.multipack);
      }
    },
  );
});

function renderPrice(item: GmcItem): string {
  const xml = renderGmcXml({ title: 's', link: SITE, description: 'd' }, [item]);
  return /<g:price>([\d.]+) USD<\/g:price>/.exec(xml)![1]!;
}

describe('renderGmcXml', () => {
  const channel = { title: 'Shop & Co', link: SITE, description: 'Feed' };

  it('escapes markup and drops characters XML cannot carry', () => {
    const item = itemOf(
      source({
        product: {
          title: 'Bad </g:title><script>x</script> "Wheel" \u0001\u000b',
          variantCount: 1,
        },
      }),
    );
    const xml = renderGmcXml(channel, [item]);
    expect(xml).not.toContain('<script>');
    expect(xml).toContain('&lt;/g:title&gt;&lt;script&gt;');
    expect(xml).toContain('&quot;Wheel&quot;');
    expect(xml.includes('\u0001') || xml.includes('\u000b')).toBe(false);
    expect(xml).toContain('<title>Shop &amp; Co</title>');
    expect(xmlText('a￾b')).toBe('ab');
  });

  it('writes price as a decimal from cents, the multipack, and identifier_exists only when false', () => {
    const xml = renderGmcXml(channel, [itemOf(source())]);
    expect(xml).toContain('<g:price>1199.96 USD</g:price>');
    expect(xml).toContain('<g:multipack>4</g:multipack>');
    expect(xml).not.toContain('identifier_exists');
    const bare = itemOf(source({ variant: { gtin: null, mpn: null } }));
    expect(renderGmcXml(channel, [bare])).toContain(
      '<g:identifier_exists>no</g:identifier_exists>',
    );
  });

  it('is RSS 2.0 in the g: namespace, one <item> per item, sorted so equal input gives equal bytes', () => {
    const a = itemOf(source({ variant: { sku: 'B-2', id: 'v2' } }));
    const b = itemOf(source({ variant: { sku: 'A-1', id: 'v1' } }));
    const xml = renderGmcXml(channel, [a, b]);
    expect(
      xml.startsWith(
        '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">',
      ),
    ).toBe(true);
    expect(xml.match(/<item>/g)).toHaveLength(2);
    expect(xml.indexOf('<g:id>A-1</g:id>')).toBeLessThan(xml.indexOf('<g:id>B-2</g:id>'));
    expect(renderGmcXml(channel, [b, a])).toBe(xml);
  });
});

function mk(id: string, overrides: Partial<GmcItem> = {}): GmcItem {
  return { ...itemOf(source({ variant: { sku: id, id } })), ...overrides };
}

describe('diffGmcItems', () => {
  it('reports added, removed and changed fields, stock-outs and price swings', () => {
    const before = [mk('A'), mk('B'), mk('C'), mk('D')];
    const after = [
      mk('A'),
      mk('B', { availability: 'out_of_stock' }),
      mk('C', { priceMinor: 40_000 }),
      mk('E'),
    ];
    const diff = diffGmcItems(before, after);
    expect(diff.added).toEqual(['E']);
    expect(diff.removed).toEqual(['D']);
    expect(diff.changed).toEqual([
      { id: 'B', fields: ['availability'] },
      { id: 'C', fields: ['priceMinor'] },
    ]);
    expect(diff.unchangedCount).toBe(1);
    expect(diff.wentOutOfStock).toEqual(['B']);
    expect(diff.priceSwings).toEqual([{ id: 'C', fromMinor: 119_996, toMinor: 40_000 }]);
    expect(isEmptyDiff(diff)).toBe(false);
    expect(isEmptyDiff(diffGmcItems(before, before))).toBe(true);
  });

  it('a price move under 50% is not a swing', () => {
    expect(diffGmcItems([mk('A')], [mk('A', { priceMinor: 100_000 })]).priceSwings).toEqual([]);
  });
});

describe('detectFeedAnomalies', () => {
  const items = (n: number, prefix = 'I') =>
    Array.from({ length: n }, (_, i) => mk(`${prefix}${i}`));
  const run = (previous: GmcItem[], next: GmcItem[], excludedCount = 0) =>
    detectFeedAnomalies({
      previousCount: previous.length,
      diff: diffGmcItems(previous, next),
      nextCount: next.length,
      excludedCount,
    });

  it('halts when more than a quarter of the published items would disappear', () => {
    const before = items(20);
    const halted = run(before, before.slice(0, 14)); // 6 of 20 = 30%
    expect(halted).toEqual([expect.objectContaining({ kind: 'mass_removal', severity: 'halt' })]);
    expect(run(before, before.slice(0, 15))).toEqual([]); // 5 of 20 = 25%: not more than
  });

  it('needs at least a few removals before halting a small feed', () => {
    expect(FEED_ANOMALY_LIMITS.removalMinimum).toBe(3);
    expect(run(items(4), items(2))).toEqual([]); // 2 removed: under the minimum
  });

  it('halts when the feed would be emptied, whatever its size', () => {
    expect(run(items(2), [])).toEqual([
      expect.objectContaining({ kind: 'emptied', severity: 'halt' }),
    ]);
  });

  it('never halts the first feed', () => {
    expect(run([], items(3))).toEqual([]);
    expect(run([], [])).toEqual([]);
  });

  it('warns, never halts, on mass stock-outs and price swings: the pages already say the same', () => {
    const before = items(10);
    const after = before.map((item, i) =>
      i < 5
        ? { ...item, availability: 'out_of_stock' as const, priceMinor: item.priceMinor * 3 }
        : item,
    );
    const anomalies = run(before, after);
    expect(anomalies.map((a) => [a.kind, a.severity])).toEqual([
      ['mass_out_of_stock', 'warn'],
      ['price_swings', 'warn'],
    ]);
  });

  it('warns when offered variants were excluded for errors', () => {
    expect(run(items(3), items(3), 2)).toEqual([
      expect.objectContaining({ kind: 'items_excluded', severity: 'warn' }),
    ]);
  });
});

describe('isValidGtin', () => {
  it.each([
    ['00012345678905', true],
    ['012345678905', true],
    ['4006381333931', true],
    ['96385074', true],
    ['00012345678900', false],
    ['12345', false],
    ['abcdefghijkl', false],
  ])('%s → %s', (gtin, valid) => {
    expect(isValidGtin(gtin)).toBe(valid);
  });
});

describe('generate-gmc job payload', () => {
  it('carries only why and who', () => {
    expect(
      parseJobPayload(JOB_NAMES.generateGmcFeed, { trigger: 'manual', actorId: 'a1' }),
    ).toEqual({
      trigger: 'manual',
      actorId: 'a1',
    });
  });

  it.each([
    [{ trigger: 'manual', actorId: 'a1', role: 'OWNER' }],
    [{ trigger: 'manual', actorId: 'a1', force: true }],
    [{ trigger: 'whenever', actorId: null }],
    [{ trigger: 'manual' }],
  ])('refuses %j (a payload can never grant authority or skip the halt)', (payload) => {
    expect(generateGmcFeedJobSchema.safeParse(payload).success).toBe(false);
  });
});

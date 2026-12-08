import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { money, toDecimalString } from '../money';
import { quantityChoices } from '../checkout/rules';
import {
  STOREFRONT_MAX_PER_PAGE,
  storefrontProductDetailSchema,
  storefrontProductsQuerySchema,
  type StorefrontProductDetail,
} from '../schemas/storefront';
import { breadcrumbJsonLd, productJsonLd, serializeJsonLd } from './structured-data';

function detail(overrides: Partial<StorefrontProductDetail> = {}): StorefrontProductDetail {
  return {
    id: 'p1',
    slug: 'apex-sm-10',
    title: 'Apex SM-10 Wheel',
    description: 'Flow-formed.',
    descriptionHtml: '<p>Flow-formed.</p>',
    metaTitle: null,
    metaDescription: null,
    brand: { slug: 'apex', name: 'Apex' },
    categories: [{ slug: 'wheels', name: 'Wheels' }],
    breadcrumbs: [{ slug: 'wheels', name: 'Wheels' }],
    minQuantity: 4,
    quantityStep: 4,
    options: [{ name: 'Size', values: ['18x9', '19x9'] }],
    variants: [
      {
        id: 'v1',
        sku: 'APX-189',
        mpn: 'SM10-189',
        gtin: '00012345678905',
        options: { Size: '18x9' },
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
        options: { Size: '19x9' },
        status: 'OUT_OF_STOCK',
        priceMinor: 31999,
        compareAtMinor: 34999,
        currency: 'USD',
      },
    ],
    images: [],
    updatedAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

describe('toDecimalString', () => {
  it.each([
    [0, '0.00'],
    [5, '0.05'],
    [29, '0.29'],
    [100, '1.00'],
    [29999, '299.99'],
    [123456789, '1234567.89'],
    [-150, '-1.50'],
  ])('%i minor units → %s', (minor, expected) => {
    expect(toDecimalString(money(minor))).toBe(expected);
  });

  it('refuses a fractional amount instead of rounding it', () => {
    expect(() => toDecimalString({ amountMinor: 1.5, currency: 'USD' })).toThrow(TypeError);
  });
});

describe('quantityChoices', () => {
  it('offers only quantities the rule accepts (wheels: 4, 8, 12…)', () => {
    expect(quantityChoices({ minQuantity: 4, quantityStep: 4 }, 5)).toEqual([4, 8, 12, 16, 20]);
    expect(quantityChoices({ minQuantity: 1, quantityStep: 1 }, 3)).toEqual([1, 2, 3]);
    expect(quantityChoices({ minQuantity: 2, quantityStep: 3 }, 3)).toEqual([2, 5, 8]);
  });

  it('never goes past the per-line maximum', () => {
    const choices = quantityChoices({ minQuantity: 4, quantityStep: 4 }, 1000);
    expect(choices.at(-1)).toBe(100);
    expect(choices).toHaveLength(25);
  });
});

describe('storefrontProductsQuerySchema', () => {
  it('fills defaults and treats empty strings from a search form as absent', () => {
    const parsed = storefrontProductsQuerySchema.parse({ q: '  ', brand: '', sort: '' });
    expect(parsed).toEqual({ page: 1, perPage: 24, inStock: false });
  });

  it('reads inStock=1 as a filter', () => {
    expect(storefrontProductsQuerySchema.parse({ inStock: '1' }).inStock).toBe(true);
  });

  it.each([
    [{ perPage: String(STOREFRONT_MAX_PER_PAGE + 1) }],
    [{ page: '0' }],
    [{ sort: 'cheapest' }],
    [{ q: 'x'.repeat(101) }],
    [{ category: '../etc' }],
    [{ inStock: 'yes' }],
    [{ priceMinor: '1' }],
  ])('refuses %j', (query) => {
    expect(storefrontProductsQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe('productJsonLd', () => {
  const url = 'https://shop.test/products/apex-sm-10';

  it('renders one Offer per purchasable variant with the snapshot price and status', () => {
    const ld = productJsonLd(detail(), { url, images: ['https://cdn.test/a.webp'] });
    expect(ld).toMatchObject({
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: 'Apex SM-10 Wheel',
      brand: { '@type': 'Brand', name: 'Apex' },
      image: ['https://cdn.test/a.webp'],
    });
    const offers = ld.offers as Array<Record<string, unknown>>;
    expect(offers).toHaveLength(2);
    expect(offers[0]).toMatchObject({
      sku: 'APX-189',
      // A set of 4 is the smallest purchasable quantity: the offer is the set.
      price: '1199.96',
      priceCurrency: 'USD',
      availability: 'https://schema.org/InStock',
      gtin: '00012345678905',
      url: `${url}?variant=v1`,
      eligibleQuantity: { value: 4, unitCode: 'C62' },
    });
    expect(offers[1]).toMatchObject({
      price: '1279.96',
      availability: 'https://schema.org/OutOfStock',
    });
  });

  it('gives an UNAVAILABLE variant no offer and no price', () => {
    const product = detail();
    product.variants[1] = { ...product.variants[1]!, status: 'UNAVAILABLE', priceMinor: null };
    const ld = productJsonLd(product, { url, images: [] });
    expect(ld.offers).toMatchObject({ sku: 'APX-189' });
    expect(JSON.stringify(ld)).not.toContain('APX-199');
    expect(ld.image).toBeUndefined();
  });

  it('has no offers at all when nothing can be bought', () => {
    const product = detail();
    product.variants = product.variants.map((v) => ({
      ...v,
      status: 'UNAVAILABLE' as const,
      priceMinor: null,
    }));
    expect(productJsonLd(product, { url, images: [] }).offers).toBeUndefined();
  });

  it('puts identifiers on the product and omits eligibleQuantity for a single unit item', () => {
    const product = detail({ minQuantity: 1, quantityStep: 1 });
    product.variants = [product.variants[0]!];
    const ld = productJsonLd(product, { url, images: [] });
    expect(ld).toMatchObject({ sku: 'APX-189', mpn: 'SM10-189', gtin: '00012345678905' });
    expect(ld.offers).toMatchObject({ url });
    expect((ld.offers as Record<string, unknown>).eligibleQuantity).toBeUndefined();
  });

  it('accepts what the schema accepts', () => {
    expect(storefrontProductDetailSchema.safeParse(detail()).success).toBe(true);
  });
});

describe('breadcrumbJsonLd and serializeJsonLd', () => {
  it('numbers the list from 1 and lets the current page omit its URL', () => {
    const ld = breadcrumbJsonLd([
      { name: 'Wheels', url: 'https://shop.test/categories/wheels' },
      { name: 'Apex SM-10' },
    ]);
    expect(ld.itemListElement).toEqual([
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Wheels',
        item: 'https://shop.test/categories/wheels',
      },
      { '@type': 'ListItem', position: 2, name: 'Apex SM-10' },
    ]);
  });

  it('escapes characters that could close the script tag', () => {
    const out = serializeJsonLd({ name: '</script><script>alert(1)</script> & co' });
    expect(out).not.toContain('<');
    expect(out).not.toContain('>');
    expect(JSON.parse(out)).toEqual({ name: '</script><script>alert(1)</script> & co' });
  });
});

describe('browser entry point', () => {
  /** Every module reachable from browser.ts may import only relative files and zod. */
  it('pulls in no Node-only or native module', () => {
    const seen = new Set<string>();
    const external = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/^\s*(?:import|export)[^'"]*from\s+'([^']+)'/gm)) {
        const spec = match[1]!;
        if (spec.startsWith('.')) visit(resolve(dirname(file), `${spec}.ts`));
        else external.add(spec);
      }
    };
    visit(join(__dirname, '..', 'browser.ts'));
    expect([...external]).toEqual(['zod']);
    expect(seen.size).toBeGreaterThan(5);
  });
});

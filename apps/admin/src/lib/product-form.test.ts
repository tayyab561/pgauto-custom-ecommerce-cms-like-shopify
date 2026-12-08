import { describe, expect, it } from 'vitest';
import {
  addTags,
  emptyProductFields,
  htmlToText,
  isBlankHtml,
  plainTextToHtml,
  quickFieldsOf,
  searchPreview,
  toAddVariantPayload,
  toQuickVariantPayload,
  emptyVariantFields,
  optionCombinations,
  productToFields,
  splitOptionValues,
  toCreatePayload,
  toUpdatePayload,
  toVariantUpdatePayload,
  variantToFields,
  type ProductRecord,
} from './product-form';

const fields = (overrides = {}) => ({ ...emptyProductFields(), title: 'Forged 20"', ...overrides });
const variant = (overrides = {}) => ({
  ...emptyVariantFields(),
  sku: 'W-1',
  price: '299.99',
  ...overrides,
});

describe('toCreatePayload', () => {
  it('converts dollars to integer cents with no float rounding', () => {
    const result = toCreatePayload(
      fields(),
      [],
      [variant({ price: '0.29', compareAt: '1,299.10', cost: '0.07' })],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.variants[0]).toMatchObject({
      priceMinor: 29,
      compareAtMinor: 129910,
      costMinor: 7,
    });
  });

  it('refuses more than two decimals or a negative price instead of rounding', () => {
    for (const price of ['19.999', '-5', 'abc', '']) {
      const result = toCreatePayload(fields(), [], [variant({ price })]);
      expect(result.ok, price).toBe(false);
      if (!result.ok) expect(result.errors['variants.0.priceMinor']).toBeTruthy();
    }
  });

  it('sends empty optional fields as null and omits an empty handle', () => {
    const result = toCreatePayload(
      fields({ descriptionHtml: '<p><br></p>', brandId: '', vendor: ' ' }),
      [],
      [variant()],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).not.toHaveProperty('handle');
    expect(result.value.descriptionHtml).toBeNull();
    expect(result.value.brandId).toBeNull();
    expect(result.value.vendor).toBeNull();
    expect(result.value.variants[0]!.costMinor).toBeNull();
  });

  it('carries the sets-of-4 quantity rule', () => {
    const result = toCreatePayload(
      fields({ minOrderQuantity: '4', orderQuantityStep: '4' }),
      [],
      [variant()],
    );
    expect(result.ok && result.value).toMatchObject({ minOrderQuantity: 4, orderQuantityStep: 4 });
  });

  it('keys schema errors like the API (title, handle, variants.N.field)', () => {
    const result = toCreatePayload(
      fields({ title: '', handle: 'Not A Handle' }),
      [],
      [variant({ sku: '' })],
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors)).toEqual(
      expect.arrayContaining(['title', 'handle', 'variants.0.sku']),
    );
  });

  it('requires at least one variant', () => {
    const result = toCreatePayload(fields(), [], []);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.variants).toBeTruthy();
  });

  it('sends option types and each variant’s values in declaration order', () => {
    const result = toCreatePayload(
      fields(),
      [
        { name: 'Size', values: '18", 19", 18"' },
        { name: '', values: '' },
      ],
      [variant({ optionValues: ['19"', 'ignored'] })],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.optionTypes).toEqual([{ name: 'Size', values: ['18"', '19"'] }]);
    expect(result.value.variants[0]!.optionValues).toEqual(['19"']);
  });
});

describe('option helpers', () => {
  it('splits, trims and de-duplicates values', () => {
    expect(splitOptionValues(' Black, Silver ,,Black ')).toEqual(['Black', 'Silver']);
  });

  it('builds every combination in order', () => {
    expect(
      optionCombinations([
        { name: 'Size', values: '18, 19' },
        { name: 'Finish', values: 'Black, Silver' },
      ]),
    ).toEqual([
      ['18', 'Black'],
      ['18', 'Silver'],
      ['19', 'Black'],
      ['19', 'Silver'],
    ]);
  });
});

describe('editing', () => {
  const record: ProductRecord = {
    id: 'p1',
    title: 'Monoblock',
    slug: 'monoblock',
    description: 'Line one\nline two\n\n<Second> & last',
    descriptionHtml: null,
    brandId: 'b1',
    productType: 'Wheels',
    vendor: 'Acme',
    tags: ['forged', 'Gloss'],
    collections: [
      { id: 'col-manual', title: 'Featured', isSmart: false },
      { id: 'col-smart', title: 'Under $500', isSmart: true },
    ],
    images: [],
    status: 'ACTIVE',
    publishedAt: '2026-11-01T15:30:00.000Z',
    metaTitle: null,
    metaDescription: null,
    minOrderQuantity: 4,
    orderQuantityStep: 4,
    categories: [{ id: 'c1', name: 'Wheels' }],
    optionTypes: [],
    variants: [
      {
        id: 'v1',
        sku: 'MB-20',
        priceMinor: 45000,
        compareAtMinor: null,
        costMinor: 30005,
        currency: 'USD',
        weightGrams: 12000,
        barcode: null,
        gtin: '0123456789012',
        mpn: null,
        marginMinor: 14995,
        marginPercent: 33,
        options: [],
      },
    ],
  };

  it('round-trips a product through the form without changing it', () => {
    const result = toUpdatePayload(productToFields(record));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      title: 'Monoblock',
      handle: 'monoblock',
      brandId: 'b1',
      status: 'ACTIVE',
      minOrderQuantity: 4,
      orderQuantityStep: 4,
      categoryIds: ['c1'],
    });
    // datetime-local has minute precision in local time; the instant survives.
    expect((result.value.publishedAt as Date).toISOString()).toBe('2026-11-01T15:30:00.000Z');
  });

  it('sends every field on update, so a PATCH never leaves stale values', () => {
    const result = toUpdatePayload(productToFields(record));
    expect(result.ok && Object.keys(result.value).sort()).toEqual(
      [
        'brandId',
        'categoryIds',
        'collectionIds',
        'descriptionHtml',
        'handle',
        'productType',
        'tags',
        'vendor',
        'metaDescription',
        'metaTitle',
        'minOrderQuantity',
        'orderQuantityStep',
        'publishedAt',
        'status',
        'title',
      ].sort(),
    );
  });

  it('shows variant money as exact decimals and converts it back', () => {
    const form = variantToFields(record.variants[0]!);
    expect(form).toMatchObject({
      price: '450.00',
      cost: '300.05',
      compareAt: '',
      weightGrams: '12000',
    });
    const result = toVariantUpdatePayload({ ...form, price: '449.5' });
    expect(result.ok && result.value).toMatchObject({
      priceMinor: 44950,
      costMinor: 30005,
      compareAtMinor: null,
    });
  });

  it('refuses a fractional weight', () => {
    const result = toVariantUpdatePayload({
      ...variantToFields(record.variants[0]!),
      weightGrams: '12.5',
    });
    expect(!result.ok && result.errors.weightGrams).toBeTruthy();
  });
});

describe('product editor fields', () => {
  it('sends type, vendor, tags, manual collections and dimensions', () => {
    const result = toCreatePayload(
      fields({
        productType: ' Wheels ',
        vendor: 'Acme',
        tags: ['forged'],
        collectionIds: ['c1'],
        descriptionHtml: '<p>Hi</p>',
      }),
      [],
      [variant({ lengthMm: '510', widthMm: '510', heightMm: '230', weightGrams: '12000' })],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      productType: 'Wheels',
      vendor: 'Acme',
      tags: ['forged'],
      collectionIds: ['c1'],
      descriptionHtml: '<p>Hi</p>',
    });
    expect(result.value.variants[0]).toMatchObject({
      lengthMm: 510,
      widthMm: 510,
      heightMm: 230,
      weightGrams: 12000,
    });
  });

  it('refuses a fractional dimension instead of rounding', () => {
    const result = toCreatePayload(fields(), [], [variant({ lengthMm: '510.5' })]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors['variants.0.lengthMm']).toBeTruthy();
  });

  it('loads a plain-text description as escaped paragraphs and keeps smart collections out', () => {
    const loaded = productToFields({
      id: 'p',
      title: 'T',
      slug: 't',
      description: 'Line one\nline two\n\n<Second> & last',
      descriptionHtml: null,
      brandId: null,
      productType: null,
      vendor: null,
      tags: [],
      collections: [
        { id: 'm', title: 'M', isSmart: false },
        { id: 's', title: 'S', isSmart: true },
      ],
      images: [],
      status: 'DRAFT',
      publishedAt: null,
      metaTitle: null,
      metaDescription: null,
      minOrderQuantity: 1,
      orderQuantityStep: 1,
      categories: [],
      optionTypes: [],
      variants: [],
    });
    expect(loaded.descriptionHtml).toBe(
      '<p>Line one<br>line two</p><p>&lt;Second&gt; &amp; last</p>',
    );
    expect(loaded.collectionIds).toEqual(['m']);
  });

  it('treats an editor with only empty paragraphs as no description', () => {
    expect(isBlankHtml('<p><br></p>')).toBe(true);
    expect(isBlankHtml('<p>&nbsp;</p>')).toBe(true);
    expect(isBlankHtml('<p>x</p>')).toBe(false);
    expect(htmlToText('<h2>Fit</h2><ul><li>5x114.3</li><li>ET35</li></ul>')).toBe(
      'Fit 5x114.3 ET35',
    );
    expect(plainTextToHtml('')).toBe('');
  });
});

describe('tags', () => {
  it('adds comma-separated tags once, whatever the case', () => {
    expect(addTags(['Forged'], ' forged, Gloss Black ,,gloss black')).toEqual({
      tags: ['Forged', 'Gloss Black'],
      error: null,
    });
  });

  it('refuses a tag the API would refuse and keeps the list', () => {
    const result = addTags(['a'], 'x'.repeat(61));
    expect(result.tags).toEqual(['a']);
    expect(result.error).toBeTruthy();
  });

  it('stops at 50 tags', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `t${i}`);
    expect(addTags(fifty, 'one more').error).toMatch(/50/);
  });
});

describe('search preview', () => {
  it('falls back to the title and the description text, and trims to Google’s lengths', () => {
    const preview = searchPreview(
      fields({ handle: 'forged-20', descriptionHtml: `<p>${'word '.repeat(60)}</p>` }),
      'https://shop.example.com/',
    );
    expect(preview.title).toBe('Forged 20"');
    expect(preview.url).toBe('https://shop.example.com/products/forged-20');
    expect(preview.description.length).toBeLessThanOrEqual(160);
    expect(preview.description.endsWith('…')).toBe(true);
  });

  it('prefers the SEO title and meta description', () => {
    const preview = searchPreview(
      fields({ metaTitle: 'SEO', metaDescription: 'Meta' }),
      'https://s.example',
    );
    expect(preview).toMatchObject({ title: 'SEO', description: 'Meta' });
  });
});

describe('variants table and new variants', () => {
  const record = {
    id: 'v',
    sku: 'DYE-1',
    priceMinor: 3215,
    compareAtMinor: null,
    costMinor: null,
    currency: 'USD',
    weightGrams: null,
    barcode: null,
    gtin: null,
    mpn: null,
    marginMinor: null,
    marginPercent: null,
    options: ['White'],
  };

  it('edits SKU and prices inline as cents', () => {
    const row = { ...quickFieldsOf(record), price: '33.10', compareAt: '40' };
    expect(toQuickVariantPayload(row)).toEqual({
      ok: true,
      value: { sku: 'DYE-1', priceMinor: 3310, compareAtMinor: 4000 },
    });
    const bad = toQuickVariantPayload({ ...row, price: '1.005', sku: '' });
    expect(bad.ok).toBe(false);
    if (!bad.ok)
      expect(Object.keys(bad.errors)).toEqual(expect.arrayContaining(['priceMinor', 'sku']));
  });

  it('requires a value for every option of a new variant', () => {
    const missing = toAddVariantPayload(
      { ...emptyVariantFields(2), sku: 'N-1', price: '10', optionValues: ['Red', ' '] },
      2,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.errors['optionValues.1']).toBeTruthy();

    const ok = toAddVariantPayload(
      { ...emptyVariantFields(2), sku: 'N-1', price: '10', optionValues: [' Red ', '20"'] },
      2,
    );
    expect(ok).toEqual({
      ok: true,
      value: expect.objectContaining({
        sku: 'N-1',
        priceMinor: 1000,
        optionValues: ['Red', '20"'],
      }),
    });
  });
});

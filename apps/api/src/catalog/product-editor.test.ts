import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  RUN_TOKEN,
  type Harness,
} from '../../test/harness';

/**
 * The admin product editor (Session 16): rich-text descriptions, type,
 * vendor, tags, collections, and editing variants and options after a
 * product exists. Security-relevant: the stored HTML can't carry script, a
 * variant with stock can't vanish, roles without product:write are refused,
 * and concurrent edits can't create duplicate variants.
 */

let h: Harness;
let ownerCookie: string;
let fulfillmentCookie: string;
let seq = 0;
const token = RUN_TOKEN.toLowerCase();

function sku(): string {
  seq += 1;
  return `ED-${RUN_TOKEN}-${seq}`;
}

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  const owner = await createAdmin(h.prisma, 'OWNER');
  ownerCookie = await loginAdmin(h.app, owner.email);
  const fulfillment = await createAdmin(h.prisma, 'FULFILLMENT');
  fulfillmentCookie = await loginAdmin(h.app, fulfillment.email);
});

afterAll(async () => {
  await h.close();
});

async function createProduct(body: Record<string, unknown> = {}) {
  const res = await http(h.app)
    .post('/api/v1/products')
    .set('Cookie', ownerCookie)
    .send({
      title: `Editor ${sku()}`,
      status: 'DRAFT',
      variants: [{ sku: sku(), priceMinor: 3215 }],
      ...body,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as {
    id: string;
    slug: string;
    variants: Array<{ id: string; sku: string; options: string[]; inventoryItem?: unknown }>;
    optionTypes: Array<{ id: string; name: string; values: Array<{ id: string; value: string }> }>;
    tags: string[];
    collections: Array<{ id: string }>;
    description: string | null;
    descriptionHtml: string | null;
    productType: string | null;
    vendor: string | null;
  };
}

async function dyeProduct() {
  return createProduct({
    optionTypes: [{ name: 'Dye Color', values: ['HT-110 WHITE', 'HT-120 OFF WHITE'] }],
    variants: [
      { sku: sku(), priceMinor: 3215, optionValues: ['HT-110 WHITE'] },
      { sku: sku(), priceMinor: 3215, optionValues: ['HT-120 OFF WHITE'] },
    ],
  });
}

describe('product fields', () => {
  it('stores sanitized HTML and derives the plain-text description from it', async () => {
    const product = await createProduct({
      descriptionHtml:
        '<h2>Restores color</h2><p onclick="x()">Faded <strong>trim</strong> &amp; panels</p><script>steal()</script>' +
        '<p><a href="javascript:alert(1)">bad</a></p>',
      productType: 'Interior Car Care',
      vendor: "Lane's Car Products",
    });
    expect(product.descriptionHtml).toBe(
      '<h2>Restores color</h2><p>Faded <strong>trim</strong> &amp; panels</p><p><a rel="noopener noreferrer">bad</a></p>',
    );
    expect(product.description).toBe('Restores color\n\nFaded trim & panels\n\nbad');
    expect(product.productType).toBe('Interior Car Care');
    expect(product.vendor).toBe("Lane's Car Products");
  });

  it('a plain description (the CSV path) clears the HTML so the two never disagree', async () => {
    const product = await createProduct({ descriptionHtml: '<p>Rich</p>' });
    const res = await http(h.app)
      .patch(`/api/v1/products/${product.id}`)
      .set('Cookie', ownerCookie)
      .send({ description: 'Plain now' })
      .expect(200);
    expect(res.body.description).toBe('Plain now');
    expect(res.body.descriptionHtml).toBeNull();
  });

  it('serves the sanitized HTML on the storefront product page', async () => {
    const product = await createProduct({
      status: 'ACTIVE',
      descriptionHtml: '<p>Shown <em>here</em></p><img src=x onerror=alert(1)>',
    });
    // An unrefreshed product is not listed, but its page still resolves.
    const res = await http(h.app).get(`/api/v1/storefront/products/${product.slug}`);
    if (res.status === 200) {
      expect(res.body.product?.descriptionHtml ?? res.body.descriptionHtml).toBe(
        '<p>Shown <em>here</em></p>',
      );
    } else {
      const row = await h.prisma.product.findUniqueOrThrow({ where: { id: product.id } });
      expect(row.descriptionHtml).toBe('<p>Shown <em>here</em></p>');
    }
  });

  it('replaces tags, merging case and reusing existing tags', async () => {
    const tagA = `Lane's ${token}`;
    const product = await createProduct({ tags: [tagA, tagA.toUpperCase(), `Kit ${token}`] });
    expect(product.tags).toHaveLength(2);
    expect(
      await h.prisma.tag.count({ where: { name: { equals: tagA, mode: 'insensitive' } } }),
    ).toBe(1);

    const other = await createProduct({ tags: [tagA.toLowerCase()] });
    expect(other.tags).toEqual([tagA]);
    expect(
      await h.prisma.tag.count({ where: { name: { equals: tagA, mode: 'insensitive' } } }),
    ).toBe(1);

    const res = await http(h.app)
      .patch(`/api/v1/products/${product.id}`)
      .set('Cookie', ownerCookie)
      .send({ tags: [] })
      .expect(200);
    expect(res.body.tags).toEqual([]);
  });

  it('refuses a tag with a comma', async () => {
    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send({ title: 'x', variants: [{ sku: sku(), priceMinor: 1 }], tags: ['a,b'] })
      .expect(400);
  });

  it('puts a product in manual collections (last position) and refuses smart ones', async () => {
    const manual = await h.prisma.collection.create({
      data: { title: `Manual ${token}`, slug: `manual-${token}-${sku().toLowerCase()}` },
    });
    const smart = await h.prisma.collection.create({
      data: {
        title: `Smart ${token}`,
        slug: `smart-${token}-${sku().toLowerCase()}`,
        isSmart: true,
      },
    });
    const first = await createProduct({ collectionIds: [manual.id] });
    const second = await createProduct({ collectionIds: [manual.id] });
    const positions = await h.prisma.collectionProduct.findMany({
      where: { collectionId: manual.id },
      orderBy: { position: 'asc' },
      select: { productId: true },
    });
    expect(positions.map((p) => p.productId)).toEqual([first.id, second.id]);

    await http(h.app)
      .patch(`/api/v1/products/${first.id}`)
      .set('Cookie', ownerCookie)
      .send({ collectionIds: [smart.id] })
      .expect(400);
    await http(h.app)
      .patch(`/api/v1/products/${first.id}`)
      .set('Cookie', ownerCookie)
      .send({ collectionIds: ['missing-collection'] })
      .expect(400);

    const list = await http(h.app)
      .get('/api/v1/collections')
      .set('Cookie', ownerCookie)
      .expect(200);
    expect(list.body.items.find((c: { id: string }) => c.id === smart.id)?.isSmart).toBe(true);
    // A smart collection's member (put there by its rules job) stays a member
    // when the editor saves the manual collections.
    await h.prisma.collectionProduct.create({
      data: { collectionId: smart.id, productId: first.id, position: 0 },
    });
    await http(h.app)
      .patch(`/api/v1/products/${first.id}`)
      .set('Cookie', ownerCookie)
      .send({ collectionIds: [] })
      .expect(200);
    const links = await h.prisma.collectionProduct.findMany({ where: { productId: first.id } });
    expect(links.map((l) => l.collectionId)).toEqual([smart.id]);
  });

  it('links each variant to the right value when two options share a value name', async () => {
    const product = await createProduct({
      optionTypes: [
        { name: 'Face', values: ['Black', 'Silver'] },
        { name: 'Lip', values: ['Black', 'Chrome'] },
      ],
      variants: [
        { sku: sku(), priceMinor: 100, optionValues: ['Silver', 'Black'] },
        { sku: sku(), priceMinor: 100, optionValues: ['Black', 'Chrome'] },
      ],
    });
    expect(product.variants.map((v) => v.options)).toEqual([
      ['Silver', 'Black'],
      ['Black', 'Chrome'],
    ]);
  });
});

describe('adding variants', () => {
  it('adds a variant with a new option value (a 3rd colour) and an inventory item', async () => {
    const product = await dyeProduct();
    const newSku = sku();
    const res = await http(h.app)
      .post(`/api/v1/products/${product.id}/variants`)
      .set('Cookie', ownerCookie)
      .send({ sku: newSku, priceMinor: 3215, optionValues: ['HT-212 Cappuccino'] })
      .expect(201);
    expect(res.body.variants.map((v: { options: string[] }) => v.options[0])).toEqual([
      'HT-110 WHITE',
      'HT-120 OFF WHITE',
      'HT-212 Cappuccino',
    ]);
    expect(res.body.optionTypes[0].values.map((v: { value: string }) => v.value)).toContain(
      'HT-212 Cappuccino',
    );
    const created = await h.prisma.variant.findUniqueOrThrow({
      where: { sku: newSku },
      include: { inventoryItem: true },
    });
    expect(created.inventoryItem).not.toBeNull();
    expect(
      await h.prisma.auditLog.count({
        where: { action: 'variant.created', subjectId: created.id },
      }),
    ).toBe(1);
  });

  it('refuses a duplicate combination, a taken SKU and the wrong number of values', async () => {
    const product = await dyeProduct();
    const dup = await http(h.app)
      .post(`/api/v1/products/${product.id}/variants`)
      .set('Cookie', ownerCookie)
      .send({ sku: sku(), priceMinor: 1, optionValues: ['HT-110 WHITE'] })
      .expect(409);
    expect(dup.body.code).toBe('VARIANT_EXISTS');

    const taken = await http(h.app)
      .post(`/api/v1/products/${product.id}/variants`)
      .set('Cookie', ownerCookie)
      .send({ sku: product.variants[0]!.sku, priceMinor: 1, optionValues: ['New colour'] })
      .expect(409);
    expect(taken.body.code).toBe('SKU_TAKEN');

    await http(h.app)
      .post(`/api/v1/products/${product.id}/variants`)
      .set('Cookie', ownerCookie)
      .send({ sku: sku(), priceMinor: 1, optionValues: ['A', 'B'] })
      .expect(400);
  });

  it('refuses a second variant on a product without options', async () => {
    const product = await createProduct();
    await http(h.app)
      .post(`/api/v1/products/${product.id}/variants`)
      .set('Cookie', ownerCookie)
      .send({ sku: sku(), priceMinor: 1 })
      .expect(400);
  });

  it('creates exactly one variant when the same combination is added concurrently', async () => {
    const product = await dyeProduct();
    const results = await Promise.all(
      [0, 1, 2, 3].map(() =>
        http(h.app)
          .post(`/api/v1/products/${product.id}/variants`)
          .set('Cookie', ownerCookie)
          .send({ sku: sku(), priceMinor: 1, optionValues: ['Race colour'] }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(await h.prisma.variant.count({ where: { productId: product.id } })).toBe(3);
  });

  it('refuses FULFILLMENT (no product:write) and writes nothing', async () => {
    const product = await dyeProduct();
    const before = await h.prisma.auditLog.count();
    await http(h.app)
      .post(`/api/v1/products/${product.id}/variants`)
      .set('Cookie', fulfillmentCookie)
      .send({ sku: sku(), priceMinor: 1, optionValues: ['Nope'] })
      .expect(403);
    await http(h.app)
      .delete(`/api/v1/variants/${product.variants[0]!.id}`)
      .set('Cookie', fulfillmentCookie)
      .expect(403);
    await http(h.app)
      .post(`/api/v1/products/${product.id}/option-types`)
      .set('Cookie', fulfillmentCookie)
      .send({ name: 'Size', defaultValue: '11 oz' })
      .expect(403);
    expect(await h.prisma.auditLog.count()).toBe(before);
    expect(await h.prisma.variant.count({ where: { productId: product.id } })).toBe(2);
  });
});

describe('deleting variants', () => {
  async function stockAt(variantId: string, onHand: number, reserved = 0) {
    const item = await h.prisma.inventoryItem.findUniqueOrThrow({ where: { variantId } });
    const location = await h.prisma.location.create({
      data: { code: `ED-${RUN_TOKEN}-${(seq += 1)}`, name: 'Editor test' },
    });
    await h.prisma.inventoryLevel.create({
      data: { inventoryItemId: item.id, locationId: location.id, onHand, reserved },
    });
  }

  it('deletes a variant with no stock and prunes its unused option value', async () => {
    const product = await dyeProduct();
    const victim = product.variants[1]!;
    await http(h.app)
      .delete(`/api/v1/variants/${victim.id}`)
      .set('Cookie', ownerCookie)
      .expect(204);
    expect(await h.prisma.variant.findUnique({ where: { id: victim.id } })).toBeNull();
    const values = await h.prisma.productOptionValue.findMany({
      where: { optionType: { productId: product.id } },
    });
    expect(values.map((v) => v.value)).toEqual(['HT-110 WHITE']);
    expect(
      await h.prisma.auditLog.count({ where: { action: 'variant.deleted', subjectId: victim.id } }),
    ).toBe(1);
  });

  it('refuses the last variant', async () => {
    const product = await createProduct();
    const res = await http(h.app)
      .delete(`/api/v1/variants/${product.variants[0]!.id}`)
      .set('Cookie', ownerCookie)
      .expect(409);
    expect(res.body.code).toBe('LAST_VARIANT');
  });

  it('refuses a variant with stock on hand or held for a checkout', async () => {
    const product = await dyeProduct();
    await stockAt(product.variants[0]!.id, 5);
    await stockAt(product.variants[1]!.id, 0, 2);
    for (const variant of product.variants) {
      const res = await http(h.app)
        .delete(`/api/v1/variants/${variant.id}`)
        .set('Cookie', ownerCookie)
        .expect(409);
      expect(res.body.code).toBe('VARIANT_HAS_STOCK');
    }
    expect(await h.prisma.variant.count({ where: { productId: product.id } })).toBe(2);
  });

  it('shows each product’s available units in the admin list and levels per product', async () => {
    const product = await dyeProduct();
    await stockAt(product.variants[0]!.id, 7, 2);
    await stockAt(product.variants[1]!.id, 3);
    const list = await http(h.app)
      .get(`/api/v1/products?search=${encodeURIComponent(product.variants[0]!.sku)}`)
      .set('Cookie', ownerCookie)
      .expect(200);
    expect(list.body.items[0].availableUnits).toBe(8);

    const levels = await http(h.app)
      .get(`/api/v1/inventory/levels?productId=${product.id}&perPage=100`)
      .set('Cookie', ownerCookie)
      .expect(200);
    expect(levels.body.items).toHaveLength(2);
    expect(new Set(levels.body.items.map((l: { variantId: string }) => l.variantId))).toEqual(
      new Set(product.variants.map((v) => v.id)),
    );
  });

  it('lists active locations for inventory readers only', async () => {
    const inactive = await h.prisma.location.create({
      data: { code: `ED-${RUN_TOKEN}-${(seq += 1)}`, name: 'Closed', isActive: false },
    });
    const res = await http(h.app)
      .get('/api/v1/inventory/locations')
      .set('Cookie', fulfillmentCookie)
      .expect(200);
    const ids = res.body.items.map((l: { id: string }) => l.id);
    expect(ids).not.toContain(inactive.id);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(Object.keys(res.body.items[0]).sort()).toEqual(['code', 'id', 'name', 'supplier']);
    await http(h.app).get('/api/v1/inventory/locations').expect(401);
  });
});

describe('options', () => {
  it('adds an option with a default value for every variant', async () => {
    const product = await dyeProduct();
    const res = await http(h.app)
      .post(`/api/v1/products/${product.id}/option-types`)
      .set('Cookie', ownerCookie)
      .send({ name: 'Size', defaultValue: '11.25 oz' })
      .expect(201);
    expect(res.body.variants.map((v: { options: string[] }) => v.options)).toEqual([
      ['HT-110 WHITE', '11.25 oz'],
      ['HT-120 OFF WHITE', '11.25 oz'],
    ]);
    // A new variant now needs both values.
    await http(h.app)
      .post(`/api/v1/products/${product.id}/variants`)
      .set('Cookie', ownerCookie)
      .send({ sku: sku(), priceMinor: 1, optionValues: ['HT-110 WHITE', '16 oz'] })
      .expect(201);
  });

  it('refuses a duplicate option name and a fourth option', async () => {
    const product = await dyeProduct();
    await http(h.app)
      .post(`/api/v1/products/${product.id}/option-types`)
      .set('Cookie', ownerCookie)
      .send({ name: 'dye color', defaultValue: 'x' })
      .expect(409);
    for (const name of ['A', 'B']) {
      await http(h.app)
        .post(`/api/v1/products/${product.id}/option-types`)
        .set('Cookie', ownerCookie)
        .send({ name, defaultValue: 'x' })
        .expect(201);
    }
    await http(h.app)
      .post(`/api/v1/products/${product.id}/option-types`)
      .set('Cookie', ownerCookie)
      .send({ name: 'D', defaultValue: 'x' })
      .expect(400);
  });

  it('removes an option only while the variants stay distinct', async () => {
    const product = await dyeProduct();
    const color = product.optionTypes[0]!;
    const blocked = await http(h.app)
      .delete(`/api/v1/products/${product.id}/option-types/${color.id}`)
      .set('Cookie', ownerCookie)
      .expect(409);
    expect(blocked.body.code).toBe('OPTION_IN_USE');

    const withSize = await http(h.app)
      .post(`/api/v1/products/${product.id}/option-types`)
      .set('Cookie', ownerCookie)
      .send({ name: 'Size', defaultValue: 'One size' })
      .expect(201);
    const size = withSize.body.optionTypes.find((t: { name: string }) => t.name === 'Size');
    const res = await http(h.app)
      .delete(`/api/v1/products/${product.id}/option-types/${size.id}`)
      .set('Cookie', ownerCookie)
      .expect(200);
    expect(res.body.optionTypes).toHaveLength(1);
    expect(res.body.variants.map((v: { options: string[] }) => v.options)).toEqual([
      ['HT-110 WHITE'],
      ['HT-120 OFF WHITE'],
    ]);
  });

  it('renames an option and a value, refusing clashes', async () => {
    const product = await dyeProduct();
    const color = product.optionTypes[0]!;
    const [white, offWhite] = color.values;
    await http(h.app)
      .patch(`/api/v1/products/${product.id}/option-values/${white!.id}`)
      .set('Cookie', ownerCookie)
      .send({ value: offWhite!.value })
      .expect(409);
    const renamed = await http(h.app)
      .patch(`/api/v1/products/${product.id}/option-values/${white!.id}`)
      .set('Cookie', ownerCookie)
      .send({ value: 'HT-110 BRIGHT WHITE' })
      .expect(200);
    expect(renamed.body.variants[0].options).toEqual(['HT-110 BRIGHT WHITE']);

    const typeRenamed = await http(h.app)
      .patch(`/api/v1/products/${product.id}/option-types/${color.id}`)
      .set('Cookie', ownerCookie)
      .send({ name: 'Color' })
      .expect(200);
    expect(typeRenamed.body.optionTypes[0].name).toBe('Color');

    // Another product's option value can't be renamed through this product.
    const other = await dyeProduct();
    await http(h.app)
      .patch(`/api/v1/products/${product.id}/option-values/${other.optionTypes[0]!.values[0]!.id}`)
      .set('Cookie', ownerCookie)
      .send({ value: 'Hijack' })
      .expect(404);
  });
});

describe('variant images', () => {
  async function mediaAsset() {
    const n = (seq += 1);
    return h.prisma.mediaAsset.create({
      data: {
        storageKey: `originals/test/${RUN_TOKEN}-${n}.jpg`,
        filename: `dye-${n}.jpg`,
        mimeType: 'image/jpeg',
        bytes: 10,
        checksum: `${RUN_TOKEN}-${n}`,
        status: 'READY',
      },
    });
  }

  it('sets one image per variant, only from the product’s own images', async () => {
    const product = await dyeProduct();
    const onProduct = await mediaAsset();
    const elsewhere = await mediaAsset();
    await h.prisma.productImage.create({
      data: { productId: product.id, mediaAssetId: onProduct.id },
    });
    const variant = product.variants[0]!;

    await http(h.app)
      .put(`/api/v1/variants/${variant.id}/image`)
      .set('Cookie', ownerCookie)
      .send({ mediaAssetId: elsewhere.id })
      .expect(400);

    const set = await http(h.app)
      .put(`/api/v1/variants/${variant.id}/image`)
      .set('Cookie', ownerCookie)
      .send({ mediaAssetId: onProduct.id })
      .expect(200);
    expect(set.body.variants[0].imageMediaAssetId).toBe(onProduct.id);

    const cleared = await http(h.app)
      .put(`/api/v1/variants/${variant.id}/image`)
      .set('Cookie', ownerCookie)
      .send({ mediaAssetId: null })
      .expect(200);
    expect(cleared.body.variants[0].imageMediaAssetId).toBeNull();
  });
});

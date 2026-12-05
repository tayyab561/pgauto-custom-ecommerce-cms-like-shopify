import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DomainEvent } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  type Harness,
  RUN_TOKEN,
} from '../../test/harness';
import { DomainEventsService } from '../common/domain-events.service';

/**
 * M3 exit criteria for products/variants:
 *   - the write path (permission -> mutation -> audit -> event) holds for the
 *     whole module, not just the M2 price slice;
 *   - SKU uniqueness and option/variant integrity are enforced server-side;
 *   - the admin list is free of N+1 (CLAUDE.md: an N+1 is a failing test);
 *   - client input is never trusted for price, quantity, or permission.
 */

let h: Harness;
let owner: { id: string; email: string };
let ownerCookie: string;
let staffCookie: string;

// The test database persists between runs (setup never drops it), so any test
// asserting an exact handle must use a title no earlier run has taken.
const RUN = `${Date.now().toString(36)}${RUN_TOKEN}`;

let productSeq = 0;
function uniqueSku(): string {
  productSeq += 1;
  return `TEST-${RUN_TOKEN}-${productSeq}`;
}

function baseProduct(overrides: Record<string, unknown> = {}) {
  return {
    title: `Test Wheel ${uniqueSku()}`,
    status: 'DRAFT',
    variants: [{ sku: uniqueSku(), priceMinor: 19999 }],
    ...overrides,
  };
}

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  owner = await createAdmin(h.prisma, 'OWNER');
  ownerCookie = await loginAdmin(h.app, owner.email);
  const staff = await createAdmin(h.prisma, 'FULFILLMENT');
  staffCookie = await loginAdmin(h.app, staff.email);
});

afterAll(async () => {
  await h.close();
});

describe('creating products', () => {
  it('creates a product with variants and derives a handle', async () => {
    const res = await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct({ title: `Forged Monoblock 20 ${RUN}` }))
      .expect(201);

    expect(res.body.title).toBe(`Forged Monoblock 20 ${RUN}`);
    expect(res.body.slug).toBe(`forged-monoblock-20-${RUN}`);
    expect(res.body.variants).toHaveLength(1);

    const audit = await h.prisma.auditLog.findFirst({
      where: { subjectType: 'product', subjectId: res.body.id, action: 'product.created' },
    });
    expect(audit).not.toBeNull();
  });

  it('emits product.created with the variant count', async () => {
    const events = h.app.get(DomainEventsService);
    const seen: DomainEvent[] = [];
    const off = events.on('product.created', (e) => seen.push(e));

    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct())
      .expect(201);

    off();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.payload).toMatchObject({ variantCount: 1 });
  });

  it('creates every variant of an option matrix with an inventory item', async () => {
    const res = await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send({
        title: 'Optioned Wheel',
        status: 'DRAFT',
        optionTypes: [{ name: 'Size', values: ['18', '20'] }],
        variants: [
          { sku: uniqueSku(), priceMinor: 20000, optionValues: ['18'] },
          { sku: uniqueSku(), priceMinor: 22000, optionValues: ['20'] },
        ],
      })
      .expect(201);

    expect(res.body.variants).toHaveLength(2);
    const items = await h.prisma.inventoryItem.count({
      where: { variant: { productId: res.body.id } },
    });
    expect(items).toBe(2);
  });

  it('accepts a product with two option types (regression: key mismatch rejected these)', async () => {
    const res = await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send({
        title: 'Two Option Wheel',
        status: 'DRAFT',
        optionTypes: [
          { name: 'Size', values: ['18', '20'] },
          { name: 'Finish', values: ['Matte', 'Gloss'] },
        ],
        variants: [
          { sku: uniqueSku(), priceMinor: 20000, optionValues: ['18', 'Matte'] },
          { sku: uniqueSku(), priceMinor: 20500, optionValues: ['18', 'Gloss'] },
          { sku: uniqueSku(), priceMinor: 22000, optionValues: ['20', 'Matte'] },
          { sku: uniqueSku(), priceMinor: 22500, optionValues: ['20', 'Gloss'] },
        ],
      })
      .expect(201);

    expect(res.body.variants).toHaveLength(4);
    // The options include has no orderBy, so compare as a set.
    expect([...res.body.variants[1].options].sort()).toEqual(['18', 'Gloss'].sort());
  });

  it('rejects a two-option variant whose values are in the wrong order', async () => {
    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send({
        title: 'Swapped Options',
        status: 'DRAFT',
        optionTypes: [
          { name: 'Size', values: ['18', '20'] },
          { name: 'Finish', values: ['Matte', 'Gloss'] },
        ],
        variants: [{ sku: uniqueSku(), priceMinor: 20000, optionValues: ['Matte', '18'] }],
      })
      .expect(400);
  });

  it('rejects a duplicate SKU already in the catalog', async () => {
    const sku = uniqueSku();
    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct({ variants: [{ sku, priceMinor: 1000 }] }))
      .expect(201);

    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct({ variants: [{ sku, priceMinor: 2000 }] }))
      .expect(400);
  });

  it('rejects duplicate SKUs within one request', async () => {
    const sku = uniqueSku();
    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(
        baseProduct({
          variants: [
            { sku, priceMinor: 1000 },
            { sku, priceMinor: 2000 },
          ],
        }),
      )
      .expect(400);
  });

  it('rejects a variant whose options are not declared on the product', async () => {
    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send({
        title: 'Bad Options',
        status: 'DRAFT',
        optionTypes: [{ name: 'Size', values: ['18', '20'] }],
        variants: [{ sku: uniqueSku(), priceMinor: 20000, optionValues: ['17'] }],
      })
      .expect(400);
  });

  it('rejects a non-integer price at the boundary (money is minor units)', async () => {
    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct({ variants: [{ sku: uniqueSku(), priceMinor: 199.99 }] }))
      .expect(400);
  });
});

describe('updating products', () => {
  it('stamps publishedAt when a draft goes active, and emits status_changed', async () => {
    const created = await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct({ status: 'DRAFT' }))
      .expect(201);
    expect(created.body.publishedAt).toBeNull();

    const events = h.app.get(DomainEventsService);
    const seen: DomainEvent[] = [];
    const off = events.on('product.status_changed', (e) => seen.push(e));

    const updated = await http(h.app)
      .patch(`/api/v1/products/${created.body.id}`)
      .set('Cookie', ownerCookie)
      .send({ status: 'ACTIVE' })
      .expect(200);

    off();
    expect(updated.body.publishedAt).not.toBeNull();
    expect(seen[0]!.payload).toMatchObject({ from: 'DRAFT', to: 'ACTIVE' });
  });

  it('a partial update touches only the fields sent (no status reset, categories kept)', async () => {
    // Regression: updateProductSchema was createProductSchema.partial(), and zod
    // still applied the create defaults, so PATCH {title} set DRAFT and wiped categories.
    const slug = `patch-keep-${RUN}-${uniqueSku().toLowerCase()}`;
    const category = await h.prisma.category.create({
      data: { name: 'Patch Keep', slug, path: slug },
    });
    const created = await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct({ status: 'ACTIVE', categoryIds: [category.id] }))
      .expect(201);
    expect(created.body.status).toBe('ACTIVE');

    const renamed = await http(h.app)
      .patch(`/api/v1/products/${created.body.id}`)
      .set('Cookie', ownerCookie)
      .send({ title: 'Renamed Only' })
      .expect(200);

    expect(renamed.body.title).toBe('Renamed Only');
    expect(renamed.body.status).toBe('ACTIVE');
    expect(renamed.body.categories).toEqual([{ id: category.id, name: 'Patch Keep' }]);
  });

  it('keeps the handle unique when renamed into a collision', async () => {
    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct({ title: `Clash Handle ${RUN}` }))
      .expect(201);
    const second = await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct({ title: 'Something Else' }))
      .expect(201);

    const renamed = await http(h.app)
      .patch(`/api/v1/products/${second.body.id}`)
      .set('Cookie', ownerCookie)
      .send({ handle: `clash-handle-${RUN}` })
      .expect(200);

    expect(renamed.body.slug).toBe(`clash-handle-${RUN}-2`);
  });
});

describe('deleting products', () => {
  it('deletes and records an audit entry', async () => {
    const created = await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', ownerCookie)
      .send(baseProduct())
      .expect(201);

    await http(h.app)
      .delete(`/api/v1/products/${created.body.id}`)
      .set('Cookie', ownerCookie)
      .expect(204);

    expect(await h.prisma.product.findUnique({ where: { id: created.body.id } })).toBeNull();
    const audit = await h.prisma.auditLog.findFirst({
      where: { subjectId: created.body.id, action: 'product.deleted' },
    });
    expect(audit).not.toBeNull();
  });
});

describe('authorization', () => {
  it('refuses a write from a role without product:write and writes no audit', async () => {
    const before = await h.prisma.auditLog.count();
    await http(h.app)
      .post('/api/v1/products')
      .set('Cookie', staffCookie)
      .send(baseProduct())
      .expect(403);
    expect(await h.prisma.auditLog.count()).toBe(before);
  });

  it('refuses an unauthenticated request', async () => {
    await http(h.app).post('/api/v1/products').send(baseProduct()).expect(401);
  });
});

describe('the admin list has no N+1', () => {
  async function seedProducts(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const sku = uniqueSku();
      await h.prisma.product.create({
        data: {
          title: `List Wheel ${sku}`,
          slug: `list-wheel-${sku.toLowerCase()}`,
          status: 'ACTIVE',
          variants: { create: { sku, priceMinor: 10000 + i } },
        },
      });
    }
  }

  function countQueriesDuring(): { stop: () => number } {
    let n = 0;
    const off = h.prisma.onQuery((e) => {
      // Count data statements only; transaction control is constant noise.
      if (!/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query)) n += 1;
    });
    return {
      stop: () => {
        off();
        return n;
      },
    };
  }

  it('issues the same number of queries for 2 products as for 8', async () => {
    await seedProducts(2);
    const small = countQueriesDuring();
    await http(h.app).get('/api/v1/products?perPage=100').set('Cookie', ownerCookie).expect(200);
    const withTwo = small.stop();

    await seedProducts(6);
    const large = countQueriesDuring();
    await http(h.app).get('/api/v1/products?perPage=100').set('Cookie', ownerCookie).expect(200);
    const withEight = large.stop();

    // The number of statements must not grow with the number of rows.
    expect(withEight).toBe(withTwo);
    // And it must stay small — a fixed set of relation loads.
    expect(withTwo).toBeLessThanOrEqual(12);
  });
});

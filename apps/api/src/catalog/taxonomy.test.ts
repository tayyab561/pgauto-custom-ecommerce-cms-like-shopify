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
 * Read-only brand and category lists for the admin product form. Every admin
 * role holds product:read, so the denial cases are "not signed in" and "a
 * shopper's session", which must never open an admin route.
 */

let h: Harness;
let ownerCookie: string;
let fulfillmentCookie: string;
const token = RUN_TOKEN.toLowerCase();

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

function countQueriesDuring(): { stop: () => number } {
  let n = 0;
  const off = h.prisma.onQuery((e) => {
    if (!/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query)) n += 1;
  });
  return {
    stop: () => {
      off();
      return n;
    },
  };
}

describe('GET /api/v1/brands', () => {
  it('lists brands by name with id, name and slug only', async () => {
    const zeta = await h.prisma.brand.create({
      data: { name: `Zeta ${token}`, slug: `zeta-${token}` },
    });
    const alpha = await h.prisma.brand.create({
      data: { name: `Alpha ${token}`, slug: `alpha-${token}` },
    });

    const res = await http(h.app).get('/api/v1/brands').set('Cookie', ownerCookie).expect(200);
    const ids = (res.body.items as Array<{ id: string }>).map((b) => b.id);
    expect(ids.indexOf(alpha.id)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(alpha.id)).toBeLessThan(ids.indexOf(zeta.id));
    const row = res.body.items.find((b: { id: string }) => b.id === alpha.id);
    expect(Object.keys(row).sort()).toEqual(['id', 'name', 'slug']);
  });

  it('is open to every admin role (product:read), FULFILLMENT included', async () => {
    await http(h.app).get('/api/v1/brands').set('Cookie', fulfillmentCookie).expect(200);
  });

  it('refuses an unauthenticated request', async () => {
    await http(h.app).get('/api/v1/brands').expect(401);
  });

  it('uses one query whatever the number of brands', async () => {
    const before = countQueriesDuring();
    await http(h.app).get('/api/v1/brands').set('Cookie', ownerCookie).expect(200);
    const first = before.stop();
    for (let i = 0; i < 5; i++) {
      await h.prisma.brand.create({
        data: { name: `Bulk ${token} ${i}`, slug: `bulk-${token}-${i}` },
      });
    }
    const after = countQueriesDuring();
    await http(h.app).get('/api/v1/brands').set('Cookie', ownerCookie).expect(200);
    expect(after.stop()).toBe(first);
  });
});

describe('GET /api/v1/categories', () => {
  it('lists categories with parents before their children', async () => {
    const parent = await h.prisma.category.create({
      data: { name: `Wheels ${token}`, slug: `wheels-${token}`, path: `/wheels-${token}/` },
    });
    const child = await h.prisma.category.create({
      data: {
        name: `Alloy ${token}`,
        slug: `alloy-${token}`,
        parentId: parent.id,
        path: `/wheels-${token}/alloy-${token}/`,
      },
    });

    const res = await http(h.app).get('/api/v1/categories').set('Cookie', ownerCookie).expect(200);
    const items = res.body.items as Array<{ id: string; parentId: string | null }>;
    const parentAt = items.findIndex((c) => c.id === parent.id);
    const childAt = items.findIndex((c) => c.id === child.id);
    expect(parentAt).toBeGreaterThanOrEqual(0);
    expect(childAt).toBeGreaterThan(parentAt);
    expect(items[childAt]!.parentId).toBe(parent.id);
    expect(Object.keys(items[childAt]!).sort()).toEqual(
      ['id', 'name', 'parentId', 'path', 'position', 'slug'].sort(),
    );
  });

  it('refuses an unauthenticated request', async () => {
    await http(h.app).get('/api/v1/categories').expect(401);
  });
});

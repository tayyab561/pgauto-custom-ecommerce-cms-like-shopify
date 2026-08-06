import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DomainEvent } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  createSeededVariant,
  http,
  loginAdmin,
  resetTestRedis,
  type Harness,
} from '../../test/harness';
import { DomainEventsService } from '../common/domain-events.service';
import { changedFields } from './audit.service';

/**
 * Session 3 exit criterion: prove the audit log records a product price change.
 */

let h: Harness;
let owner: { id: string; email: string };
let ownerCookie: string;

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  owner = await createAdmin(h.prisma, 'OWNER');
  ownerCookie = await loginAdmin(h.app, owner.email);
});

afterAll(async () => {
  await h.close();
});

describe('audit log records a product price change', () => {
  it('captures actor, subject, and the before/after prices', async () => {
    const variant = await createSeededVariant(h.prisma, 19999);

    await http(h.app)
      .patch(`/api/v1/variants/${variant.id}/price`)
      .set('Cookie', ownerCookie)
      .send({ priceMinor: 24999 })
      .expect(200);

    const entries = await h.prisma.auditLog.findMany({
      where: { subjectType: 'variant', subjectId: variant.id, action: 'variant.price_changed' },
    });

    expect(entries).toHaveLength(1);
    const entry = entries[0]!;

    expect(entry.actorType).toBe('ADMIN');
    expect(entry.actorId).toBe(owner.id);
    expect(entry.actorEmail).toBe(owner.email);
    expect(entry.before).toEqual({ priceMinor: 19999 });
    expect(entry.after).toEqual({ priceMinor: 24999 });
    expect(entry.ip).toBeTruthy();
  });

  it('actually changed the stored price', async () => {
    const variant = await createSeededVariant(h.prisma, 10000);

    await http(h.app)
      .patch(`/api/v1/variants/${variant.id}/price`)
      .set('Cookie', ownerCookie)
      .send({ priceMinor: 15500 })
      .expect(200);

    const after = await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(after.priceMinor).toBe(15500);
  });

  it('records one entry per change, in order', async () => {
    const variant = await createSeededVariant(h.prisma, 1000);

    for (const priceMinor of [2000, 3000, 4000]) {
      await http(h.app)
        .patch(`/api/v1/variants/${variant.id}/price`)
        .set('Cookie', ownerCookie)
        .send({ priceMinor })
        .expect(200);
    }

    const entries = await h.prisma.auditLog.findMany({
      where: { subjectType: 'variant', subjectId: variant.id },
      orderBy: { createdAt: 'asc' },
    });

    expect(entries).toHaveLength(3);
    expect(entries.map((e) => (e.after as { priceMinor: number }).priceMinor)).toEqual([
      2000, 3000, 4000,
    ]);
    expect((entries[2]!.before as { priceMinor: number }).priceMinor).toBe(3000);
  });

  it('emits a domain event alongside the audit entry', async () => {
    const events = h.app.get(DomainEventsService);
    const seen: DomainEvent[] = [];
    const unsubscribe = events.on('variant.price_changed', (event) => seen.push(event));

    const variant = await createSeededVariant(h.prisma, 5000);
    await http(h.app)
      .patch(`/api/v1/variants/${variant.id}/price`)
      .set('Cookie', ownerCookie)
      .send({ priceMinor: 7500 })
      .expect(200);

    unsubscribe();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.payload).toMatchObject({
      variantId: variant.id,
      beforeMinor: 5000,
      afterMinor: 7500,
      currency: 'USD',
    });
  });

  it('writes no audit entry when the caller is refused', async () => {
    const staff = await createAdmin(h.prisma, 'FULFILLMENT');
    const cookie = await loginAdmin(h.app, staff.email);
    const variant = await createSeededVariant(h.prisma, 8000);

    await http(h.app)
      .patch(`/api/v1/variants/${variant.id}/price`)
      .set('Cookie', cookie)
      .send({ priceMinor: 1 })
      .expect(403);

    const entries = await h.prisma.auditLog.count({
      where: { subjectType: 'variant', subjectId: variant.id },
    });
    expect(entries).toBe(0);

    const unchanged = await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(unchanged.priceMinor).toBe(8000);
  });

  it('rejects a non-integer price at the boundary', async () => {
    const variant = await createSeededVariant(h.prisma, 3000);

    await http(h.app)
      .patch(`/api/v1/variants/${variant.id}/price`)
      .set('Cookie', ownerCookie)
      .send({ priceMinor: 49.99 })
      .expect(400);

    const unchanged = await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(unchanged.priceMinor).toBe(3000);
  });

  it('exposes the trail to an owner and hides it from fulfillment', async () => {
    const fulfillment = await createAdmin(h.prisma, 'FULFILLMENT');
    const cookie = await loginAdmin(h.app, fulfillment.email);

    await http(h.app).get('/api/v1/audit-logs').set('Cookie', ownerCookie).expect(200);
    await http(h.app).get('/api/v1/audit-logs').set('Cookie', cookie).expect(403);
  });
});

describe('changedFields', () => {
  it('keeps only fields that differ', () => {
    const diff = changedFields(
      { priceMinor: 100, currency: 'USD', sku: 'A' },
      { priceMinor: 200, currency: 'USD', sku: 'A' },
    );
    expect(diff).toEqual({ before: { priceMinor: 100 }, after: { priceMinor: 200 } });
  });

  it('reports added and removed fields', () => {
    expect(changedFields({ a: 1 }, { b: 2 })).toEqual({ before: { a: 1 }, after: { b: 2 } });
  });

  it('returns empty when nothing changed', () => {
    expect(changedFields({ a: 1 }, { a: 1 })).toEqual({ before: {}, after: {} });
  });
});

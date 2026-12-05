import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  createSeededVariant,
  http,
  loginAdmin,
  type Harness,
} from '../../test/harness';
import { AuditService } from './audit.service';
import { CatalogService } from '../catalog/catalog.service';
import { ProductsService } from '../catalog/products.service';

/**
 * Hardening pass 1 — the audit trail is only worth something if it is
 * complete and immutable. A change must never commit without its entry, and
 * no connection — the application's included — can rewrite or erase entries.
 */

let h: Harness;
let actor: Actor;

beforeAll(async () => {
  h = await createHarness();
  const owner = await createAdmin(h.prisma, 'OWNER');
  actor = { type: 'ADMIN', id: owner.id, email: owner.email, role: 'OWNER' };
});

afterAll(async () => {
  await h.close();
});

describe('append-only', () => {
  it('refuses UPDATE, DELETE and TRUNCATE at the database', async () => {
    const variant = await createSeededVariant(h.prisma, 1000);
    await h.app.get(CatalogService).updateVariantPrice(actor, variant.id, { priceMinor: 1100 });
    const entry = await h.prisma.auditLog.findFirstOrThrow({
      where: { subjectType: 'variant', subjectId: variant.id },
    });

    await expect(
      h.prisma.auditLog.update({ where: { id: entry.id }, data: { actorEmail: 'someone-else' } }),
    ).rejects.toThrow(/append-only/);
    await expect(h.prisma.auditLog.delete({ where: { id: entry.id } })).rejects.toThrow(
      /append-only/,
    );
    await expect(h.prisma.auditLog.deleteMany({})).rejects.toThrow(/append-only/);
    await expect(h.prisma.$executeRawUnsafe('TRUNCATE audit_logs')).rejects.toThrow(/append-only/);

    const still = await h.prisma.auditLog.findUniqueOrThrow({ where: { id: entry.id } });
    expect(still.actorEmail).toBe(entry.actorEmail);
  });
});

describe('a write and its audit entry commit together', () => {
  it('rolls back a price change whose audit entry fails', async () => {
    const variant = await createSeededVariant(h.prisma, 2000);
    const audit = h.app.get(AuditService);
    const spy = vi.spyOn(audit, 'record').mockRejectedValueOnce(new Error('audit store down'));
    try {
      await expect(
        h.app.get(CatalogService).updateVariantPrice(actor, variant.id, { priceMinor: 1 }),
      ).rejects.toThrow(/audit store down/);
    } finally {
      spy.mockRestore();
    }
    const after = await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(after.priceMinor).toBe(2000);
  });

  it('rolls back a product delete whose audit entry fails', async () => {
    const variant = await createSeededVariant(h.prisma, 3000);
    const audit = h.app.get(AuditService);
    const spy = vi.spyOn(audit, 'record').mockRejectedValueOnce(new Error('audit store down'));
    try {
      await expect(h.app.get(ProductsService).remove(actor, variant.productId)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(await h.prisma.product.findUnique({ where: { id: variant.productId } })).not.toBeNull();
  });
});

describe('reading the trail', () => {
  it('is refused to a role without audit:read, at the service as well as the route', async () => {
    const staff = await createAdmin(h.prisma, 'STAFF');
    const cookie = await loginAdmin(h.app, staff.email);
    await http(h.app).get('/api/v1/audit-logs').set('Cookie', cookie).expect(403);

    const staffActor: Actor = { type: 'ADMIN', id: staff.id, email: staff.email, role: 'STAFF' };
    await expect(h.app.get(AuditService).list(staffActor)).rejects.toThrow(/audit:read/);
  });

  it('validates its query', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const cookie = await loginAdmin(h.app, owner.email);
    await http(h.app)
      .get(`/api/v1/audit-logs?subjectType=${'x'.repeat(65)}&subjectId=1`)
      .set('Cookie', cookie)
      .expect(400);
  });
});
